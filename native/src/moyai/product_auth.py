"""Product sign-in and canonical user roles around the new execution core."""

from __future__ import annotations

import asyncio
import hashlib
import hmac
from typing import TYPE_CHECKING, Literal

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select, update
from sqlalchemy.exc import IntegrityError

from .models import Turn, User, now
from .preferences.settings_views import SettingsAccount
from .security import check_password, password_hash

if TYPE_CHECKING:
    from .runtime import Runtime


class RoleEdit(BaseModel):
    email: str = Field(default="", max_length=254)
    user_id: str | None = Field(default=None, min_length=1, max_length=512)
    role: Literal["admin", "member"]
    revision: int = Field(ge=0)


_OUTPUT = ConfigDict(json_schema_serialization_defaults_required=True)


class ProductUserRoleResult(BaseModel):
    model_config = _OUTPUT
    email: str
    role: Literal["admin", "member"]
    revision: int


class ProductDirectoryUser(BaseModel):
    model_config = _OUTPUT
    id: str
    username: str
    display_name: str
    enabled: bool
    email: str
    name: str | None
    has_signed_in: bool
    last_seen: str | None
    role: str
    revision: int


class ProductRoleActivity(BaseModel):
    model_config = _OUTPUT
    email: str
    previous_role: str
    role: str
    actor: str
    created_at: str


class ProductDirectoryCapabilities(BaseModel):
    model_config = _OUTPUT
    read: bool
    create: bool
    update: bool
    delete: bool
    roles: bool


class ProductUserDirectory(BaseModel):
    model_config = _OUTPUT
    users: list[ProductDirectoryUser]
    activity: list[ProductRoleActivity]
    domains: list[str]
    source: Literal["product"]
    capabilities: ProductDirectoryCapabilities
    note: str


class LinkedSignInProvider(BaseModel):
    model_config = _OUTPUT
    provider: Literal["google", "okta", "entra"]
    enabled: bool
    linked: bool


class LinkedSignIns(BaseModel):
    model_config = _OUTPUT
    email: str
    can_link: bool
    providers: list[LinkedSignInProvider]


ACCOUNT = "account:"


def accounts_enabled(runtime: Runtime) -> bool:
    """Whether people may be given a username and password of their own."""
    product = runtime.product
    assert product is not None
    return product.settings.password_login_enabled and not product.settings.cloudflare_access_login


async def user_directory(runtime: Runtime) -> ProductUserDirectory:
    """GET /api/settings/users in product mode; settings_api owns the route."""
    product = runtime.product
    assert product is not None
    directory = await asyncio.to_thread(product.roles.directory)
    accounts = [row["user_id"] for row in directory["users"] if row.get("user_id", "").startswith(ACCOUNT)]
    async with runtime.database.sessions() as db:
        disabled = set(await db.scalars(select(User.id).where(User.id.in_(accounts), User.enabled.is_(False))))
    managed = accounts_enabled(runtime)
    return ProductUserDirectory.model_validate({
        **directory,
        "users": [{
            **row, "id": row.get("user_id", row["email"]),
            "username": row["email"] or row.get("user_id", "").removeprefix(ACCOUNT),
            "display_name": row["name"] or row["email"], "enabled": row.get("user_id") not in disabled,
        } for row in directory["users"]],
        "source": "product", "capabilities": {
            "read": True, "create": managed, "update": managed, "delete": managed, "roles": True,
        },
        "note": "Organization sign-in manages its own accounts. Add people here to give them a username and password.",
    })


async def account_login(runtime: Runtime, username: str, password: str, request: Request, response: Response):
    """Sign in a person an administrator gave a username and password."""
    product = runtime.product
    assert product is not None
    product.security.check_origin(request)
    if not accounts_enabled(runtime):
        raise HTTPException(403, "Use your organization sign-in.")
    await runtime.database.limit_login(product.security.client_key(request), username)
    async with runtime.database.sessions() as db:
        user = await db.get(User, ACCOUNT + username)
    if user is None or not user.enabled or not await asyncio.to_thread(check_password, password, user.password):
        raise HTTPException(401, "Username or password is incorrect.")
    principal = await product.identity.current(user.id)
    # An administrator's edit raises the version, which ends every session of this person.
    sid = product.security.new_session(
        response, principal.role, identity={"sub": username, "name": principal.name, "epoch": user.auth_version},
        method="account", oidc_bound=True,
    )
    return {"csrf": product.security.csrf(sid), "authenticated": True, "role": principal.role}


async def save_account(
    runtime: Runtime, actor: User, request: Request, username: str, *, display_name: str | None = None,
    password: str | None = None, role: Literal["admin", "member"] | None = None, enabled: bool | None = None,
    create: bool = False,
) -> SettingsAccount:
    """Create or edit a username and password account. The product keeps the person and their role;
    this core keeps the password, and whether they may sign in."""
    from app.db import database as source_io
    from app.user_roles import RoleChange

    product = runtime.product
    assert product is not None
    identity = ACCOUNT + username
    if actor.role != "admin":
        raise HTTPException(403, "An organization administrator must perform this action.")
    if not accounts_enabled(runtime):
        raise HTTPException(409, "Username and password sign-in is turned off for this workspace.")
    if identity == actor.id and (enabled is False or role == "member"):
        raise HTTPException(409, "Ask another administrator to remove your own access.")
    try:
        # Read before anything is written: an installation that has not applied the migration which
        # adds these roles (revision 24) must not be left with a person who cannot sign in.
        saved = await asyncio.to_thread(
            product.store_proxy.rows, "SELECT role,revision FROM account_roles WHERE user_id=?", (identity,),
        )
    except Exception:  # noqa: BLE001 - the driver's own error for a missing table differs by database
        raise HTTPException(409, "Apply the pending database migration before giving people usernames.") from None
    current = saved[0] if saved else {"role": "member", "revision": 0}
    encoded = await asyncio.to_thread(password_hash, password) if password else None
    try:
        async with runtime.database.sessions.begin() as db:
            row = None if create else await db.get(User, identity, with_for_update=True)
            if row is None:
                if not create or encoded is None:
                    raise HTTPException(404, "User not found.")
                row = User(
                    id=identity, username="product:" + hashlib.sha256(identity.encode()).hexdigest(),
                    display_name=display_name or username, password=encoded, role="member", enabled=enabled is not False,
                )
                db.add(row)
                await db.flush()
            elif encoded is not None or (enabled is not None and enabled != row.enabled):
                row.password, row.enabled = encoded or row.password, row.enabled if enabled is None else enabled
                row.auth_version += 1
                # A changed password or a disabled account stops the person's work: nothing continues unattended.
                await db.execute(update(Turn).where(
                    Turn.actor_id == identity,
                    Turn.status.in_(["queued", "starting", "running", "waiting", "steering", "signal_sent", "accepted"]),
                ).values(status="stopped", finished_at=now()))
            view = SettingsAccount(
                id=identity, username=username, display_name=display_name or row.display_name,
                role=role or row.role, enabled=row.enabled, auth_version=row.auth_version,
            )
    except IntegrityError:
        raise HTTPException(409, "That username already exists.") from None
    if create or display_name is not None:
        await source_io(product.store_proxy.oidc_identity, "account", {"sub": username, "name": view.display_name})
    if role is not None and role != current["role"]:
        # The product's own role change: its audit trail and its rule that one administrator remains.
        await asyncio.to_thread(
            product.roles.change, RoleChange(user_id=identity, role=role, revision=current["revision"]),
            product.security.session_info(request),
        )
    return view.model_copy(update={"role": role or current["role"]})


async def password_login(runtime: Runtime, password: str, request: Request, response: Response):
    product = runtime.product
    assert product is not None
    settings, security = product.settings, product.security
    security.check_origin(request)
    if settings.cloudflare_access_login or not settings.password_login_enabled:
        raise HTTPException(403, "Use your organization sign-in.")
    await runtime.database.limit_login(security.client_key(request), "product-password")
    if settings.workspace_password and hmac.compare_digest(password, settings.workspace_password):
        role = "admin"
    elif settings.workspace_member_password and hmac.compare_digest(password, settings.workspace_member_password):
        role = "member"
    else:
        raise HTTPException(401, "Incorrect workspace password.")
    # Only a verified existing authentication path creates/refreshes canonical
    # account rows. Native user projection never enrolls product accounts.
    await asyncio.to_thread(product.store.identity, {"method": "password", "role": role})
    sid = security.new_session(response, role)
    return {"csrf": security.csrf(sid), "authenticated": True, "role": role}


def routes(runtime: Runtime, actor) -> APIRouter:
    product = runtime.product
    assert product is not None
    router = APIRouter()
    router.include_router(product.google.routes(authorize=product.identity.authenticate))
    router.include_router(product.okta.routes(authorize=product.identity.authenticate))
    router.include_router(product.entra.routes(authorize=product.identity.authenticate))

    @router.get("/api/auth/identities", operation_id="listLinkedSignIns")
    async def identities(request: Request, user: User = Depends(actor)) -> LinkedSignIns:
        info = product.security.session_info(request) or {}
        can_link = info.get('method') in {'google', 'okta', 'entra'} and not product.settings.cloudflare_access_login
        records = await asyncio.to_thread(product.store_proxy.rows,
            "SELECT provider,issuer,email FROM oidc_identities WHERE user_id=?", (user.id,))
        if product.settings.entra_enabled():
            microsoft = await asyncio.to_thread(product.store_proxy.rows,
                "SELECT issuer FROM entra_identities WHERE user_id=?", (user.id,))
            records.extend({**dict(row), "provider": "entra"} for row in microsoft)
        providers = []
        name: Literal["google", "okta", "entra"]
        for name in ("google", "okta", "entra"):
            flow = getattr(product, name)
            issuer = flow.issuer
            providers.append(LinkedSignInProvider(
                provider=name, enabled=flow.enabled(),
                linked=any(row['provider'] == name and row['issuer'] == issuer for row in records)
                    or (not any(row['provider'] == name for row in records) and info.get('method') == name),
            ))
        return LinkedSignIns(email=info.get('identity', {}).get('email', ''), can_link=can_link, providers=providers)

    @router.put("/api/settings/users/role", operation_id="updateProductUserRole")
    async def role(body: RoleEdit, request: Request, user: User = Depends(actor)) -> ProductUserRoleResult:
        if user.role != "admin":
            raise HTTPException(403, "An organization administrator must perform this action.")
        from app.user_roles import RoleChange
        # Reuse the product's optimistic revision, last-admin protection, audit,
        # and writer lock. The handler rechecks the actor inside that transaction.
        info = product.security.session_info(request)
        result = await asyncio.to_thread(
            product.roles.change, RoleChange(**body.model_dump()), info,
        )
        return ProductUserRoleResult.model_validate(result)

    return router

"""Product sign-in and canonical user roles around the new execution core."""

from __future__ import annotations

import asyncio
import hmac
from typing import TYPE_CHECKING, Literal

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field

from .models import User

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


async def user_directory(runtime: Runtime) -> ProductUserDirectory:
    """GET /api/settings/users in product mode; settings_api owns the route."""
    product = runtime.product
    assert product is not None
    directory = await asyncio.to_thread(product.roles.directory)
    return ProductUserDirectory.model_validate({
        **directory,
        "users": [{
            **row, "id": row.get("user_id", row["email"]), "username": row["email"] or row.get("user_id", ""),
            "display_name": row["name"] or row["email"], "enabled": True,
        } for row in directory["users"]],
        "source": "product", "capabilities": {
            "read": True, "create": False, "update": False, "delete": False, "roles": True,
        },
        "note": "Organization sign-in manages accounts. Roles are shared with existing Moyai.",
    })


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
        principal = await product.identity.authenticate(request, mutation=True, admin=True)
        grant = principal.grant
        if grant is not None and grant.connected is not None:
            info = {"method": "gateway", "sid": str(grant.connected.session_id), "user_id": user.id}
        result = await asyncio.to_thread(
            product.roles.change, RoleChange(**body.model_dump()), info,
        )
        return ProductUserRoleResult.model_validate(result)

    return router

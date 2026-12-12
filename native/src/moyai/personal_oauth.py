"""Owner-scoped grants for the deployment's existing OAuth apps."""

from __future__ import annotations

import hashlib
import html
import json
import secrets
import time
from typing import TYPE_CHECKING, Literal
from urllib.parse import urlencode
from uuid import NAMESPACE_URL, uuid5

from app.connector_errors import ConnectorError
from app.public_url import app_path, cookie_name
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import HTMLResponse, RedirectResponse
from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, ValidationError
from sqlalchemy import delete, func, select, update
from sqlalchemy.dialects.postgresql import insert as postgres_insert

from .attention_policy import PERSONAL_OAUTH_KINDS, ConnectionAttentionView, declared_reads
from .connection_attention import authorize_mutation
from .connection_policy import ConnectionPolicy
from .models import Connection, User
from .oauth_models import OAuthAuthorization, OAuthCredential
from .oauth_providers import PROVIDERS, OAuthProvider, authorization_url, client_identity, exchange
from .personal_oauth_tools import probe_github_mcp

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

    from .contracts import Grant, RunScope
    from .database import Database
    from .runtime import Runtime

STATE_PREFIX = "personal-app:"


def digest(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def connection_id(owner: str, provider: str) -> str:
    return str(uuid5(NAMESPACE_URL, f"moyai-personal-oauth:{owner}:{provider}"))


def native_connections():
    """Only reviewed native accounts join the canonical catalog in product mode."""
    return Connection.kind.in_(["mcp", "litellm"]) | (Connection.kind.in_(list(PROVIDERS)) & select(
        OAuthCredential.connection_id,
    ).where(OAuthCredential.connection_id == Connection.id).exists())


async def connection_owner(
    database: Database, db: AsyncSession, actor_id: str, provider: str, surface: str,
) -> str | None:
    """Keep the sender's authority; resolve only a verified credential owner."""
    if surface in ("web", "automation"):
        return actor_id
    if surface != "slack" or provider != "github":
        return None
    if not actor_id.startswith("slack:"):
        return actor_id
    return await database.product_identity.personal_memory_owner(db, actor_id)


def personal_callback(request: Request) -> bool:
    """Dispatch a personal state at the app's already registered callback URL."""
    return request.method == "GET" and request.url.path in {
        f"/oauth/{provider}/callback" for provider in PROVIDERS
    } and request.query_params.get("state", "").startswith(STATE_PREFIX)


def public_oauth_landing(request: Request) -> bool:
    return request.method == "GET" and (
        request.url.path == "/oauth/personal/continue.js" or personal_callback(request)
    )


def landing(request: Request, public_url: str) -> Response:
    """A first-party page restores Strict cookies; only /complete redeems the code."""
    provider = request.url.path.split("/")[2]
    params = {key: request.query_params.get(key, "") for key in ("state", "code", "error")}
    if len(params["state"]) > 200 or len(params["code"]) > 8192 or len(params["error"]) > 200:
        raise HTTPException(400, "Invalid authorization response.")
    destination = app_path(public_url, f"/oauth/personal/{provider}/complete") + "?" + urlencode(params)
    script = app_path(public_url, "/oauth/personal/continue.js")
    return HTMLResponse(
        '<!doctype html><html lang="en"><head><meta charset="utf-8">'
        '<meta name="referrer" content="no-referrer"><title>Connecting your app · Moyai</title>'
        f'<script src="{html.escape(script, quote=True)}" defer></script></head>'
        '<body><h1>Completing your connection…</h1>'
        f'<a id="continue" href="{html.escape(destination, quote=True)}">Continue to Moyai</a></body></html>',
        headers={"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"},
    )


class PersonalOAuthView(BaseModel):
    model_config = ConfigDict(json_schema_serialization_defaults_required=True)
    provider: OAuthProvider
    name: str
    configured: bool
    connected: bool
    reconnect_required: bool = False
    calendar_event_writes: bool = False
    calendar_existing_changes: bool = False
    connection_id: str | None
    revision: int = 0
    use_proactively: bool | None = None
    attention_status: Literal["disabled", "unavailable", "paused", "pending", "active"] | None = None
    attention: ConnectionAttentionView | None = None


class PersonalOAuthRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    use_proactively: bool = True
    calendar_event_writes: bool = False
    calendar_existing_changes: bool = False


class AuthorizationMaterial(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, hide_input_in_errors=True)
    verifier: str
    calendar_event_writes: bool = Field(default=False, exclude_if=lambda value: not value)
    calendar_existing_changes: bool = Field(default=False, exclude_if=lambda value: not value)
    client_id: str
    use_proactively: bool
    authorization_revision: int = Field(ge=1)


class PersonalAttentionEdit(BaseModel):
    model_config = ConfigDict(extra="forbid")
    revision: int = Field(ge=1)
    use_proactively: bool


class PersonalAttentionUpdated(BaseModel):
    model_config = ConfigDict(json_schema_serialization_defaults_required=True)
    revision: int
    use_proactively: bool


class PersonalOAuthStart(BaseModel):
    model_config = ConfigDict(json_schema_serialization_defaults_required=True)
    url: str


class PersonalOAuthDisconnected(BaseModel):
    model_config = ConfigDict(json_schema_serialization_defaults_required=True)
    connected: bool = False


class PersonalOAuthReconnectRequired(PermissionError):
    """Saved personal OAuth credentials expired, could not be renewed, or belong to an old app config."""


async def credentials(database: Database, scope: RunScope, grant: Grant) -> dict:
    """Resolve and renew secrets on the worker, outside durable turn payloads."""
    await database.authorize_scope(scope)
    service = database.product_connections
    if service is None:
        raise PermissionError("The deployment's app connections are unavailable.")
    provider = TypeAdapter(OAuthProvider).validate_python(grant.kind)
    async with database.sessions.begin() as db:
        owner = (
            await database.bot_execution.connection_giver(db, scope, grant) if scope.bot is not None
            else await connection_owner(database, db, scope.actor_id, provider, scope.authority.surface)
        )
        if owner is None:
            raise PermissionError("Link your work account and connect GitHub in Settings > Connections.")
        # Serialize refreshes across processes before reading a rotating token.
        await db.execute(update(Connection).where(
            Connection.id == grant.id, Connection.owner_id == owner,
            Connection.enabled.is_(True), Connection.shared.is_(False),
        ).values(revision=Connection.revision))
        account = await db.get(Connection, grant.id, populate_existing=True)
        saved = await db.get(OAuthCredential, grant.id, populate_existing=True)
        if (
            account is None or saved is None or not account.enabled or account.shared
            or account.owner_id != owner
            or account.revision - json.loads(account.policy).get("attention_revisions", 0) != grant.revision
            or account.kind != grant.kind or not saved.encrypted
        ):
            raise PermissionError("This personal connection changed. Connect it again in Settings.")
        tokens = json.loads(database.security.unseal(saved.encrypted))
        if not tokens.get("client_id") or await client_identity(service, provider) != tokens["client_id"]:
            raise PersonalOAuthReconnectRequired("The app configuration changed. Connect your account again.")
        if tokens.get("expires_at") and tokens["expires_at"] < time.time() + 90:
            try:
                tokens = await exchange(service, provider, tokens["client_id"], previous=tokens)
            except ConnectorError as error:
                if provider in {"gitlab", "gmail", "google_calendar"} and error.retryable:
                    raise
                raise PersonalOAuthReconnectRequired("Your personal connection could not be renewed. Reconnect it in Settings.") from None
            saved.encrypted = database.security.seal(tokens)
            saved.revision += 1
    await database.authorize_scope(scope)
    return tokens


async def access_token(database: Database, scope: RunScope, grant: Grant) -> str:
    return (await credentials(database, scope, grant))["access_token"]


def routes(runtime: Runtime, actor) -> APIRouter:
    router = APIRouter()
    settings, database, security = runtime.settings, runtime.database, runtime.security

    def service():
        return runtime.product_connections

    def session_cookie() -> str:
        # Resolve lazily; constructing unrelated routers needs no product session.
        return cookie_name("workspace_session", settings.public_url)

    def require_individual(request: Request) -> None:
        principal = getattr(request.state, "product_principal", None)
        if principal is None or not principal.individual:
            raise HTTPException(403, "Sign in with your individual work account to connect personal apps.")

    async def current(request: Request, user: User) -> None:
        require_individual(request)
        await runtime.product_identity.require_request_current(request)
        fresh = await database.user(user.id)
        if not fresh.enabled or fresh.auth_version != user.auth_version:
            raise HTTPException(401, "Your account changed. Sign in again.")

    @router.get("/api/personal-connections", operation_id="listPersonalConnections")
    async def inventory(request: Request, user: User = Depends(actor)) -> list[PersonalOAuthView]:
        require_individual(request)
        clients = {provider: await client_identity(service(), provider) for provider in PROVIDERS}
        async with database.sessions() as db:
            rows = {row.kind: row for row in await db.scalars(select(Connection).join(
                OAuthCredential, OAuthCredential.connection_id == Connection.id,
            ).where(Connection.owner_id == user.id, Connection.shared.is_(False)))}
            reconnect = set()  # GitHub and GitLab sign-ins made with an application the deployment no longer uses.
            for provider in ("github", "gitlab"):
                if (row := rows.get(provider)) and row.enabled:
                    saved = await db.get(OAuthCredential, row.id)
                    saved_client = (
                        json.loads(security.unseal(saved.encrypted)).get("client_id") if saved and saved.encrypted else None
                    )
                    if not clients[provider] or clients[provider] != saved_client:
                        reconnect.add(provider)
            connected = {provider: row.id for provider, row in rows.items() if row.enabled and provider not in reconnect}
            from .connection_attention import native_grant, view
            attention = {
                provider: await view(
                    runtime.product_automations, database, db, user.id, native_grant(row),
                    shared=row.shared, enabled=provider in connected,
                ) for provider, row in rows.items()
            }
        calendar_account = rows.get("google_calendar")
        calendar_tools = set()
        if calendar_account and calendar_account.enabled and not calendar_account.read_only:
            policy = ConnectionPolicy.model_validate_json(calendar_account.policy)
            if policy.calendar_event_writes:
                calendar_tools.update(policy.allowed_tools or [])
        return [
            PersonalOAuthView(
                provider=provider, name=name, configured=bool(clients[provider]),
                connected=provider in connected,
                reconnect_required=provider in reconnect,
                calendar_event_writes=provider == "google_calendar" and "create_event" in calendar_tools,
                calendar_existing_changes=provider == "google_calendar" and {"edit_event", "cancel_event"} <= calendar_tools,
                connection_id=connected.get(provider),
                revision=rows[provider].revision if rows.get(provider) else 0,
                use_proactively=(
                    None if provider not in PERSONAL_OAUTH_KINDS else
                    ConnectionPolicy.model_validate_json(rows[provider].policy).use_proactively
                    if rows.get(provider) else True
                ),
                attention_status=(
                    attention[provider].status if provider in attention else
                    "unavailable" if runtime.product_automations is None else "disabled"
                ),
                attention=attention.get(provider),
            ) for provider, name in PROVIDERS.items()
        ]

    @router.post("/api/personal-connections/{provider}/oauth", operation_id="startPersonalConnection")
    async def start(
        provider: OAuthProvider, request: Request, body: PersonalOAuthRequest | None = None,
        user: User = Depends(actor),
    ) -> PersonalOAuthStart:
        require_individual(request)
        calendar_event_writes = body.calendar_event_writes if body else False
        calendar_existing_changes = body.calendar_existing_changes if body else False
        if (calendar_event_writes or calendar_existing_changes) and provider != "google_calendar":
            raise HTTPException(422, "Meeting changes require a Calendar connection.")
        client = await client_identity(service(), provider)
        if not client:
            raise HTTPException(409, f"{PROVIDERS[provider]} is not enabled on this Moyai deployment yet.")
        session = request.cookies.get(session_cookie(), "")
        if not session:
            raise HTTPException(401, "Sign in again before connecting an account.")
        identity = connection_id(user.id, provider)
        state, verifier = STATE_PREFIX + secrets.token_urlsafe(32), secrets.token_urlsafe(48)
        await current(request, user)
        async with database.sessions.begin() as db:
            await authorize_mutation(runtime, db, request, user)
            created = await db.scalar(postgres_insert(Connection).values(
                id=identity, owner_id=user.id, kind=provider, name=f"Personal {PROVIDERS[provider]}",
                credential=security.seal(""), shared=False, read_only=False, enabled=False,
                revision=1, policy=ConnectionPolicy(oauth=True).model_dump_json(),
            ).on_conflict_do_nothing(index_elements=["id"]).returning(Connection.id))
            await db.execute(postgres_insert(OAuthCredential).values(
                connection_id=identity, encrypted="", revision=1,
            ).on_conflict_do_nothing(index_elements=["connection_id"]))
            # Lock the account without revoking working grants while consent is pending.
            revision = await db.scalar(select(Connection.revision).where(
                Connection.id == identity,
            ).with_for_update())
            authorization_revision = await db.scalar(update(OAuthCredential).where(
                OAuthCredential.connection_id == identity,
            ).values(
                authorization_revision=func.coalesce(OAuthCredential.authorization_revision, 0) + 1,
            ).returning(OAuthCredential.authorization_revision))
            assert revision is not None and authorization_revision is not None
            account = await db.get(Connection, identity, populate_existing=True)
            assert account is not None
            await db.execute(delete(OAuthAuthorization).where(
                (OAuthAuthorization.expires_at < int(time.time()))
                | ((OAuthAuthorization.owner_id == user.id) & (OAuthAuthorization.provider == provider)),
            ))
            db.add(OAuthAuthorization(
                state_hash=digest(state), owner_id=user.id, provider=provider,
                session_hash=digest(session), auth_version=user.auth_version,
                connection_id=identity, connection_revision=revision,
                expires_at=int(time.time()) + 600,
                encrypted=security.seal(AuthorizationMaterial(
                    verifier=verifier, client_id=client, calendar_event_writes=calendar_event_writes,
                    calendar_existing_changes=calendar_existing_changes,
                    use_proactively=provider in PERSONAL_OAUTH_KINDS and (
                        body.use_proactively if body is not None else
                        True if created is not None else ConnectionPolicy.model_validate_json(account.policy).use_proactively
                    ),
                    authorization_revision=authorization_revision,
                ).model_dump()),
            ))
        return PersonalOAuthStart(url=await authorization_url(
            service(), provider, state, verifier, calendar_event_writes=calendar_event_writes or calendar_existing_changes,
        ))

    def result(provider: OAuthProvider, status: str) -> RedirectResponse:
        return RedirectResponse(
            app_path(settings.public_url, f"/?personal_connection={status}&provider={provider}#settings/connections"),
            status_code=303, headers={"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"},
        )

    @router.get("/oauth/personal/continue.js", include_in_schema=False)
    async def continue_script() -> Response:
        return Response(
            "window.location.replace(document.getElementById('continue').href);",
            media_type="application/javascript",
            headers={"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"},
        )

    @router.get("/oauth/personal/{provider}/complete", include_in_schema=False)
    async def complete(
        provider: OAuthProvider, request: Request, user: User = Depends(actor),
        state: str = "", code: str = "", error: str = "",
    ) -> Response:
        require_individual(request)
        if len(state) > 200 or len(code) > 8192 or len(error) > 200:
            return result(provider, "failed")
        async with database.sessions.begin() as db:
            await authorize_mutation(runtime, db, request, user)
            pending = (await db.execute(delete(OAuthAuthorization).where(
                OAuthAuthorization.state_hash == digest(state),
                OAuthAuthorization.owner_id == user.id, OAuthAuthorization.provider == provider,
                OAuthAuthorization.auth_version == user.auth_version,
                OAuthAuthorization.session_hash == digest(request.cookies.get(session_cookie(), "")),
                OAuthAuthorization.expires_at > int(time.time()),
            ).returning(OAuthAuthorization))).scalar_one_or_none()
        if pending is None:
            return result(provider, "expired")
        if error or not code:
            return result(provider, "cancelled")
        try:
            material = AuthorizationMaterial.model_validate_json(security.unseal(pending.encrypted))
        except ValidationError:
            return result(provider, "expired")
        try:
            tokens = await exchange(
                service(), provider, material.client_id, code=code, verifier=material.verifier,
                calendar_event_writes=material.calendar_event_writes or material.calendar_existing_changes,
            )
            if provider == "github":
                await probe_github_mcp(tokens["access_token"], mcp_url=service().github_mcp_url)
            await current(request, user)
        except ConnectorError as exc:
            return result(provider, "mcp_failed" if exc.code == "mcp_unavailable" else "failed")
        google = provider in {"gmail", "google_calendar"}
        proactive = material.use_proactively
        if proactive and runtime.product_automations is not None:
            await database.dots.open(user)
        sync_id = None
        async with database.sessions.begin() as db:
            await authorize_mutation(runtime, db, request, user)
            account = await db.scalar(select(Connection).where(
                Connection.id == pending.connection_id, Connection.owner_id == user.id,
            ).with_for_update())
            credential = await db.get(OAuthCredential, pending.connection_id, populate_existing=True)
            if (
                account is None or credential is None or account.shared
                or account.revision != pending.connection_revision
                or credential.authorization_revision != material.authorization_revision
            ):
                return result(provider, "expired")
            account.enabled = True
            account.revision += 1
            policy = ConnectionPolicy.model_validate_json(account.policy)
            policy.use_proactively = proactive
            if runtime.product_automations is not None and (proactive or policy.attention_tools is not None):
                available = {name for name in declared_reads(provider, policy) or [] if policy.allows(name)}
                policy.attention_tools = sorted(
                    available if policy.attention_tools is None else available.intersection(policy.attention_tools)
                )
            if google:
                policy.calendar_event_writes = (material.calendar_event_writes or material.calendar_existing_changes) and tokens.get("calendar_event_writes") is True
                account.read_only = not policy.calendar_event_writes
                policy.oauth_account = digest(material.client_id + ":" + tokens["subject"])
                allowed = set(declared_reads(provider, policy) or [])
                if policy.calendar_event_writes:
                    if material.calendar_event_writes:
                        allowed.add("create_event")
                    if material.calendar_existing_changes:
                        allowed.update(("edit_event", "cancel_event"))
                    policy.require_approval = True
                policy.allowed_tools = sorted(allowed)
            else:
                # Until a provider's stable user identity is available, reconnect
                # starts fresh discovery state without copying old private summaries.
                policy.oauth_account = digest(f"{material.client_id}:{material.authorization_revision}")
            account.policy = policy.model_dump_json()
            credential.encrypted = security.seal(tokens)
            credential.revision += 1
            if runtime.product_automations is not None:
                from .connection_attention import configure
                await db.flush()
                sync_id = await configure(runtime.product_automations, db, request.state.product_identity_grant)
        if sync_id is not None and runtime.product_automations is not None:
            await runtime.product_automations.request_sync(sync_id)
        return result(provider, "success")

    @router.patch("/api/personal-connections/{provider}/attention", operation_id="updatePersonalConnectionAttention")
    async def attention(
        provider: OAuthProvider, body: PersonalAttentionEdit, request: Request, user: User = Depends(actor),
    ) -> PersonalAttentionUpdated:
        require_individual(request)
        if provider not in PERSONAL_OAUTH_KINDS:
            raise HTTPException(409, "Dot does not use this connection.")
        if body.use_proactively and runtime.product_automations is None:
            raise HTTPException(409, "Background attention is unavailable on this installation.")
        await current(request, user)
        if body.use_proactively and runtime.product_automations is not None:
            await database.dots.open(user)
        sync_id = None
        async with database.sessions.begin() as db:
            await authorize_mutation(runtime, db, request, user)
            account = await db.scalar(select(Connection).where(
                Connection.id == connection_id(user.id, provider), Connection.owner_id == user.id,
                Connection.shared.is_(False), Connection.enabled.is_(True),
            ).with_for_update())
            if account is None or account.revision != body.revision:
                raise HTTPException(409, "The connection changed. Refresh and try again.")
            policy = ConnectionPolicy.model_validate_json(account.policy)
            if body.use_proactively:
                from .connection_attention import provider_enabled

                if not await provider_enabled(database, db, provider):
                    raise HTTPException(409, "This provider is disabled by the workspace.")
                reads = sorted(name for name in declared_reads(provider, policy) or [] if policy.allows(name))
                if policy.attention_tools is not None:
                    reads = sorted(set(reads).intersection(policy.attention_tools))
                if not reads:
                    raise HTTPException(422, "This connection has no allowed read tools.")
                policy.attention_tools = reads
            policy.use_proactively = body.use_proactively
            policy.attention_revisions += account.kind not in {"gmail", "google_calendar"}
            account.policy = policy.model_dump_json()
            account.revision += 1
            revision = account.revision
            await db.flush()
            if runtime.product_automations is not None:
                from .connection_attention import configure
                sync_id = await configure(
                    runtime.product_automations, db, request.state.product_identity_grant,
                    changed=frozenset({account.id}),
                )
        if sync_id is not None and runtime.product_automations is not None:
            await runtime.product_automations.request_sync(sync_id)
        return PersonalAttentionUpdated(revision=revision, use_proactively=body.use_proactively)

    @router.delete("/api/personal-connections/{provider}", operation_id="disconnectPersonalConnection")
    async def disconnect(
        provider: OAuthProvider, request: Request, user: User = Depends(actor),
    ) -> PersonalOAuthDisconnected:
        require_individual(request)
        await current(request, user)
        identity = connection_id(user.id, provider)
        sync_id = None
        async with database.sessions.begin() as db:
            await authorize_mutation(runtime, db, request, user)
            await db.execute(update(Connection).where(
                Connection.id == identity, Connection.owner_id == user.id,
            ).values(enabled=False, revision=Connection.revision + 1))
            await db.execute(update(OAuthCredential).where(
                OAuthCredential.connection_id == identity,
            ).values(encrypted="", revision=OAuthCredential.revision + 1))
            await db.execute(delete(OAuthAuthorization).where(
                OAuthAuthorization.owner_id == user.id, OAuthAuthorization.provider == provider,
            ))
            if runtime.product_automations is not None:
                from .connection_attention import configure
                await db.flush()
                sync_id = await configure(
                    runtime.product_automations, db, request.state.product_identity_grant,
                    changed=frozenset({identity}),
                )
        if sync_id is not None and runtime.product_automations is not None:
            await runtime.product_automations.request_sync(sync_id)
        return PersonalOAuthDisconnected()

    return router

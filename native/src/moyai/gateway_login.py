"""Sign in through LiteLLM Gateway, then run that person's model calls as them.

The gateway's native-client sign-in (``/.well-known/litellm-cli-auth``) mints a credential for one
user and the team they picked. For a hosted Moyai the gateway binds it to a key held here (RFC 9449
DPoP), expires it in minutes and renews it with a rotating refresh token. The credential, the refresh
token and the key are stored sealed, and every model request carries a fresh proof, so a credential
that leaks on its own is useless.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import secrets
import time
from collections.abc import Awaitable, Callable, Iterator
from contextlib import contextmanager
from http.cookiejar import Cookie, CookieJar, DefaultCookiePolicy
from typing import TYPE_CHECKING, Any
from urllib.parse import urlencode, urlsplit
from urllib.request import Request as CookieRequest

import httpx
import jwt
from app.db import database as source_io
from app.model_selection import gateway_model
from app.oidc_sso import SignInRedirect
from app.public_url import app_path, cookie_name
from app.scheduling_diagnostics import elapsed_ms, record
from cryptography.fernet import InvalidToken
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import RedirectResponse
from jwt.algorithms import ECAlgorithm
from sqlalchemy.ext.asyncio import AsyncSession

from .connection_policy import ConnectionPolicy
from .gateway_config import GatewayConfig
from .gateway_login_models import GatewayCredential
from .gateway_registration import GatewayRegistration, callback_url, register
from .models import Connection, User, new_id

if TYPE_CHECKING:
    from .database import Database
    from .runtime import Runtime

COOKIE = "moyai_gateway_login"
FLOW_SECONDS = 600
RENEW_BEFORE_SECONDS = 60
MODELS_SECONDS = 300
SIGN_IN_AGAIN = "Sign in to LiteLLM Gateway again to keep using models."
Unreachable = httpx.HTTPError  # The gateway did not answer a renewal; the grant is kept and the call retried.


def origin(database: Database) -> str:
    return GatewayConfig(url=database.settings.gateway_url).url


class _NoCookies(DefaultCookiePolicy):
    def set_ok(self, cookie: Cookie, request: CookieRequest) -> bool:
        return False


class GatewayLoginClient:
    """One connection pool per runtime. User tokens and proofs are passed per request."""

    def __init__(self) -> None:
        self._client: httpx.AsyncClient | None = None
        self._pool_lock = asyncio.Lock()
        self._lock = asyncio.Lock()
        self._registration: GatewayRegistration | None = None
        self._renew_at = 0.0
        self.one_gateway: Callable[[str], Awaitable[None]] | None = None

    async def http(self, database: Database) -> httpx.AsyncClient:
        async with self._pool_lock:
            if self._client is None:
                # Loading the host's TLS trust store can block unrelated API requests.
                self._client = await asyncio.to_thread(
                    httpx.AsyncClient,
                    timeout=20,
                    limits=httpx.Limits(max_connections=100, max_keepalive_connections=20, keepalive_expiry=60),
                    cookies=CookieJar(policy=_NoCookies()),
                    transport=getattr(database, "gateway_login_transport", None),
                )
            return self._client

    async def registration(self, database: Database, callback: str) -> GatewayRegistration:
        gateway = origin(database)
        async with self._lock:
            value = self._registration
            if value and (value.gateway, value.callback) == (gateway, callback) and time.monotonic() < self._renew_at:
                return value
            if configured := database.settings.gateway_login_registration:
                value = GatewayRegistration.model_validate_json(configured)
                if (value.gateway, value.callback) != (gateway, callback):
                    raise ValueError("Register this gateway and callback URL before signing in.")
                self._renew_at = float("inf")
            else:
                value = await register(await self.http(database), gateway, callback)
                # Old installations discover a fresh registration after a gateway key rotation.
                self._renew_at = time.monotonic() + 300
            if self.one_gateway:
                # This process has just learned which gateway the deployment is on, first at startup after its
                # configuration changed: the accounts of any other gateway stop working now.
                await self.one_gateway(value.issuer)
            self._registration = value
            return value

    async def warm(self, database: Database, callback: str) -> None:
        try:
            await self.http(database)
            await self.registration(database, callback)
        except (httpx.HTTPError, ValueError, KeyError, TypeError):
            # A later sign-in retries when the gateway was unavailable at startup.
            record("gateway_login_warmup_failed")

    async def close(self) -> None:
        if self._client is not None:
            await self._client.aclose()
            self._client = None
        self._registration = None


@contextmanager
def _timing(phase: str) -> Iterator[None]:
    started = time.monotonic()
    try:
        yield
    finally:
        record("gateway_login_timing", phase=phase, duration_ms=elapsed_ms(started))


def _digest(value: str) -> str:
    return base64.urlsafe_b64encode(hashlib.sha256(value.encode()).digest()).rstrip(b"=").decode()


def proof(key: str, method: str, url: str, token: str | None = None) -> str:
    private = serialization.load_pem_private_key(key.encode(), None)
    assert isinstance(private, ec.EllipticCurvePrivateKey)
    claims: dict[str, Any] = {"jti": secrets.token_urlsafe(16), "htm": method, "htu": url, "iat": int(time.time())}
    if token is not None:
        claims["ath"] = _digest(token)
    jwk = json.loads(ECAlgorithm.to_jwk(private.public_key()))
    return jwt.encode(claims, private, algorithm="ES256", headers={"typ": "dpop+jwt", "jwk": jwk})


async def _grant(database: Database, saved: dict[str, Any], grant: dict[str, str]) -> dict[str, Any]:
    """Redeem a code or a refresh token. The gateway decides whether the credential is key-bound."""
    client = await database.gateway_login_client.http(database)
    response = await client.post(
        origin(database) + "/token",
        data={**grant, "client_id": saved["client_id"], "resource": saved["issuer"]},
        headers={"DPoP": proof(saved["key"], "POST", saved["issuer"] + "/token")},
    )
    response.raise_for_status()
    issued = response.json()
    for name in ("access_token", "refresh_token", "user_id"):
        if not isinstance(issued.get(name), str) or not issued[name]:
            raise ValueError("The gateway returned an incomplete credential.")
    # A gateway that states the person's name or email is how they are shown here; an older one leaves their ID.
    name = next((
        " ".join(issued[field].split()) for field in ("user_alias", "user_email")
        if isinstance(issued.get(field), str) and issued[field].strip()
    ), issued["user_id"])
    return {
        **saved, "access_token": issued["access_token"], "refresh_token": issued["refresh_token"],
        "bound": issued.get("token_type") == "DPoP", "expires_at": int(time.time()) + int(issued["expires_in"]),
        "user_id": issued["user_id"], "team_id": issued.get("team_id"), "user_role": issued.get("user_role"),
        "name": name,
    }


async def authorize_request(request: Any, database: Database, actor_id: str, *, connection_id: str | None = None) -> bool:
    """Sign a Gateway request for its original user and, for resource grants, its admitted connection.

    Anyone else keeps the deployment key, and the answer is False. Someone who signed in through the
    gateway never falls back to it: once they sign out, or the gateway refuses to renew their credential,
    their model requests fail. A gateway that is unreachable or answers 5xx fails this attempt only, for
    the caller to retry.
    """
    async with database.sessions.begin() as db:
        row = await db.get(GatewayCredential, actor_id, with_for_update=True)
        if row is None:
            if connection_id is not None:
                raise PermissionError(SIGN_IN_AGAIN)
            return False
        saved = json.loads(database.security.unseal(row.encrypted))
        if not saved or (connection_id is not None and (
            saved.get("connection_id") != connection_id or not saved.get("bound")
        )):
            raise PermissionError(SIGN_IN_AGAIN)
        if connection_id is not None:
            destination = urlsplit(str(request.url))
            configured = urlsplit(origin(database))
            if ((destination.scheme, destination.netloc) != (configured.scheme, configured.netloc)
                    or not destination.path.startswith(configured.path.rstrip("/") + "/")):
                raise PermissionError("The signed-in connection must use the configured gateway.")
        if saved["expires_at"] < time.time() + RENEW_BEFORE_SECONDS:
            try:
                renewed = await _grant(database, saved, {
                    "grant_type": "refresh_token", "refresh_token": saved["refresh_token"],
                })
            except httpx.HTTPStatusError as refused:
                # A gateway that is down keeps the grant; only a refusal means signing in again.
                if refused.response.status_code >= 500:
                    raise
                raise PermissionError(SIGN_IN_AGAIN) from None
            except (ValueError, KeyError, TypeError):
                raise PermissionError(SIGN_IN_AGAIN) from None
            if (renewed["user_id"], renewed.get("team_id")) != (saved["user_id"], saved.get("team_id")) or (
                saved.get("connection_id") and not renewed["bound"]
            ):
                raise PermissionError(SIGN_IN_AGAIN)
            saved = renewed
            row.encrypted, row.revision = database.security.seal(saved), row.revision + 1
    token = saved["access_token"]
    if not saved["bound"]:
        request.headers["Authorization"] = "Bearer " + token
        return True
    route = request.url.path[len(urlsplit(origin(database)).path):]
    request.headers["Authorization"] = "DPoP " + token
    request.headers["DPoP"] = proof(saved["key"], request.method, saved["issuer"] + route, token)
    return True


async def remove_resource_connection(db: AsyncSession, saved: dict[str, Any], user_id: str) -> None:
    if connection_id := saved.get("connection_id"):
        connection = await db.get(Connection, connection_id)
        if connection is not None and connection.owner_id == user_id:
            await db.delete(connection)


async def active_resource_connection(database: Database, db: AsyncSession, actor_id: str) -> str | None:
    if not database.settings.gateway_login:
        return None
    row = await db.get(GatewayCredential, actor_id)
    return json.loads(database.security.unseal(row.encrypted)).get("connection_id") if row else None


async def models(database: Database, actor_id: str) -> list[str]:
    """The models to offer this person: once signed in through the gateway, the ones LiteLLM lets them call.

    The list is kept with their sign-in: reused for five minutes, and for as long after that as the
    gateway cannot give a newer one. Anyone else, and a sign-in the gateway has never listed models for,
    is offered the enabled models.
    """
    enabled = database.settings.models
    async with database.sessions() as db:
        row = await db.get(GatewayCredential, actor_id) if database.settings.gateway_login else None
    saved = json.loads(database.security.unseal(row.encrypted)) if row else {}
    connection_id, listed = saved.get("connection_id"), saved.get("models", [])
    if connection_id is None:
        return enabled
    if saved.get("models_at", 0) < time.time() - MODELS_SECONDS:
        try:
            client = await database.gateway_login_client.http(database)
            request = client.build_request("GET", origin(database) + "/v1/models", timeout=5)
            await authorize_request(request, database, actor_id, connection_id=connection_id)
            response = await client.send(request)
            response.raise_for_status()
            listed = [
                item["id"] for item in response.json()["data"]
                # A wildcard route is not a model to pick, and "default" is how the agent names its own model.
                if "*" not in item["id"] and item["id"] != "default" and len(item["id"]) <= 200
            ]
        except (httpx.HTTPError, PermissionError, ValueError, KeyError, TypeError):
            pass  # The last list the gateway gave is still the best answer.
        else:
            async with database.sessions.begin() as db:
                row = await db.get(GatewayCredential, actor_id, with_for_update=True)
                saved = json.loads(database.security.unseal(row.encrypted)) if row else {}
                # Signing out, or in again, since this began leaves nothing here to add the list to.
                if row is not None and saved.get("connection_id") == connection_id:
                    saved |= {"models": listed, "models_at": int(time.time())}
                    row.encrypted, row.revision = database.security.seal(saved), row.revision + 1
    # A Moyai preference on a gateway model, such as Ultrafast, follows that model.
    return [*listed, *(name for name in enabled if name not in listed and gateway_model(name) in listed)] or enabled


async def sign_out(database: Database, user_id: str) -> None:
    """End every session of someone who signed in through the gateway, and their gateway grant.

    The emptied row stays so their unfinished work cannot continue on the deployment key. Revocation
    is best effort; the credential expires in minutes either way.
    """
    async with database.sessions.begin() as db:
        user = await db.get(User, user_id, with_for_update=True)
        row = await db.get(GatewayCredential, user_id, with_for_update=True)
        saved = json.loads(database.security.unseal(row.encrypted)) if row is not None else {}
        if row is None or user is None or not saved:
            return
        await remove_resource_connection(db, saved, user_id)
        row.encrypted, row.revision = database.security.seal({}), row.revision + 1
        user.auth_version += 1
    try:
        client = await database.gateway_login_client.http(database)
        await client.post(origin(database) + "/revoke", data={
            "token": saved["refresh_token"], "client_id": saved["client_id"],
        })
    except httpx.HTTPError:
        pass


def routes(runtime: Runtime, *, enabled: bool) -> APIRouter:
    router = APIRouter()
    settings, database, security, product = runtime.settings, runtime.database, runtime.security, runtime.product
    callback_uri = callback_url(settings.public_url)
    database.gateway_login_client.one_gateway = lambda issuer: source_io(product.store_proxy.one_gateway, issuer)
    flow_cookie = cookie_name(COOKIE, settings.public_url)
    flow_path = app_path(settings.public_url, "/auth/litellm")

    def finished(target: str) -> RedirectResponse:
        response = RedirectResponse(app_path(settings.public_url, target), status_code=303)
        response.delete_cookie(flow_cookie, path=flow_path)
        return response

    @router.post("/api/auth/litellm/start", operation_id="startGatewaySignIn")
    async def start(request: Request, response: Response) -> SignInRedirect:
        if not enabled:
            raise HTTPException(409, "LiteLLM Gateway sign-in is not enabled.")
        await database.limit_login(request.client.host if request.client else "unknown", "litellm-gateway")
        try:
            with _timing("registration"):
                registration = await database.gateway_login_client.registration(database, callback_uri)
        except (httpx.HTTPError, ValueError, KeyError, TypeError):
            raise HTTPException(503, "LiteLLM Gateway sign-in is temporarily unavailable.") from None
        state, verifier = secrets.token_urlsafe(32), secrets.token_urlsafe(48)
        response.set_cookie(
            flow_cookie, security.seal({"state": state, "verifier": verifier, "client_id": registration.client_id, "issuer": registration.issuer}),
            max_age=FLOW_SECONDS, httponly=True, secure=settings.secure_cookies, samesite="lax", path=flow_path,
        )
        return SignInRedirect(url=registration.authorize + "?" + urlencode({
            "response_type": "code", "client_id": registration.client_id, "redirect_uri": callback_uri, "state": state,
            "code_challenge": _digest(verifier), "code_challenge_method": "S256", "resource": registration.issuer,
        }))

    @router.get("/auth/litellm/callback", response_class=RedirectResponse, include_in_schema=False)
    async def callback(request: Request, state: str = "", code: str = "", error: str = "") -> RedirectResponse:
        if not enabled:
            raise HTTPException(409, "LiteLLM Gateway sign-in is not enabled.")
        try:
            flow = json.loads(security.cipher.decrypt(request.cookies.get(flow_cookie, "").encode(), ttl=FLOW_SECONDS))
        except (InvalidToken, ValueError):
            return finished("/?signin=failed")
        if error or not code or len(code) > 4096 or not hmac.compare_digest(state, flow["state"]):
            return finished("/?signin=cancelled" if error else "/?signin=failed")
        key = ec.generate_private_key(ec.SECP256R1()).private_bytes(
            serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption(),
        ).decode()
        try:
            with _timing("token_exchange"):
                saved = await _grant(database, {"client_id": flow["client_id"], "issuer": flow["issuer"], "key": key}, {
                    "grant_type": "authorization_code", "code": code, "redirect_uri": callback_uri,
                    "code_verifier": flow["verifier"],
                })
        except (httpx.HTTPError, ValueError, KeyError, TypeError):
            return finished("/?signin=failed")
        if len(saved["user_id"]) > 255:
            return finished("/?signin=failed")  # A product account ID is never shortened.
        identity = {"issuer": saved["issuer"], "sub": saved["user_id"], "name": saved["name"][:160]}
        # A gateway that states the person's role decides it at every sign-in; an older one leaves it to Moyai.
        role = saved["user_role"] and ("admin" if saved["user_role"] == "proxy_admin" else "member")
        try:
            # The product owns its accounts: enroll the person there, then mirror them for this core.
            with _timing("account_lookup"):
                account = await source_io(product.store_proxy.oidc_identity, "litellm", identity)
                if role:
                    await source_io(product.roles.follow, account, role, "LiteLLM Gateway")
                principal = await product.identity.current(account)
            with _timing("session_persistence"):
                async with database.sessions.begin() as db:
                    user = await product.identity.project_native_user(db, principal)
                    await db.refresh(user, with_for_update=True)
                    row = await db.get(GatewayCredential, user.id, with_for_update=True)
                    previous = json.loads(database.security.unseal(row.encrypted)) if row else {}
                    previous_id = previous.get("connection_id")
                    same_access = saved["bound"] and previous_id and all(
                        saved.get(field) == previous.get(field) for field in ("issuer", "user_id", "team_id", "user_role")
                    )
                    if same_access:
                        saved["connection_id"] = previous_id
                    else:
                        if previous and (previous_id or saved["bound"]):
                            await remove_resource_connection(db, previous, user.id)
                            user.auth_version += 1
                        if saved["bound"]:
                            saved["connection_id"] = new_id()
                            policy = ConnectionPolicy(gateway_login=True, gateway=GatewayConfig(url=origin(database)))
                            db.add(Connection(
                                id=saved["connection_id"], owner_id=user.id, name="LiteLLM Gateway", kind="litellm",
                                shared=False, read_only=False, credential=security.seal(""), policy=policy.model_dump_json(),
                            ))
                    if row is None:
                        db.add(GatewayCredential(user_id=user.id, encrypted=security.seal(saved)))
                    else:
                        row.encrypted, row.revision = security.seal(saved), row.revision + 1
                    version = user.auth_version
        except (ValueError, HTTPException):
            return finished("/?signin=failed")
        response = finished("/")
        # Signing out raises the version, which ends every product session of this person.
        with _timing("session_cookie"):
            product.security.new_session(
                response, principal.role, identity={**identity, "epoch": version}, method="litellm", oidc_bound=True,
            )
        return response

    return router

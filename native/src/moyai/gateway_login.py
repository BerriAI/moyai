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
import html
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
from fastapi.responses import HTMLResponse, RedirectResponse
from jwt.algorithms import ECAlgorithm
from sqlalchemy import text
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
LINK_ENDED = "This link has expired or was already used. Message Moyai again for a new one."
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
            # While the gateway is the only sign-in, a Slack sender who has not signed in has no key to fall back to.
            if connection_id is not None or (actor_id.startswith("slack:") and database._identity().settings.gateway_only()):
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
                # A gateway that is down says nothing about the sign-in; only a refusal does.
                if refused.response.status_code >= 500:
                    raise
                if not _ended(refused.response):
                    raise PermissionError(SIGN_IN_AGAIN) from None
                # The gateway no longer takes this sign-in. That is remembered by dropping its access token, which a
                # renewal brings back: the gateway may take the sign-in again, so the next request asks it again.
                renewed = {**saved, "access_token": ""}
            except (ValueError, KeyError, TypeError):
                raise PermissionError(SIGN_IN_AGAIN) from None
            if (renewed["user_id"], renewed.get("team_id")) != (saved["user_id"], saved.get("team_id")) or (
                saved.get("connection_id") and not renewed["bound"]
            ):
                raise PermissionError(SIGN_IN_AGAIN)
            saved = renewed
            row.encrypted, row.revision = database.security.seal(saved), row.revision + 1
    if not (token := saved["access_token"]):
        raise PermissionError(SIGN_IN_AGAIN)
    if not saved["bound"]:
        request.headers["Authorization"] = "Bearer " + token
        return True
    route = request.url.path[len(urlsplit(origin(database)).path):]
    request.headers["Authorization"] = "DPoP " + token
    request.headers["DPoP"] = proof(saved["key"], request.method, saved["issuer"] + route, token)
    return True


def _ended(refusal: httpx.Response) -> bool:
    """Whether a token endpoint's refusal says the sign-in itself is no longer good (RFC 6749, section 5.2)."""
    try:
        return refusal.json()["error"] == "invalid_grant"
    except (ValueError, KeyError, TypeError):
        return False


async def sign_in_stands(database: Database, db: AsyncSession, actor_id: str) -> bool:
    """Whether Moyai holds a gateway sign-in for this person that the gateway has not refused as no longer good.

    This reads what is stored and asks the gateway nothing, so that a transaction can decide by it. An account an
    earlier gateway made is set aside (one_gateway_in), and its sign-in with it.
    """
    row = await db.get(GatewayCredential, actor_id)
    return bool(row and json.loads(database.security.unseal(row.encrypted)).get("access_token") and await db.scalar(text(
        f"SELECT 1 FROM {database._identity()._table('users')} WHERE id=:id AND kind='litellm'",
    ), {"id": actor_id}))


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
        actor_id = await database._identity().gateway_account(db, actor_id) or actor_id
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


async def sign_out(runtime: Runtime, user_id: str) -> None:
    """End every session of someone who signed in through the gateway, their gateway grant and their chat links.

    The emptied row stays so their unfinished work cannot continue on the deployment key. Revocation
    is best effort; the credential expires in minutes either way.
    """
    database = runtime.database
    await source_io(runtime.product.store_proxy.unlink_senders_from_gateway, user_id)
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


async def signed_in(database: Database, actor_id: str) -> bool:
    """Whether a model call for this person would leave under their own gateway sign-in right now."""
    try:
        return await authorize_request(httpx.Request("GET", origin(database)), database, actor_id)
    except PermissionError:
        return False


def chat_link(database: Database, sender_id: str, audit: int) -> str:
    """Where a bot sends a chat sender to sign in. Signing in from it makes that sender the gateway account.

    ``audit`` is the sender's latest identity audit row. The link has to be opened within ten minutes, and works
    until that sender is next tied to an account or untied from one: once.

    The page tells the person which chat account it is by the platform and the account's ID there. It shows nothing
    the sender chooses, such as their name: a link someone else sent must not read as the reader's own account.
    """
    return database.settings.public_url.rstrip("/") + "/auth/litellm/chat?" + urlencode({"link": database.security.seal({
        "chat_link": {
            "id": sender_id, "audit": audit,
            "name": f"{sender_id.partition(':')[0].title()} account {sender_id.rpartition(':')[2]}",
        },
    })})


_PAGE_STYLE = """
:root {
  color-scheme: dark;
  --backdrop: #0b0b0b;
  --card: #181818;
  --subtle: #151515;
  --fg: #ededed;
  --muted: #aeb0b5;
  --border: #2b2b2f;
  --primary: #b69af7;
  --primary-hover: #c5aff9;
  --primary-fg: #17131f;
  --secondary: #222225;
  --secondary-hover: #2c2c30;
  --success: #86efac;
  --success-bg: #103323;
  --success-border: #35594e;
  --warning: #e6c75e;
  --warning-bg: #3b2d13;
  --warning-border: #655532;
  --danger: #e0807a;
  --danger-bg: #421e2b;
  --danger-border: #704653;
  --shadow: 0 16px 48px rgba(0, 0, 0, 0.45);
  --bg-glow: radial-gradient(ellipse at 4% 0%, #1b1c1f 0%, transparent 52%),
             radial-gradient(ellipse at 100% 100%, #151619 0%, transparent 58%);
}
@media (prefers-color-scheme: light) {
  :root {
    color-scheme: light;
    --backdrop: #ededf0;
    --card: #ffffff;
    --subtle: #f8f8f8;
    --fg: #000000;
    --muted: #4b4b50;
    --border: #e2e2e5;
    --primary: #7145b8;
    --primary-hover: #6239a3;
    --primary-fg: #ffffff;
    --secondary: #f0f0f2;
    --secondary-hover: #e5e5e9;
    --success: #23733c;
    --success-bg: #edf7ef;
    --success-border: #a0c7aa;
    --warning: #8b650b;
    --warning-bg: #fff7df;
    --warning-border: #d0bb7d;
    --danger: #b43939;
    --danger-bg: #fff0f0;
    --danger-border: #d4a6a6;
    --shadow: 0 16px 48px rgba(36, 36, 38, 0.12);
    --bg-glow: radial-gradient(ellipse at 3% 0%, #d9dde6 0%, transparent 56%),
               radial-gradient(ellipse at 100% 100%, #dfe2ea 0%, transparent 58%);
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  min-height: 100dvh;
  display: grid;
  place-items: center;
  padding: 24px;
  background: var(--backdrop);
  background-image: var(--bg-glow);
  color: var(--fg);
  font-family: "General Sans", ui-sans-serif, system-ui, -apple-system, sans-serif;
  font-size: 14px;
  line-height: 1.55;
  -webkit-font-smoothing: antialiased;
}
.card {
  width: min(440px, 100%);
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 28px;
  box-shadow: var(--shadow);
  display: flex;
  flex-direction: column;
  gap: 18px;
}
.brand {
  display: flex;
  align-items: center;
  gap: 10px;
}
.brand-mark {
  width: 24px;
  height: 24px;
  border-radius: 6px;
  background: var(--primary);
  color: var(--primary-fg);
  display: grid;
  place-items: center;
  font-size: 13px;
  font-weight: 700;
  flex: none;
}
.brand-name {
  font-size: 15px;
  font-weight: 600;
  letter-spacing: -0.02em;
}
.brand-name small {
  font-size: 11px;
  font-weight: 400;
  color: var(--muted);
  margin-left: 6px;
}
.badge {
  display: inline-flex;
  align-items: center;
  align-self: flex-start;
  gap: 6px;
  padding: 3px 10px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 500;
  border: 1px solid var(--border);
  background: var(--subtle);
  color: var(--muted);
}
.badge.success { color: var(--success); background: var(--success-bg); border-color: var(--success-border); }
.badge.warning { color: var(--warning); background: var(--warning-bg); border-color: var(--warning-border); }
.badge.danger { color: var(--danger); background: var(--danger-bg); border-color: var(--danger-border); }
h1 {
  margin: 0;
  font-size: 20px;
  font-weight: 600;
  line-height: 1.3;
  letter-spacing: -0.02em;
}
.account {
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--subtle);
  border: 1px solid var(--border);
  font-size: 13px;
  font-weight: 500;
  color: var(--fg);
  overflow-wrap: anywhere;
}
p {
  margin: 0;
  color: var(--muted);
  font-size: 13.5px;
  line-height: 1.6;
}
form { margin: 4px 0 0; }
button, .btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  min-height: 40px;
  padding: 0 16px;
  border-radius: 8px;
  border: 0;
  background: var(--primary);
  color: var(--primary-fg);
  font: 500 14px/1 inherit;
  text-decoration: none;
  cursor: pointer;
  transition: background 0.12s ease;
}
button:hover, .btn:hover { background: var(--primary-hover); }
.btn.secondary {
  background: var(--secondary);
  color: var(--fg);
  border: 1px solid var(--border);
}
.btn.secondary:hover { background: var(--secondary-hover); }
button:focus-visible, .btn:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: 2px;
}
.meta {
  padding-top: 14px;
  border-top: 1px solid var(--border);
  font-size: 12px;
  color: var(--muted);
  overflow-wrap: anywhere;
}
""".strip()


def _page(
    text: str,
    action: str = "",
    *,
    heading: str = "Sign in with LiteLLM Gateway",
    button: str = "Continue with LiteLLM Gateway",
    badge: tuple[str, str] | None = None,
    account: str = "",
    href: tuple[str, str] | None = None,
    host: str = "",
    status_code: int = 200,
) -> HTMLResponse:
    parts = [
        (
            '<div class="brand">'
            '<span class="brand-mark" aria-hidden="true">M</span>'
            '<span class="brand-name">Moyai<small>by LiteLLM</small></span>'
            "</div>"
        )
    ]
    if badge is not None:
        tone, label = badge
        parts.append(f'<span class="badge {html.escape(tone, quote=True)}">{html.escape(label)}</span>')
    parts.append(f"<h1>{html.escape(heading)}</h1>")
    if account:
        parts.append(f'<div class="account">{html.escape(account)}</div>')
    parts.append(f"<p>{html.escape(text)}</p>")
    if action:
        parts.append(
            f'<form method="post" action="{html.escape(action, quote=True)}">'
            f'<button type="submit">{html.escape(button)}</button></form>'
        )
    if href is not None:
        link_url, link_label = href
        parts.append(
            f'<a class="btn secondary" href="{html.escape(link_url, quote=True)}">{html.escape(link_label)}</a>'
        )
    if host:
        parts.append(f'<div class="meta">{html.escape(host)}</div>')
    return HTMLResponse(
        '<!doctype html><html lang="en"><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width, initial-scale=1">'
        '<link rel="stylesheet" href="https://api.fontshare.com/v2/css?f[]=general-sans@1&amp;display=swap">'
        f"<title>{html.escape(heading)} · Moyai</title>"
        f"<style>{_PAGE_STYLE}</style></head>"
        f'<body><main class="card">{"".join(parts)}</main></body></html>',
        status_code=status_code,
    )


def routes(runtime: Runtime, *, enabled: bool) -> APIRouter:
    router = APIRouter()
    settings, database, security, product = runtime.settings, runtime.database, runtime.security, runtime.product
    callback_uri = callback_url(settings.public_url)
    database.gateway_login_client.one_gateway = lambda issuer: source_io(product.store_proxy.one_gateway, issuer)
    # Host-only, so that no other site under the same domain can hand a browser a sign-in it did not start.
    flow_cookie = ("__Host-" if settings.secure_cookies else "") + cookie_name(COOKIE, settings.public_url)

    def finished(target: str | Response) -> Response:
        response = RedirectResponse(app_path(settings.public_url, target), status_code=303) if isinstance(target, str) else target
        response.delete_cookie(flow_cookie, secure=settings.secure_cookies, httponly=True)
        return response

    def chat_sender(link: str) -> dict[str, Any] | None:
        try:
            return json.loads(security.cipher.decrypt(link.encode(), ttl=FLOW_SECONDS)).get("chat_link")
        except (InvalidToken, ValueError, AttributeError):
            return None

    async def begin(request: Request, response: Response, **flow: Any) -> str:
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
            flow_cookie, security.seal({"state": state, "verifier": verifier, "client_id": registration.client_id, "issuer": registration.issuer, **flow}),
            max_age=FLOW_SECONDS, httponly=True, secure=settings.secure_cookies, samesite="lax",
        )
        return registration.authorize + "?" + urlencode({
            "response_type": "code", "client_id": registration.client_id, "redirect_uri": callback_uri, "state": state,
            "code_challenge": _digest(verifier), "code_challenge_method": "S256", "resource": registration.issuer,
        })

    @router.post("/api/auth/litellm/start", operation_id="startGatewaySignIn")
    async def start(request: Request, response: Response) -> SignInRedirect:
        return SignInRedirect(url=await begin(request, response))

    def page_host() -> str:
        return urlsplit(settings.public_url).netloc if settings.public_url else ""

    def link_ended_page() -> HTMLResponse:
        return _page(
            LINK_ENDED,
            heading="Sign-in link expired",
            badge=("warning", "Link expired"),
            host=page_host(),
        )

    @router.get("/auth/litellm/chat", include_in_schema=False)
    async def chat(link: str = "") -> HTMLResponse:
        sender = chat_sender(link)
        if sender is None:
            return link_ended_page()
        # Whoever signs in reads whose chat account they are taking on: a link someone else sent is that person's.
        return _page(
            f"Sign in with LiteLLM Gateway to make the {sender['name']} you in Moyai. Whoever uses that account can "
            "then message Moyai as you: it is charged to you and can use your memory and your connected accounts. "
            "Continue only if you asked Moyai for this link yourself. If someone sent it to you, close this page.",
            app_path(settings.public_url, "/auth/litellm/chat") + "?" + urlencode({"link": link}),
            account=sender["name"],
            host=page_host(),
        )

    @router.post("/auth/litellm/chat", include_in_schema=False)
    async def chat_start(request: Request, link: str = "") -> Response:
        sender = chat_sender(link)
        if sender is None:
            return link_ended_page()
        response = Response(status_code=303)
        try:
            response.headers["Location"] = await begin(request, response, chat=sender)
        except HTTPException as exc:
            retry_action = (
                app_path(settings.public_url, "/auth/litellm/chat") + "?" + urlencode({"link": link})
                if exc.status_code == 503
                else ""
            )
            return _page(
                str(exc.detail),
                retry_action,
                heading="Sign-in temporarily unavailable" if exc.status_code == 503 else "Unable to sign in",
                button="Try again",
                badge=("danger", "Temporarily unavailable" if exc.status_code == 503 else "Sign-in error"),
                account=sender["name"],
                host=page_host(),
                status_code=exc.status_code,
            )
        return response

    @router.get("/auth/litellm/callback", include_in_schema=False)
    async def callback(request: Request, state: str = "", code: str = "", error: str = "") -> Response:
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
        if chat := flow.get("chat"):
            waiting = await source_io(product.store_proxy.link_sender_to_gateway, chat["id"], chat["audit"], account, chat["name"])
            if waiting is not None:
                waiting += await database.bot_teams.release(chat["id"]) + await runtime.bot_slack.profiles.release(chat["id"])
            response = finished(
                link_ended_page()
                if waiting is None
                else _page(
                    f"The {chat['name']} is now you in Moyai. "
                    + ("Moyai is answering the message you sent." if waiting else "Send Moyai your message again.")
                    + " To undo this, sign out of Moyai.",
                    heading="Account linked",
                    badge=("success", "Connected"),
                    account=chat["name"],
                    href=(app_path(settings.public_url, "/"), "Open Moyai"),
                    host=page_host(),
                )
            )
        # Signing out raises the version, which ends every product session of this person.
        with _timing("session_cookie"):
            product.security.new_session(
                response, principal.role, identity={**identity, "epoch": version}, method="litellm", oidc_bound=True,
            )
        return response

    return router

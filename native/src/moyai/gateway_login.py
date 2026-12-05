"""Sign in through LiteLLM Gateway, then run that person's model calls as them.

The gateway's native-client sign-in (``/.well-known/litellm-cli-auth``) mints a credential for one
user and the team they picked. For a hosted Moyai the gateway binds it to a key held here (RFC 9449
DPoP), expires it in minutes and renews it with a rotating refresh token. The credential, the refresh
token and the key are stored sealed, and every model request carries a fresh proof, so a credential
that leaks on its own is useless.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import secrets
import time
from typing import TYPE_CHECKING, Any
from urllib.parse import urlencode, urlsplit

import httpx
import jwt
from app.db import database as source_io
from app.oidc_sso import SignInRedirect
from app.public_url import app_path, base_path, cookie_name
from cryptography.fernet import InvalidToken
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import RedirectResponse
from jwt.algorithms import ECAlgorithm
from sqlalchemy import select

from .gateway_login_models import GatewayCredential
from .models import User

if TYPE_CHECKING:
    from .database import Database
    from .runtime import Runtime

COOKIE = "moyai_gateway_login"
FLOW_SECONDS = 600
RENEW_BEFORE_SECONDS = 60
SIGN_IN_AGAIN = "Sign in to LiteLLM Gateway again to keep using models."
Unreachable = httpx.HTTPError  # The gateway did not answer a renewal; the grant is kept and the call retried.


def origin(database: Database) -> str:
    return database.settings.gateway_url.rstrip("/").removesuffix("/v1")


def _client(database: Database) -> httpx.AsyncClient:
    return httpx.AsyncClient(timeout=20, transport=getattr(database, "gateway_login_transport", None))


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


async def _issuer(client: httpx.AsyncClient, gateway: str) -> tuple[str, str]:
    """The gateway's public URL, which names the grant and every proof, and where the browser signs in."""
    response = await client.get(gateway + "/.well-known/litellm-cli-auth")
    response.raise_for_status()
    contract = response.json()
    issuer, authorize = contract["issuer"].rstrip("/"), contract["authorization_endpoint"]
    if contract["resource"].rstrip("/") != issuer or not authorize.startswith(issuer + "/"):
        raise ValueError("The gateway sign-in document is inconsistent.")
    if "ES256" not in contract.get("dpop_signing_alg_values_supported", ()):
        raise ValueError("This gateway cannot bind a credential to a key.")
    return issuer, authorize


async def _grant(database: Database, saved: dict[str, Any], grant: dict[str, str]) -> dict[str, Any]:
    """Redeem a code or a refresh token. The gateway decides whether the credential is key-bound."""
    async with _client(database) as client:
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
    return {
        **saved, "access_token": issued["access_token"], "refresh_token": issued["refresh_token"],
        "bound": issued.get("token_type") == "DPoP", "expires_at": int(time.time()) + int(issued["expires_in"]),
        "user_id": issued["user_id"], "team_id": issued.get("team_id"), "user_role": issued.get("user_role"),
    }


async def authorize_request(request: Any, database: Database, actor_id: str) -> None:
    """Send this model request as the person who signed in through the gateway, when they did.

    Anyone else keeps the deployment key. Someone who signed in through the gateway never falls back
    to it: once they sign out, or the gateway refuses to renew their credential, their model requests
    fail. A gateway that is unreachable or answers 5xx fails this attempt only, for the caller to retry.
    """
    async with database.sessions.begin() as db:
        row = await db.get(GatewayCredential, actor_id, with_for_update=True)
        if row is None:
            return
        saved = json.loads(database.security.unseal(row.encrypted))
        if not saved:
            raise PermissionError(SIGN_IN_AGAIN)
        if saved["expires_at"] < time.time() + RENEW_BEFORE_SECONDS:
            try:
                saved = await _grant(database, saved, {
                    "grant_type": "refresh_token", "refresh_token": saved["refresh_token"],
                })
            except httpx.HTTPStatusError as refused:
                # A gateway that is down keeps the grant; only a refusal means signing in again.
                if refused.response.status_code >= 500:
                    raise
                raise PermissionError(SIGN_IN_AGAIN) from None
            except (ValueError, KeyError, TypeError):
                raise PermissionError(SIGN_IN_AGAIN) from None
            row.encrypted, row.revision = database.security.seal(saved), row.revision + 1
    token = saved["access_token"]
    if not saved["bound"]:
        request.headers["Authorization"] = "Bearer " + token
        return
    route = request.url.path[len(urlsplit(origin(database)).path):]
    request.headers["Authorization"] = "DPoP " + token
    request.headers["DPoP"] = proof(saved["key"], request.method, saved["issuer"] + route, token)


async def sign_out(database: Database, user_id: str) -> None:
    """End every session of someone who signed in through the gateway, and their gateway grant.

    The emptied row stays so their unfinished work cannot continue on the deployment key. Revocation
    is best effort; the credential expires in minutes either way.
    """
    async with database.sessions.begin() as db:
        row = await db.get(GatewayCredential, user_id, with_for_update=True)
        saved = json.loads(database.security.unseal(row.encrypted)) if row is not None else {}
        user = await db.get(User, user_id)
        if row is None or user is None or not saved:
            return
        row.encrypted, row.revision = database.security.seal({}), row.revision + 1
        user.auth_version += 1
    try:
        async with _client(database) as client:
            await client.post(origin(database) + "/revoke", data={
                "token": saved["refresh_token"], "client_id": saved["client_id"],
            })
    except httpx.HTTPError:
        pass


def routes(runtime: Runtime, session_cookie: str, *, enabled: bool) -> APIRouter:
    router = APIRouter()
    settings, database, security, product = runtime.settings, runtime.database, runtime.security, runtime.product
    callback_url = settings.public_url.rstrip("/") + "/auth/litellm/callback"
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
            async with _client(database) as client:
                issuer, authorize = await _issuer(client, origin(database))
                registered = await client.post(origin(database) + "/register", json={"redirect_uris": [callback_url]})
                registered.raise_for_status()
                client_id = registered.json()["client_id"]
        except (httpx.HTTPError, ValueError, KeyError, TypeError):
            raise HTTPException(503, "LiteLLM Gateway sign-in is temporarily unavailable.") from None
        state, verifier = secrets.token_urlsafe(32), secrets.token_urlsafe(48)
        response.set_cookie(
            flow_cookie, security.seal({"state": state, "verifier": verifier, "client_id": client_id, "issuer": issuer}),
            max_age=FLOW_SECONDS, httponly=True, secure=settings.secure_cookies, samesite="lax", path=flow_path,
        )
        return SignInRedirect(url=authorize + "?" + urlencode({
            "response_type": "code", "client_id": client_id, "redirect_uri": callback_url, "state": state,
            "code_challenge": _digest(verifier), "code_challenge_method": "S256", "resource": issuer,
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
            saved = await _grant(database, {"client_id": flow["client_id"], "issuer": flow["issuer"], "key": key}, {
                "grant_type": "authorization_code", "code": code, "redirect_uri": callback_url,
                "code_verifier": flow["verifier"],
            })
        except (httpx.HTTPError, ValueError, KeyError, TypeError):
            return finished("/?signin=failed")
        username = ("litellm:" + saved["user_id"])[:200]
        identity = {"issuer": saved["issuer"], "sub": saved["user_id"], "name": saved["user_id"][:160]}
        # A gateway that states the person's role decides it at every sign-in; an older one leaves it to Moyai.
        role = saved["user_role"] and ("admin" if saved["user_role"] == "proxy_admin" else "member")
        principal = None
        try:
            if product is not None:
                if len(saved["user_id"]) > 255:
                    raise ValueError("A product account ID is never shortened.")
                # The product owns its accounts: enroll the person there, then mirror them for this core.
                account = await source_io(product.store_proxy.oidc_identity, "litellm", identity)
                if role:
                    await source_io(product.roles.follow, account, role, "LiteLLM Gateway")
                principal = await product.identity.current(account)
            async with database.sessions.begin() as db:
                if product is not None and principal is not None:
                    user = await product.identity.project_native_user(db, principal)
                else:
                    user = await db.scalar(select(User).where(User.username == username))
                    if user is None:
                        user = User(username=username, display_name=saved["user_id"][:200], password="", role="member")
                        db.add(user)
                        await db.flush()
                    elif not user.enabled:
                        return finished("/?signin=failed")
                    user.role = role or user.role
                row = await db.get(GatewayCredential, user.id)
                if row is None:
                    db.add(GatewayCredential(user_id=user.id, encrypted=security.seal(saved)))
                else:
                    row.encrypted, row.revision = security.seal(saved), row.revision + 1
                user_id, version = user.id, user.auth_version
        except (ValueError, HTTPException):
            return finished("/?signin=failed")
        response = finished("/")
        if product is not None and principal is not None:
            # Signing out raises the version, which ends every product session of this person.
            product.security.new_session(
                response, principal.role, identity={**identity, "epoch": version}, method="litellm", oidc_bound=True,
            )
            return response
        token, _csrf = security.issue_session(user_id, version)
        response.set_cookie(
            session_cookie, token, httponly=True, samesite="strict", secure=settings.secure_cookies,
            max_age=7 * 86400, path=base_path(settings.public_url) or "/",
        )
        return response

    return router

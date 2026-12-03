"""Typed browser login and authenticated broker routes for connected mode."""

from __future__ import annotations

import json
import time
from urllib.parse import urlencode

from app.public_url import app_path, base_path, cookie_name
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import RedirectResponse
from pydantic import Field, SecretStr, ValidationError

from .contracts import LOGIN_TRANSACTION_SECONDS, SCOPES, Contract, Pairing, RegistrationBundle
from .keys import digest
from .protocol import GatewayDenied, GatewayUnavailable
from .repository import GrantRevoked
from .resources import ResourceCatalog
from .service import MAX_INTERNAL_BODY, ConnectedService, LoginActivated, Operation, RedeemRequest


class StartLogin(Contract):
    return_path: str = Field(default="/", min_length=1, max_length=2048)
    switch_team: bool = False


class LoginRedirect(Contract):
    authorize_url: str


def routes(service: ConnectedService) -> APIRouter:
    async def enabled() -> None:
        if not service.settings.connected_gateway:
            raise HTTPException(404, "Gateway connected mode is disabled.")

    router = APIRouter(dependencies=[Depends(enabled)])
    runtime, settings = service.runtime, service.settings
    identity = runtime.product_identity
    assert identity is not None
    security = identity.legacy_security
    browser_cookie = cookie_name("moyai_gateway_login", settings.public_url)
    cookie_path = app_path(settings.public_url, "/auth/litellm/callback")

    @router.post("/auth/litellm/start", operation_id="startGatewayLogin")
    async def start(body: StartLogin, request: Request, response: Response) -> LoginRedirect:
        security.check_origin(request)
        await runtime.database.limit_login(security.client_key(request), "gateway-login")
        pairing = await service.pairing()
        if pairing is None:
            raise HTTPException(409, "An administrator must pair this installation first.")
        expected_user = previous_session = None
        if body.switch_team:
            principal = await identity.authenticate(request, mutation=True)
            if principal.connected is None:
                raise HTTPException(401, "Sign in through the Gateway before switching teams.")
            expected_user, previous_session = principal.id, str(principal.connected.session_id)
        async with runtime.database.sessions.begin() as db:
            state, browser, verifier = await service.authority.begin(
                db, return_path=body.return_path, expected_user_id=expected_user,
                previous_session_id=previous_session,
            )
        response.set_cookie(
            browser_cookie, browser, secure=True, httponly=True, samesite="lax",
            max_age=LOGIN_TRANSACTION_SECONDS, path=cookie_path,
        )
        # Public pinned metadata/key thumbprint only; no process-private key here.
        from .models import GatewayPairing
        async with runtime.database.sessions() as db:
            record = await db.get(GatewayPairing, str(pairing.installation_id))
            if record is None:
                raise HTTPException(409, "Pair this installation again.")
            dpop_jkt = record.dpop_jkt
        return LoginRedirect(authorize_url=pairing.connected_apps.authorization_endpoint + "?" + urlencode({
            "response_type": "code", "client_id": pairing.client_id,
            "redirect_uri": service.callback, "resource": pairing.connected_apps.resource,
            "scope": " ".join(SCOPES), "state": state, "code_challenge_method": "S256",
            "code_challenge": digest(verifier.encode("ascii")), "dpop_jkt": dpop_jkt,
        }))

    @router.get("/auth/litellm/callback", include_in_schema=False)
    async def callback(request: Request) -> Response:
        # Duplicate security parameters must not be collapsed by a query parser.
        if any(len(request.query_params.getlist(name)) != 1 for name in ("code", "state", "iss")):
            raise HTTPException(400, "The Gateway login response is invalid.")
        await runtime.database.limit_login(security.client_key(request), "gateway-callback")
        try:
            body = RedeemRequest(
                state=request.query_params["state"],
                browser=SecretStr(request.cookies.get(browser_cookie, "")),
                code=SecretStr(request.query_params["code"]), issuer=request.query_params["iss"],
            )
            activated = LoginActivated.model_validate(await service.call("redeem", {
                "state": body.state, "browser": body.browser.get_secret_value(),
                "code": body.code.get_secret_value(), "issuer": body.issuer,
            }))
        except (ValueError, GatewayUnavailable, GatewayDenied, GrantRevoked):
            raise HTTPException(401, "Gateway sign-in could not complete. Start sign-in again.") from None
        # Clamp the browser lifetime to the immutable server-side deadline.
        remaining = min(43200, activated.expires_at - int(time.time()))
        if remaining <= 0:
            raise HTTPException(401, "This Gateway login has expired.")
        response = RedirectResponse(app_path(settings.public_url, activated.return_path), status_code=303)
        response.set_cookie(
            security.session_cookie,
            security.signer.dumps({
                "method": "gateway", "sid": str(activated.binding.session_id),
                "user_id": activated.user_id, "role": "member",
            }),
            secure=True, httponly=True, samesite="lax", max_age=remaining,
            path=base_path(settings.public_url) or "/",
        )
        response.delete_cookie(browser_cookie, path=cookie_path, secure=True, httponly=True, samesite="lax")
        response.headers["Cache-Control"] = "no-store"
        response.headers["Referrer-Policy"] = "no-referrer"
        return response

    @router.get("/api/gateway/registration", operation_id="getGatewayRegistration")
    async def registration(request: Request) -> RegistrationBundle:
        principal = await identity.authenticate(request, admin=True)
        result = await service.call("registration", {}, grant=principal.grant)
        await identity.require_current(principal)
        return RegistrationBundle.model_validate(result)

    @router.post("/api/gateway/pair", operation_id="pairGateway")
    async def pair(request: Request) -> Pairing:
        principal = await identity.authenticate(request, mutation=True, admin=True)
        result = await service.call("pair", {}, grant=principal.grant)
        await identity.require_current(principal)
        return Pairing.model_validate(result)

    @router.get("/api/gateway/resources", operation_id="getGatewayResources")
    async def resources(request: Request) -> ResourceCatalog:
        principal = await identity.authenticate(request)
        result = await service.call("catalog", {}, grant=principal.grant)
        await identity.require_current(principal)
        return ResourceCatalog.model_validate(result)

    @router.post("/broker/connected/{operation}", include_in_schema=False)
    async def broker(operation: Operation, request: Request) -> Response:
        authorization = request.headers.getlist("authorization")
        if len(authorization) != 1 or not authorization[0].startswith("Bearer "):
            raise HTTPException(403, "Gateway broker authority is required.")
        content = bytearray()
        async for chunk in request.stream():
            content.extend(chunk)
            if len(content) > MAX_INTERNAL_BODY:
                raise HTTPException(413, "The Gateway broker request exceeds its limit.")
        grant = service.verify(operation, bytes(content), authorization[0][7:])
        try:
            payload = json.loads(content)
            if not isinstance(payload, dict):
                raise TypeError
            result = await service.perform(operation, payload, grant)
            return Response(json.dumps(result), media_type="application/json",
                            headers={"Cache-Control": "no-store"})
        except (ValueError, TypeError, ValidationError):
            raise HTTPException(422, "The Gateway broker request is invalid.") from None
        except GrantRevoked:
            raise HTTPException(401, "This Gateway login ended. Sign in again.") from None
        except GatewayDenied as error:
            raise HTTPException(
                error.status if error.status in {401, 403, 429} else 502,
                "Gateway authority denied this operation.",
            ) from None
        except GatewayUnavailable:
            raise HTTPException(503, "Gateway authority is unavailable.") from None

    return router

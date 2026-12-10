"""Authenticated native model broker; Pydantic retains execution and streaming.

Existing deployment routing sends /broker/* to the broker role. Workers use
the broker URL, which defaults to the browser URL for existing installations. The signed envelope is
bound to one materialized SDK request, original scope, and Temporal activity.
It is not a user login, run token, or permission to replay a paid request.

A coding CLI in a session computer calls the same route itself, with its turn's
sealed key as its API key.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
from dataclasses import replace
from typing import TYPE_CHECKING, Any
from uuid import uuid4

import anyio
import httpx2
from anyio.streams.memory import MemoryObjectReceiveStream
from cryptography.fernet import InvalidToken
from fastapi import APIRouter, HTTPException, Request
from itsdangerous import BadSignature, URLSafeTimedSerializer
from opentelemetry.trace import get_current_span
from pydantic import TypeAdapter, ValidationError
from starlette.responses import JSONResponse, Response, StreamingResponse
from starlette.types import Receive, Scope, Send

from .contracts import RunScope
from .inference_usage import INFERENCE_ACTIVITY, InferenceActivity
from .models import Turn, now
from .product_inference import InferenceAdmissionError, drain
from .product_inference_results import RESPONSE_HEADERS, response_limit
from .tracing import SESSION, trace_headers

if TYPE_CHECKING:
    from .inference_usage import UsageCapture
    from .product_inference import ProductInferenceService

MAX_ENVELOPE_BYTES = 64 * 1024
ROUTES = {"responses", "responses/compact", "chat/completions", "messages"}
SCOPE = TypeAdapter(RunScope)
log = logging.getLogger(__name__)


class BrokerResponse(StreamingResponse):
    """Close the consumer queue on every ASGI exit, including failed sends."""

    def __init__(self, receive: MemoryObjectReceiveStream[bytes], owner: asyncio.Task[None], **kwargs: Any):
        self.receive = receive

        async def stream():
            async for chunk in receive:
                yield chunk
            await asyncio.shield(owner)

        super().__init__(stream(), **kwargs)

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            # Starlette's background task does not run when ASGI 2.4 send()
            # raises. A synchronous close also survives a cancelled task scope.
            self.receive.close()


def _signer(service: ProductInferenceService) -> URLSafeTimedSerializer:
    return URLSafeTimedSerializer(service.settings.session_secret, salt="moyai-native-inference-v1")


def broker_request(
    service: ProductInferenceService, request: httpx2.Request, capture: UsageCapture,
) -> httpx2.Request:
    activity = capture.activity
    if activity.logical_identity is None or activity.scope.product_grant is None:
        raise InferenceAdmissionError("Native broker requests require original product activity authority.")
    content = request.content
    prefix = httpx2.URL(service.settings.litellm_api_base).path.rstrip("/") + "/"
    route = request.url.path.removeprefix(prefix)
    if route not in ROUTES:
        raise InferenceAdmissionError("The native model route is not supported.")
    # Connector credentials must not travel in the signed model request.
    scope = replace(activity.scope, grants=[replace(grant, credential="") for grant in activity.scope.grants])
    envelope = _signer(service).dumps({
        "v": 1, "scope": SCOPE.dump_python(scope), "activity": activity.identity,
        "logical": activity.logical_identity, "ordinal": activity.requests,
        "foreground": activity.foreground,
        "body": hashlib.sha256(content).hexdigest(), "route": route,
    })
    if len(envelope) > MAX_ENVELOPE_BYTES:
        raise InferenceAdmissionError("The native inference authority envelope exceeds its bound.")
    headers = {
        "Authorization": "Bearer " + envelope, "Content-Type": "application/json",
        "Accept": request.headers.get("accept", "application/json"),
        "Accept-Encoding": "identity",
        **trace_headers(request.headers),
    }
    if service.settings.cloudflare_access_client_id:
        headers.update({
            "CF-Access-Client-Id": service.settings.cloudflare_access_client_id,
            "CF-Access-Client-Secret": service.settings.cloudflare_access_client_secret,
        })
    return httpx2.Request(
        "POST", service.settings.broker_base_url + "/broker/native/v1/" + route,
        content=content,
        headers=headers,
        extensions=request.extensions,
    )


def turn_key(service: ProductInferenceService, scope: RunScope, activity: str, logical: str) -> str:
    """What a coding CLI in the session computer sends as its API key: its turn's authority, sealed.

    The computer can neither read nor change it. Every request made with it passes the same live checks as the
    built-in agent's, so it stops working when the turn does.
    """
    scope = replace(scope, grants=[replace(grant, credential="") for grant in scope.grants])
    return service.database.security.turn_keys.encrypt(json.dumps(
        {"turn": SCOPE.dump_python(scope), "activity": activity, "logical": logical},
    ).encode()).decode()


def _turn(service: ProductInferenceService, authorization: str) -> tuple[RunScope, str, str, int, bool] | None:
    """What a coding CLI's key says, or None for anything that is not one a worker sealed for a running computer."""
    try:
        value = json.loads(service.database.security.turn_keys.decrypt(
            authorization.removeprefix("Bearer ").encode(), ttl=service.database.settings.computer_lifetime,
        ))
        # A CLI repeats nothing: each request is a new one, so the turn's limit is the only count.
        request = uuid4().hex
        return (
            SCOPE.validate_python(value["turn"]), f"{value['activity']}/{request}", f"{value['logical']}/{request}",
            1, True,
        )
    except (InvalidToken, ValidationError, ValueError, TypeError, KeyError):
        return None


def _refused(reason: object) -> Response:
    """What a coding CLI is told. It gives up on a 403 and reports its message; a 409 it tries again for minutes."""
    # Only a refusal written here. Any other error may quote a query, a credential or a path.
    known = isinstance(reason, InferenceAdmissionError | PermissionError) and not getattr(reason, "errno", None)
    return JSONResponse(
        {"type": "error", "error": {
            "type": "permission_error", "message": str(reason) if known else "This turn can make no model request.",
        }},
        status_code=403, headers={"x-moyai-inference-denied": "1"},
    )


def _verify(
    service: ProductInferenceService, authorization: str, route: str, content: bytes | None,
) -> tuple[RunScope, str, str, int, bool]:
    token = authorization.removeprefix("Bearer ")
    if not authorization.startswith("Bearer ") or len(token) > MAX_ENVELOPE_BYTES:
        raise InferenceAdmissionError("A valid native broker authority envelope is required.")
    try:
        value: Any = _signer(service).loads(token, max_age=300)
        if (
            not isinstance(value, dict) or value.get("v") != 1 or value.get("route") != route
            or not isinstance(value.get("body"), str) or len(value["body"]) != 64
            or (content is not None and value["body"] != hashlib.sha256(content).hexdigest())
            or type(value.get("ordinal")) is not int or not 1 <= value["ordinal"] <= 100
            or type(value.get("foreground", False)) is not bool
            or any(not isinstance(value.get(name), str) or not 1 <= len(value[name]) <= 2000
                   for name in ("activity", "logical"))
        ):
            raise ValueError
        scope = SCOPE.validate_python(value["scope"])
        if scope.product_grant is None or any(grant.credential for grant in scope.grants):
            raise ValueError
        return scope, value["activity"], value["logical"], value["ordinal"], value.get("foreground", False)
    except (BadSignature, ValidationError, ValueError, TypeError, KeyError):
        raise InferenceAdmissionError("The native broker authority envelope is invalid or expired.") from None


async def _authorize_broker_scope(service: ProductInferenceService, scope: RunScope) -> RunScope:
    """Restore only live sealed values after matching the signed resource policy."""
    if scope.bot is not None:
        async with service.database.sessions() as db:
            turn = await db.get(Turn, scope.turn_id)
            saved = await service.database.bot_execution.authorize(db, turn) if turn is not None else None
            if saved is None or [replace(grant, credential="") for grant in saved[1]] != scope.grants:
                raise PermissionError("The bot's admitted resource permissions changed.")
            # The full bot check below still compares the original authority,
            # audience, grant revision and policy. No credential is unsealed.
            scope = replace(scope, grants=saved[1])
    await service.database.authorize_scope(scope)
    return scope


def _shutdown_before_capture(service: ProductInferenceService, activity: InferenceActivity) -> bool:
    # The transport creates a capture before admission and any upstream bytes.
    # Cancellation before that boundary is known-unsent; a later cancellation
    # must retain the existing receipt's uncertainty and cleanup semantics.
    if service.started or activity.latest is not None:
        return False
    activity.admission_error = InferenceAdmissionError("Product inference admission is not running.")
    return True


async def _maintenance_response(
    service: ProductInferenceService, activity: InferenceActivity, route: str, content: bytes,
) -> Response:
    """One reclaimable owner spans admission, provider I/O, accounting and close."""
    # Shutdown removes the slot runner. Check before constructing its coroutine;
    # registration has no intervening await and perform() checks admission again.
    if not service.started or service.slots is None:
        return Response(status_code=409, headers={"x-moyai-inference-denied": "1"})

    async def perform() -> Response:
        try:
            client = service.upstream_client()
        except InferenceAdmissionError:
            return Response(status_code=409, headers={"x-moyai-inference-denied": "1"})
        token = INFERENCE_ACTIVITY.set(activity)
        upstream = None
        try:
            async with asyncio.timeout(service.database.settings.model_timeout_seconds):
                upstream = await client.send(client.build_request(
                    "POST", service.settings.litellm_api_base.rstrip("/") + "/" + route,
                    content=content, headers={
                        "Authorization": "Bearer " + service.settings.litellm_api_key,
                        "Content-Type": "application/json", "Accept-Encoding": "identity",
                    },
                ), stream=True)
                body = bytearray()
                async for chunk in upstream.aiter_raw():
                    if len(body) + len(chunk) > response_limit(activity.scope.surface):
                        raise InferenceAdmissionError("The memory-review response exceeds its bound.")
                    body.extend(chunk)
                headers = {name: upstream.headers[name] for name in RESPONSE_HEADERS if name in upstream.headers}
                return Response(bytes(body), status_code=upstream.status_code, headers=headers)
        except asyncio.CancelledError:
            if _shutdown_before_capture(service, activity):
                return Response(status_code=409, headers={"x-moyai-inference-denied": "1"})
            raise
        except Exception:  # noqa: BLE001 - provider errors may contain private inputs or credentials
            if activity.admission_error is not None:
                return Response(status_code=409, headers={"x-moyai-inference-denied": "1"})
            return Response(status_code=502)
        finally:
            async def close() -> None:
                try:
                    if upstream is not None:
                        await upstream.aclose()
                finally:
                    await client.aclose()
            try:
                await drain(asyncio.create_task(close()))
            finally:
                INFERENCE_ACTIVITY.reset(token)

    task = service.track_response(service.slots.run_maintenance(perform()))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        caller = asyncio.current_task()
        if task.cancelled() and caller is not None and not caller.cancelling():
            if _shutdown_before_capture(service, activity):
                return Response(status_code=409, headers={"x-moyai-inference-denied": "1"})
            # Foreground preemption is not permission to retry a paid request:
            # the existing ledger's logical barrier decides any later attempt.
            return Response(status_code=503, headers={"x-moyai-memory-preempted": "1"})
        # A lost caller does not discard its admitted response. Foreground
        # preemption and service shutdown still cancel the maintenance owner.
        raise


async def _foreground_response(
    service: ProductInferenceService, activity: InferenceActivity, route: str, content: bytes,
    request: Request, *, cli: bool = False,
) -> Response:
    """The broker owns admitted work through retention, even if its caller dies.

    A coding CLI asks for no answer twice, so its request ends when the CLI stops reading.
    """
    send, receive = anyio.create_memory_object_stream[bytes](16)
    headers_ready: asyncio.Future[tuple[int, dict[str, str]]] = asyncio.get_running_loop().create_future()

    async def perform() -> None:
        token = INFERENCE_ACTIVITY.set(activity)
        client = upstream = None
        try:
            async with send, asyncio.timeout(service.database.settings.model_timeout_seconds) as deadline:
                client = service.upstream_client()
                upstream = await client.send(client.build_request(
                    "POST", service.settings.litellm_api_base.rstrip("/") + "/" + route,
                    content=content, headers={
                        "Authorization": "Bearer " + service.settings.litellm_api_key,
                        "Content-Type": "application/json", "Accept-Encoding": "identity",
                        **trace_headers(request.headers),
                    },
                ), stream=True)
                headers_ready.set_result((upstream.status_code, {
                    name: upstream.headers[name] for name in RESPONSE_HEADERS if name in upstream.headers
                }))
                connected = True
                if cli:
                    # A coding CLI's answer may take longer than the limit. The client's own timeout still ends
                    # one whose model goes silent.
                    deadline.reschedule(None)
                async for chunk in upstream.aiter_raw():
                    if connected:
                        try:
                            await send.send(chunk)
                        except (anyio.BrokenResourceError, anyio.ClosedResourceError):
                            # Finish only this already-admitted request; never
                            # dispatch follow-up work on behalf of a dead guest.
                            if cli:
                                break
                            connected = False
        except BaseException as error:
            unsent_cancel = isinstance(error, asyncio.CancelledError) and _shutdown_before_capture(service, activity)
            if not headers_ready.done():
                denied = activity.admission_error is not None or isinstance(error, InferenceAdmissionError)
                headers_ready.set_result((
                    409 if denied else 502, {"x-moyai-inference-denied": "1"} if denied else {},
                ))
            elif not isinstance(error, asyncio.CancelledError):
                log.warning("Admitted model response could not finish (%s).", type(error).__name__)
                raise RuntimeError("The admitted model response was interrupted.") from None
            if isinstance(error, asyncio.CancelledError) and not unsent_cancel:
                raise
        finally:
            async def close() -> None:
                try:
                    if upstream is not None:
                        await upstream.aclose()
                finally:
                    if client is not None:
                        await client.aclose()
                    await send.aclose()
            try:
                await drain(asyncio.create_task(close()))
            finally:
                INFERENCE_ACTIVITY.reset(token)

    owner = service.track_response(asyncio.create_task(perform()))
    owner.add_done_callback(lambda _: send.close())
    try:
        # Shutdown can cancel the owner before perform() enters its try/finally.
        # Supervise both signals without cancelling admitted work if the caller
        # disconnects while waiting for headers.
        await asyncio.wait((headers_ready, owner), return_when=asyncio.FIRST_COMPLETED)
        if not headers_ready.done():
            if owner.cancelled() and _shutdown_before_capture(service, activity):
                receive.close()
                if cli:
                    return _refused(activity.admission_error)
                return Response(status_code=409, headers={"x-moyai-inference-denied": "1"})
            owner.result()
        status, headers = headers_ready.result()
    except BaseException:
        receive.close()
        raise

    if cli and "x-moyai-inference-denied" in headers:
        receive.close()
        return _refused(activity.admission_error)
    return BrokerResponse(receive, owner, status_code=status, headers=headers)


def product_inference_routes(service: ProductInferenceService) -> APIRouter:
    router = APIRouter()

    @router.post("/broker/native/v1/{route:path}")
    async def infer(request: Request, route: str) -> Response:
        received_at = getattr(request.state, "moyai_received_at", None) or now()
        if route not in ROUTES:
            raise HTTPException(404, "Unknown native inference route.")
        if service.remote:
            raise HTTPException(503, "This process does not own native broker dispatch.")
        authorization = request.headers.get("authorization", "")
        turn = _turn(service, authorization)
        try:
            if turn is None:
                _verify(service, authorization, route, None)
        except InferenceAdmissionError:
            return Response(status_code=403, headers={"x-moyai-inference-denied": "1"})
        content = bytearray()
        async for chunk in request.stream():
            content.extend(chunk)
        try:
            scope, identity, logical, ordinal, foreground = turn or _verify(
                service, authorization, route, bytes(content),
            )
            # Baggage does not cross HTTP, so the request span is named here, from the verified turn.
            get_current_span().set_attribute(SESSION, scope.session_id)
            if turn is not None:
                try:
                    # A CLI has its own names for models and its own side requests; the turn has one model.
                    content = json.dumps({**json.loads(content), "model": scope.model}).encode()
                except (ValueError, TypeError, RecursionError):
                    raise InferenceAdmissionError("The native inference request is invalid.") from None
            if scope.surface in {"memory_review", "skill_learning"}:
                reviewer = service.skill_learning if scope.surface == "skill_learning" else service.memory_review
                if reviewer is None:
                    raise InferenceAdmissionError("Native background review is not configured.")
                await reviewer.authorize_scope(scope)
            else:
                scope = await _authorize_broker_scope(service, scope)
        except (InferenceAdmissionError, PermissionError, HTTPException) as error:
            return _refused(error) if turn else Response(status_code=403, headers={"x-moyai-inference-denied": "1"})
        activity = InferenceActivity(
            service.database, scope, identity, requests=ordinal - 1, logical_identity=logical,
            foreground=foreground, broker_received_at=received_at,
        )
        if scope.surface in {"memory_review", "skill_learning"}:
            response = await _maintenance_response(service, activity, route, bytes(content))
        else:
            response = await _foreground_response(
                service, activity, route, bytes(content), request, cli=turn is not None,
            )
        response.headers["x-moyai-inference-broker"] = "1"
        return response

    return router

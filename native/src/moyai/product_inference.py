"""Product admission around native SDK HTTP requests, never a model loop.

The product's physical-request and cluster-slot limits are retained. A committed
dispatch is a replay barrier, including when its final acknowledgement was lost.
Only proven pre-connect failures may be retried by Temporal. Receipt recovery
never performs inference. No legacy run/model_requests rows are fabricated.
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import logging
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Any
from uuid import uuid4

import anyio
import httpx2 as httpx
from sqlalchemy import Integer, String, func, select
from sqlalchemy.orm import Mapped, mapped_column

from .billing.workspace_policy import payer_grant as resolve_payer_grant
from .chat_sharing import requester_lost_access
from .inference_identity import attribute_request
from .inference_usage import InferenceUsage
from .models import Base, Session, Turn, User, now
from .product_inference_transport import BrokerUpstream
from .storage import ObjectStore

if TYPE_CHECKING:
    from app.config import Settings as ProductSettings

    from .database import Database
    from .inference_usage import UsageCapture
    from .product_memory_review import ProductMemoryReviewService
    from .product_skill_learning import SkillLearningService

log = logging.getLogger(__name__)
UNSENT_CLEANUP_TIMEOUT_SECONDS = 10.0


class InferenceAdmissionError(RuntimeError):
    """Fixed, safe message; no request bodies, SQL values or credentials."""


class ProductInferenceRequest(Base):
    """Immutable scope captured before the first possible upstream byte."""

    __tablename__ = "moyai_product_inference_requests"
    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    request_key: Mapped[str] = mapped_column(String(64), unique=True)
    logical_key: Mapped[str] = mapped_column(String(64), index=True)
    session_id: Mapped[str] = mapped_column(String(36), index=True)
    turn_id: Mapped[str] = mapped_column(String(36), index=True)
    actor_id: Mapped[str] = mapped_column(String(512), index=True)
    authority_version: Mapped[str] = mapped_column(String(64))
    model: Mapped[str] = mapped_column(String(200))
    gateway_scope: Mapped[str] = mapped_column(String(64))
    key_hash: Mapped[str] = mapped_column(String(64))
    status: Mapped[str] = mapped_column(String(20), index=True)
    gateway_id: Mapped[str | None] = mapped_column(String(200), nullable=True)
    cost_receipt_id: Mapped[str | None] = mapped_column(String(200), nullable=True)
    receipt_key: Mapped[str | None] = mapped_column(String(64), unique=True, nullable=True)
    created_at: Mapped[str] = mapped_column(String(40))
    finished_at: Mapped[str | None] = mapped_column(String(40), nullable=True)
    cost_usd: Mapped[str | None] = mapped_column(String(100), nullable=True)
    cost_source: Mapped[str | None] = mapped_column(String(30), nullable=True)
    recovery_attempts: Mapped[int] = mapped_column(Integer, default=0)
    recovery_error: Mapped[str | None] = mapped_column(String(50), nullable=True)
    next_attempt_at: Mapped[str | None] = mapped_column(String(40), nullable=True, index=True)
    owner_pid: Mapped[int] = mapped_column(Integer)
    owner_started: Mapped[str] = mapped_column(String(40))
    request_fingerprint: Mapped[str | None] = mapped_column(String(64), nullable=True)
    result_object: Mapped[str | None] = mapped_column(String(64), nullable=True)


@dataclass
class Admission:
    service: ProductInferenceService
    id: str
    permit: Any
    capture: UsageCapture
    released: bool = False
    unsent: bool = False
    monitor: asyncio.Task[None] | None = None
    owner: asyncio.Task[Any] | None = None

    async def close(self) -> None:
        if self.released:
            return
        self.released = True
        if self.owner is not None:
            self.service.active.discard(self.owner)
        if self.monitor is not None:
            self.monitor.cancel()
            await asyncio.gather(self.monitor, return_exceptions=True)
        await self.service.slots.release_async(self.permit)


async def drain(task: asyncio.Task[Any]) -> Any:
    """Let accounting/slot cleanup finish even when its caller is cancelled."""
    cancelled = False
    # ASGI middleware uses level cancellation. Without an AnyIO shield every
    # await is immediately cancelled again, including SQL cleanup and this loop.
    with anyio.CancelScope(shield=True):
        while not task.done():
            try:
                await asyncio.shield(task)
            except asyncio.CancelledError:
                cancelled = True
    result = task.result()
    if cancelled:
        raise asyncio.CancelledError
    return result


class ProductInferenceService:
    def __init__(
        self, database: Database, settings: ProductSettings, store: Any, *, objects: ObjectStore | None = None,
    ):
        # Store is the lazy canonical proxy. Do not touch it before start().
        self.database, self.settings, self.store = database, settings, store
        self.slots: Any = None
        self.recovery: Any = None
        self.started = False
        self.active: set[asyncio.Task[Any]] = set()
        self.responses: set[asyncio.Task[Any]] = set()
        self.memory_review: ProductMemoryReviewService | None = None
        self.skill_learning: SkillLearningService | None = None
        self.upstream: BrokerUpstream | None = None
        self.objects = objects or ObjectStore(database.settings, database.security)

    @property
    def remote(self) -> bool:
        return self.settings.moyai_separate_broker and self.settings.moyai_runtime_role != "broker"

    @classmethod
    def from_runtime(cls, runtime: Any) -> ProductInferenceService:
        if runtime.product_identity is None or runtime.product_settings is None:
            raise ValueError("Product inference requires canonical product authority and settings.")
        return cls(runtime.database, runtime.product_settings, runtime.product_store, objects=runtime.objects)

    def scope(self) -> tuple[str, str]:
        # Exact existing normalization/hash semantics; never current-key backfill.
        from app.security import digest
        from app.spend import gateway_scope

        return (
            gateway_scope(self.settings.litellm_api_base),
            digest(self.settings.litellm_api_key) if self.settings.litellm_api_key else "",
        )

    async def start(self, *, recovery: bool = True) -> None:
        from app.model_slots import PostgresModelSlots

        from .product_inference_recovery import ProductInferenceRecovery

        if self.started:
            return
        if not self.database.settings.postgres_url:
            raise InferenceAdmissionError("Product inference requires canonical PostgreSQL admission.")
        if self.settings.moyai_runtime_role != "all" and not self.settings.moyai_separate_broker:
            raise InferenceAdmissionError("Distributed native inference requires the separate product broker.")
        if self.remote:
            self.started = True
            return
        self.slots = PostgresModelSlots(self.settings.max_concurrent_model_requests, self.store.database)
        await asyncio.to_thread(self.slots.check)
        self.recovery = ProductInferenceRecovery(self)
        self.upstream = BrokerUpstream(self.slots.capacity)
        self.started = True
        if recovery:
            self.recovery.start()

    async def close(self) -> None:
        self.started = False
        if self.recovery is not None:
            await self.recovery.close()
        tasks = tuple(task for task in self.active | self.responses if not task.done())
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        try:
            if self.upstream is not None:
                await drain(asyncio.create_task(self.upstream.aclose()))
                self.upstream = None
        finally:
            if self.slots is not None:
                await asyncio.to_thread(self.slots.close)
                self.slots = None

    def upstream_client(self) -> httpx.AsyncClient:
        if not self.started or self.upstream is None:
            raise InferenceAdmissionError("Product inference admission is not running.")
        return self.upstream.client(self.database.settings.model_timeout_seconds)

    def track_response[T](self, task: asyncio.Task[T]) -> asyncio.Task[T]:
        """Own response cleanup past slot release and observe detached failures."""
        self.responses.add(task)

        def finished(done: asyncio.Task[T]) -> None:
            self.responses.discard(done)
            if not done.cancelled():
                done.exception()

        task.add_done_callback(finished)
        return task

    def validate_request(self, request: httpx.Request, capture: UsageCapture) -> tuple[str, str]:
        if not self.started or (not self.remote and self.slots is None):
            raise InferenceAdmissionError("Product inference admission is not running.")
        if not self.remote and self.slots.capacity != self.settings.max_concurrent_model_requests:
            raise InferenceAdmissionError("Model capacity policy changed; restart this broker before admitting work.")
        expected = httpx.URL(self.settings.litellm_api_base.rstrip("/") + "/")
        target = request.url
        routes = {expected.path + part for part in ("responses", "responses/compact", "chat/completions", "messages")}
        if (
            (target.scheme, target.host, target.port) != (expected.scheme, expected.host, expected.port)
            or target.path not in routes or target.query
            or (not self.remote and (
                not self.settings.litellm_api_key
                or not hmac.compare_digest(
                    request.headers.get("authorization", ""),
                    "Bearer " + self.settings.litellm_api_key,
                )
            ))
        ):
            raise InferenceAdmissionError("The inference gateway or credential scope changed before admission.")
        try:
            body = json.loads(request.content)
            selected = body.get("model") if isinstance(body, dict) else None
        except (ValueError, RecursionError, httpx.RequestNotRead):
            raise InferenceAdmissionError("The native inference request is invalid.") from None
        if not isinstance(selected, str) or selected != capture.values["model"]:
            raise InferenceAdmissionError("The requested inference model is not currently allowed.")
        if capture.activity.scope.surface in {"memory_review", "skill_learning"} and (body.get("tools") or body.get("stream")):
            raise InferenceAdmissionError("Background review accepts only tool-free, non-streaming model requests.")
        return self.scope()

    async def admit(self, request: httpx.Request, capture: UsageCapture) -> Admission | httpx.Response:
        if self.remote:
            raise InferenceAdmissionError("Only the product broker can admit inference.")
        gateway, key_hash = self.validate_request(request, capture)
        activity, scope = capture.activity, capture.activity.scope
        if not activity.logical_identity or scope.product_grant is None:
            raise InferenceAdmissionError("A native activity and original product authority are required.")
        logical_key = hashlib.sha256(
            f"{activity.logical_identity}/{activity.requests}".encode()
        ).hexdigest()
        fingerprint = hashlib.sha256(
            request.method.encode() + b"\0" + request.url.path.encode() + b"\0" + request.content
        ).hexdigest()
        request_id = str(uuid4())  # Allocated before any cancellable admission I/O.
        permit = await self.slots.acquire()
        admission = Admission(self, request_id, permit, capture)
        try:
            owner_pid, owner_started = await asyncio.to_thread(self.slots.ownership)
            async with self.database.sessions.begin() as db:
                maintenance = scope.surface in {"memory_review", "skill_learning"}
                if maintenance:
                    reviewer = self.skill_learning if scope.surface == "skill_learning" else self.memory_review
                    if reviewer is None:
                        raise InferenceAdmissionError("Native background-review admission is not configured.")
                    # The maintenance authorizer starts with the source lock
                    # and preserves the job's original completed-turn grant.
                    await reviewer.authorize_inference(db, capture)
                # Reuse canonical account/role fencing in this exact transaction.
                turn = await db.get(Turn, scope.turn_id)
                if turn is None:
                    raise InferenceAdmissionError("The inference turn is no longer available.")
                grant = await self.database._check_product_turn_binding(db, turn, scope.product_grant)
                principal = await self.database._identity().authorize_admission(db, grant)
                bot = await self.database.bot_execution.authorize(db, turn, scope=scope, lock=True)
                payer_grant = resolve_payer_grant(turn, principal.grant, bot[0].payer_product_grant if bot else None)
                payer = (
                    await self.database._identity().authorize_admission(db, payer_grant)
                    if payer_grant != principal.grant else principal
                )
                if payer.id != scope.payer_id:
                    raise InferenceAdmissionError("The original inference payer is unavailable.")
                # Source deletion/archival and responsibility controls serialize
                # before this worker's session fence and inference receipt.
                await self.database.responsibilities.authorize(db, turn, scope=scope, publication=True)
                # Stop and admission serialize on the same session row.
                session = await db.scalar(select(Session).where(
                    Session.id == scope.session_id,
                ).with_for_update())
                await db.refresh(turn)
                actor = await db.get(User, scope.actor_id)
                if session is None or actor is None:
                    raise InferenceAdmissionError("Inference authority changed before dispatch.")
                if not maintenance and (
                    session.deleted or session.status != "running"
                    or session.active_turn != turn.id or turn.status != "running"
                    or turn.actor_id != scope.actor_id or turn.session_id != scope.session_id
                    or not actor.enabled
                    or (bot is None and await requester_lost_access(db, session, turn))
                ):
                    raise InferenceAdmissionError("Inference authority changed before dispatch.")
                grants = await self.database.scope_grants(db, scope, session)
                if [(g.id, g.revision) for g in grants] != [(g.id, g.revision) for g in scope.grants]:
                    raise InferenceAdmissionError("Connection access changed before inference dispatch.")
                if scope.guest is not None:
                    identity = await self.database.guests.model_identity(db, scope, fingerprint)
                    if activity.logical_identity != identity or activity.requests != 1:
                        raise InferenceAdmissionError("Guest inference does not own this admitted operation.")
                prior = await db.scalar(select(ProductInferenceRequest).where(
                    ProductInferenceRequest.logical_key == logical_key,
                    ProductInferenceRequest.status != "not_dispatched",
                ).limit(1))
                if prior is not None:
                    if (
                        prior.session_id != scope.session_id or prior.turn_id != scope.turn_id
                        or prior.actor_id != scope.payer_id
                        or prior.authority_version != payer_grant.authority_version
                        or (prior.gateway_scope, prior.key_hash) != (gateway, key_hash)
                        or prior.request_fingerprint != fingerprint or not prior.result_object
                    ):
                        raise InferenceAdmissionError(
                            "This model activity already dispatched a request. Its result cannot be recovered."
                        )
                    from .product_inference_results import retained_response

                    # Reauthorize in the same admission transaction. No new
                    # usage row, slot owner or paid request is created.
                    response = await retained_response(self.objects, prior.result_object, request)
                    activity.latest = None
                    await admission.close()
                    return response
                count = await db.scalar(select(func.count()).select_from(ProductInferenceRequest).where(
                    ProductInferenceRequest.turn_id == turn.id,
                ))
                if self.settings.max_agent_iterations and (count or 0) >= self.settings.max_agent_iterations * 3:
                    raise InferenceAdmissionError("This turn reached its product model request limit.")
                if bot is not None:
                    from .bot_usage import BotUsageService

                    # Bot authorization holds the same row lock as budget edits.
                    # This covers coordinators, children and every transport.
                    await BotUsageService(self.database).check(db, bot[0].bot_id)
                # A runtime settings/key change while waiting cannot bind another scope.
                if self.validate_request(request, capture) != (gateway, key_hash):
                    raise InferenceAdmissionError("The inference policy changed during admission.")
                capture.values["provider_scope"] = gateway
                db.add(ProductInferenceRequest(
                    id=request_id, request_key=capture.values["request_key"], logical_key=logical_key,
                    session_id=scope.session_id, turn_id=scope.turn_id, actor_id=scope.payer_id,
                    authority_version=payer_grant.authority_version,
                    model=capture.values["model"], gateway_scope=gateway, key_hash=key_hash,
                    status="dispatching", created_at=capture.values["created_at"],
                    next_attempt_at=(datetime.now(UTC) + timedelta(seconds=60)).isoformat(),
                    owner_pid=owner_pid, owner_started=owner_started,
                    request_fingerprint=fingerprint,
                ))
                db.add(InferenceUsage(**capture.values))
            # Account selection and message authorship retain the requester.
            attribute_request(
                request, actor_id=scope.payer_id, email=payer.email,
                organization=self.settings.moyai_customer_org_alias,
            )
            signed_as_person = False
            if self.database.settings.gateway_login:
                from .gateway_login import authorize_request
                signed_as_person = await authorize_request(
                    request, self.database, scope.payer_id, connection_id=scope.gateway_login_connection_id,
                )
            # The enabled models may leave on the deployment key. Any other leaves only under the
            # person's own gateway sign-in, where their LiteLLM permissions decide.
            if not signed_as_person and capture.values["model"] not in {
                self.settings.resolve_model(name) for name in self.settings.allowed_models()
            }:
                raise InferenceAdmissionError("The requested inference model is not currently allowed.")
            request.headers["x-litellm-call-id"] = request_id
            request.headers["x-litellm-spend-logs-metadata"] = json.dumps({"moyai_request_id": request_id})
            # The gateway files the call under its session, as Lens does the spans of the turn.
            request.headers["x-litellm-session-id"] = scope.session_id
            capture.admission = admission
            current = asyncio.current_task()
            assert current is not None
            self.active.add(current)
            admission.owner = current
            current.add_done_callback(self.active.discard)
            admission.monitor = asyncio.create_task(self._monitor(current))
            return admission
        except BaseException:
            # admit() sends nothing to the model. Even a lost commit acknowledgement
            # here is known-unsent. Best-effort evidence may clear ONLY this
            # allocated request; if SQL is unavailable its barrier stays intact.
            async def cleanup() -> None:
                try:
                    await self.not_dispatched(request_id)
                finally:
                    await admission.close()
            await drain(asyncio.create_task(cleanup()))
            raise

    async def requests(self, turn_id: str) -> int:
        """How many model requests a turn has made."""
        async with self.database.sessions() as db:
            return await db.scalar(select(func.count()).select_from(ProductInferenceRequest).where(
                ProductInferenceRequest.turn_id == turn_id, ProductInferenceRequest.status != "not_dispatched",
            )) or 0

    async def not_dispatched(self, request_id: str) -> None:
        try:
            # This clears a known-unsent replay barrier, not optional analytics.
            # Allow transient pool/row contention while keeping shutdown bounded.
            async with asyncio.timeout(UNSENT_CLEANUP_TIMEOUT_SECONDS):
                async with self.database.sessions.begin() as db:
                    row = await db.get(ProductInferenceRequest, request_id, with_for_update=True)
                    if row is None or row.status != "dispatching" or row.cost_usd is not None:
                        return
                    row.status, row.finished_at, row.next_attempt_at = "not_dispatched", now(), None
                    usage = await db.get(InferenceUsage, row.request_key)
                    if usage is not None:
                        usage.status, usage.finished_at = "not_dispatched", row.finished_at
                        usage.coverage_error = "not_dispatched"
        except Exception:  # noqa: BLE001 - preserve the original admission failure and unknown barrier
            log.warning("Native unsent inference cleanup was unavailable; the durable barrier remains.")

    async def _monitor(self, owner: asyncio.Task[Any]) -> None:
        try:
            while True:
                await asyncio.sleep(1)
                await asyncio.to_thread(self._check_owner)
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001 - any lost ownership must cancel external work
            log.warning("Native inference capacity ownership was lost; cancelling local request.")
            owner.cancel()

    def _check_owner(self) -> None:
        self.store.database.check_owner()
        self.slots.check()

    async def observe(self, capture: UsageCapture) -> None:
        """Commit content-free usage and admission outcome together.

        Failure is allowed to retain the earlier durable unknown request; it
        must never turn a paid response into another inference retry.
        """
        admission = capture.admission
        assert admission is not None
        values = capture.values
        async with self.database.sessions.begin() as db:
            row = await db.get(ProductInferenceRequest, admission.id, with_for_update=True)
            usage = await db.get(InferenceUsage, values["id"], with_for_update=True)
            if row is None or usage is None:
                raise InferenceAdmissionError("The admitted inference accounting record is unavailable.")
            # Preserve response-reported IDs only. Allocated ID remains separately
            # available even when the gateway omits or replaces its header.
            row.gateway_id = capture.gateway_call_id or row.gateway_id
            stable = {"id", "request_key", "session_id", "turn_id", "actor_id", "model", "provider",
                      "provider_scope", "created_at", "receipt_key", "cost_usd", "cost_status", "cost_source"}
            for name, value in values.items():
                if name not in stable:
                    setattr(usage, name, value)
            if values.get("coverage_error") == "duplicate_provider_receipt":
                row.recovery_error, row.next_attempt_at = "duplicate_provider_receipt", None
            cost = values.get("cost_usd")
            if row.cost_usd is None and cost is not None:
                receipt_key = hashlib.sha256(
                    f"{row.gateway_scope}/{row.key_hash}/{row.gateway_id or row.id}".encode()
                ).hexdigest()
                duplicate = await db.scalar(select(ProductInferenceRequest.id).where(
                    ProductInferenceRequest.receipt_key == receipt_key,
                    ProductInferenceRequest.id != row.id,
                ))
                if duplicate:
                    usage.coverage_error = row.recovery_error = "duplicate_provider_receipt"
                    row.next_attempt_at = None
                else:
                    row.cost_usd = usage.cost_usd = cost
                    row.cost_source = usage.cost_source = values.get("cost_source")
                    row.receipt_key = usage.receipt_key = receipt_key
                    usage.cost_status = "actual"
                    row.next_attempt_at = None
            if capture.finished:
                row.status = (
                    "not_dispatched" if admission.unsent else
                    values["status"] if values["status"] in {"completed", "failed"} and (
                        capture.terminal or (capture.exhausted and not capture.streaming)
                    )
                    else "unknown"
                )
                row.finished_at = values["finished_at"]
                if admission.unsent:
                    row.next_attempt_at = None

    async def recover_once(self) -> int:
        if self.recovery is None:
            raise InferenceAdmissionError("Product inference recovery is not running.")
        return await self.recovery.poll()

    def proxy_request(self, request: httpx.Request, capture: UsageCapture) -> httpx.Request:
        from .product_inference_routes import broker_request

        self.validate_request(request, capture)
        return broker_request(self, request, capture)

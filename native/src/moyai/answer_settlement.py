"""Accept answers and settle their computer checkpoints without losing durable evidence.

Temporal retains the existing activity identities and ordering. This module owns
result acceptance, snapshot selection/publication and failure/Stop settlement;
external capture always runs outside the publication transaction.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import time
from typing import TYPE_CHECKING, Any, Protocol
from uuid import NAMESPACE_URL, uuid5

import httpx
import modal
from fastapi import HTTPException
from grpclib.const import Status
from grpclib.exceptions import GRPCError
from pydantic import TypeAdapter
from pydantic_ai import ConversationTypeAdapter
from pydantic_ai.workspaces import WorkspaceRef
from pydantic_ai_harness import ModalSandbox
from sqlalchemy import delete, literal, select, update

from .continuations.product_continuation_errors import preparation_blocked
from .contracts import PreparedTurn, RunScope
from .failed_action_attempts import settle_failed_action_attempts
from .failure_diagnostics import FAILURE_KIND, safe_failure_metadata
from .lifecycle_tracing import operation as operation_span
from .lifecycle_tracing import scope_attributes, workspace_attributes
from .models import ComputerOperation, Event, Message, Session, Turn, now
from .workspace_recovery import (
    checkpoint,
    locked_scope,
    pending_checkpoint,
    product_bindings,
    require_settled,
)

if TYPE_CHECKING:
    from .database import Database

logger = logging.getLogger(__name__)
SNAPSHOT_WARNING = (
    "Your response and saved downloads are safe, but the remote computer's files could not be backed up. "
    "Ask Moyai to save any files you still need as downloads before the computer expires."
)
# Stay within the existing Temporal activity deadlines, leaving time to settle
# the saved answer. The workflow's existing keepalive covers this entire window.
CHECKPOINT_BUDGET = {"modal": 165, "lambda": 1000, "kubernetes": 1000}


def transient_checkpoint_error(error: Exception) -> bool:
    if isinstance(error, modal.exception.SandboxTimeoutError):
        return False  # The computer expired; retrying cannot bring it back.
    if isinstance(error, GRPCError):
        return error.status in {Status.UNAVAILABLE, Status.DEADLINE_EXCEEDED, Status.RESOURCE_EXHAUSTED}
    return isinstance(error, (
        TimeoutError, ConnectionError, httpx.TransportError,
        modal.exception.ConnectionError, modal.exception.TimeoutError,
    ))


class SnapshotCapture(Protocol):
    async def capture(self, reference: WorkspaceRef, *, require_live: bool) -> str: ...


class ModalSnapshots:
    async def capture(self, reference: WorkspaceRef, *, require_live: bool) -> str:
        if require_live:
            async with asyncio.timeout(150):
                sandbox = await modal.Sandbox.from_id.aio(reference.id)
                if await sandbox.poll.aio() is not None:
                    raise preparation_blocked("workspace_checkpoint_missing")
                # Keep the pinned SDK's image retention policy and existing
                # timeouts. Missing images never authorize a blank restoration.
                image = await sandbox.snapshot_filesystem.aio(timeout=120)
        else:
            # Recorded workflows retain the Harness's historical capture path.
            sandbox = await ModalSandbox().backend(reference).get_sandbox()
            image = await sandbox.snapshot_filesystem.aio(timeout=120)
        return image.object_id


class ProviderSnapshots:
    def __init__(self, database: Database):
        self.database = database

    async def capture(self, reference: WorkspaceRef, *, require_live: bool) -> str:
        if reference.provider in {"lambda", "kubernetes"}:
            from .remote_providers import control as provider_control
            vm = await provider_control(self.database.settings, reference.provider).get(reference.id)
            await vm.running()
            identity, _ = await vm.checkpoint()
            return identity
        return await ModalSnapshots().capture(reference, require_live=require_live)


class AnswerSettlement:
    def __init__(self, database: Database, *, snapshots: SnapshotCapture | None = None):
        self.database = database
        self.snapshots = snapshots if snapshots is not None else ProviderSnapshots(database)

    async def save_computer(self, turn_id: str, reference: dict | None, *, product: bool) -> None:
        if not reference:
            await self.settle(turn_id)
            return
        ref = TypeAdapter(WorkspaceRef).validate_python(reference)
        if ref.provider not in {"modal", "lambda", "kubernetes"}:
            # Local workspaces are used only by deterministic supplementary tests.
            await self.settle(turn_id)
            return
        try:
            async with asyncio.timeout(CHECKPOINT_BUDGET[ref.provider]):
                for attempt in range(3):
                    try:
                        if await self._save_checkpoint(turn_id, reference, product=product):
                            return
                        break
                    except Exception as error:
                        if attempt == 2 or not transient_checkpoint_error(error):
                            raise
                        logger.warning(
                            "Retrying computer checkpoint: turn=%s provider=%s attempt=%s error=%s",
                            turn_id, ref.provider, attempt + 1, type(error).__name__,
                        )
                        await asyncio.sleep(2 ** attempt)
                # Older workflows retain their historical capture behavior.
                with operation_span(
                    self.database, "moyai.computer.checkpoint",
                    attributes={"moyai.checkpoint.source": "legacy", **workspace_attributes(reference)},
                ):
                    image = await self.snapshots.capture(ref, require_live=False)
        except Exception:
            logger.warning(
                "Computer snapshot settlement failed; the answer remains saved. turn=%s provider=%s",
                turn_id, ref.provider, exc_info=True,
            )
            await self.settle(turn_id, warning=SNAPSHOT_WARNING)
            return
        await self.settle(turn_id, snapshot=image)

    async def save_result(
        self, scope: RunScope, *, conversation: str, output: str,
        workspace: dict[str, Any] | None, usage: dict[str, Any],
        deferred: bool = False,
        checkpoint_workspace: bool = False,
    ) -> bool:
        result_identity = {
            "conversation": conversation, "output": output, "workspace": workspace,
            "usage": usage, "deferred": deferred,
        }
        if checkpoint_workspace:
            result_identity["checkpoint_workspace"] = True
        if deferred and scope.background_delegation:
            result_identity["background_agents"] = scope.background_agents
        if deferred and scope.bot_questions:
            result_identity["bot_questions"] = True
        if deferred and scope.bot_account_requests:
            result_identity["bot_account_requests"] = True
        fingerprint = hashlib.sha256(json.dumps(result_identity, sort_keys=True).encode()).hexdigest()
        checkpointing = checkpoint_workspace and bool(workspace and workspace.get("provider") in {"modal", "lambda", "kubernetes"})
        async with self.database.sessions.begin() as db:
            product_allowed = True
            if scope.guest is not None:
                # The VM can be retired after the broker verified its result but
                # before this activity runs. Recheck with the same lock as Stop
                # and guest retirement; an already accepted receipt stays final.
                try:
                    await self.database.fence_scope(db, scope)
                except PermissionError:
                    product_allowed = False
                except HTTPException as error:
                    if error.status_code not in {401, 403, 404}:
                        raise
                    product_allowed = False
            turn = await db.get(Turn, scope.turn_id)
            session = await db.get(Session, scope.session_id)
            if turn is None or session is None:
                raise ValueError("Unknown turn.")
            if turn.result_fingerprint is not None:
                if turn.result_fingerprint != fingerprint:
                    raise ValueError("The completed result for this turn is immutable.")
                return bool(turn.result_accepted)
            try:
                await self.database.bot_execution.authorize(db, turn, scope=scope, lock=True)
            except PermissionError:
                product_allowed = False
            except HTTPException as error:
                if error.status_code not in {401, 403, 404}:
                    raise
                product_allowed = False
            try:
                await self.database.responsibilities.authorize(db, turn, scope=scope, publication=True)
            except (PermissionError, HTTPException):
                product_allowed = False
            try:
                await self.database._check_product_turn(db, turn, scope.product_grant)
            except PermissionError:
                product_allowed = False
            except HTTPException as error:
                if error.status_code not in {401, 403}:
                    raise
                product_allowed = False
            if scope.attention:
                from .dot import validate_decision
                if workspace or deferred or checkpoint_workspace:
                    raise PermissionError("Attention checks cannot save computers or wait for action approvals.")
                if scope.discovery:
                    from .dot_contracts import DotJudgment
                    DotJudgment.model_validate_json(output)
                else:
                    validate_decision(output, conversation, scope.grants)
                try:
                    await self.database.authorize_scope(scope, db=db)
                    await self.database.dots.authorize(db, turn, scope=scope, publication=True)
                except (PermissionError, HTTPException):
                    product_allowed = False
            # This is the first write in the transaction. Stop fences the same
            # session row first, so whichever transaction wins decides publication.
            accepted = await db.scalar(update(Session).where(
                Session.id == scope.session_id,
                Session.active_turn == turn.id,
                Session.status == "running",
                literal(product_allowed),
            ).values(
                conversation=self.database.security.seal(conversation),
                workspace=json.dumps(workspace) if workspace else session.workspace,
                workspace_scope=scope.workspace_key if workspace else session.workspace_scope,
                last_actor_id=scope.actor_id, last_model=scope.model, last_grants=scope.grants_key,
                revision=Session.revision + 1, updated_at=now(),
                status="waiting" if deferred and not checkpointing else "saving",
            ).returning(Session.id))
            # Preserve the factual result, even when Stop won the publication race.
            turn.result = self.database.security.seal(output)
            turn.conversation = self.database.security.seal(conversation)
            turn.result_fingerprint = fingerprint
            turn.usage = json.dumps(usage)
            turn.finished_at = now()
            if accepted is None:
                turn.result_accepted = False
                return False
            await self.database.dots.saved_checkpoint(db, scope)
            turn.result_accepted = True
            turn.status = "waiting" if deferred and not checkpointing else "saving"
            if deferred and scope.bot_questions:
                from .bot_questions import eligible
                from .questions import pending_questions
                parking = await eligible(db, scope, pending_questions(self.database, turn))
                if turn.preparation is not None:
                    prepared = TypeAdapter(PreparedTurn).validate_json(self.database.security.unseal(turn.preparation))
                    prepared.scope.bot_questions = parking
                    prepared.scope.bot_account_requests = parking and scope.bot_account_requests
                    if parking:
                        prepared.checkpoint_waiting = True
                    turn.preparation = self.database.security.seal(TypeAdapter(PreparedTurn).dump_json(prepared))
                elif parking:
                    raise ValueError("A parked question requires its original preparation.")
                if parking:
                    turn.status = session.status = "saving"
            completed_agents: set[str] = set()
            if scope.agent_messages:
                from .agent_messages import acknowledge_mail, receipts
                ids, completed_agents = receipts(ConversationTypeAdapter.validate_json(conversation).messages)
                # Persist consumption with the snapshot, including final-drain
                # messages whose SDK delivery event has not reached its hook.
                await acknowledge_mail(db, scope.session_id, scope.turn_id, ids)
            if deferred:
                from .questions import record_optional_deadline
                record_optional_deadline(self.database, db, turn)
                if scope.background_delegation and turn.preparation:
                    prepared = TypeAdapter(PreparedTurn).validate_json(self.database.security.unseal(turn.preparation))
                    prepared.scope.background_delegation = True
                    prepared.scope.background_agents = [
                        child for child in scope.background_agents if child not in completed_agents
                    ]
                    turn.preparation = self.database.security.seal(TypeAdapter(PreparedTurn).dump_json(prepared))
            if checkpointing:
                if turn.preparation is None or workspace is None:
                    raise ValueError("A checkpoint requires the original prepared workspace.")
                prepared = TypeAdapter(PreparedTurn).validate_json(self.database.security.unseal(turn.preparation))
                prepared.checkpoint_workspace = True
                prepared.checkpoint_waiting = deferred
                turn.preparation = self.database.security.seal(TypeAdapter(PreparedTurn).dump_json(prepared))
                session.snapshot = pending_checkpoint(scope, workspace, conversation, fingerprint)
            if scope.guest is not None or session.harness:
                # The same session fence guards guest model input, a CLI turn's receipt and answer
                # settlement. A signal without an accepted model input is safe to queue as a follow-up.
                await db.execute(update(Turn).where(
                    Turn.parent_turn == turn.id, Turn.status.in_(("steering", "signal_sent")),
                ).values(status="queued", parent_turn=None, accepted_at=None))
            await db.execute(update(Turn).where(
                Turn.parent_turn == turn.id, Turn.status == "accepted"
            ).values(status="included", finished_at=now()))
            if scope.attention:
                await self.database.dots.publication(db, turn, scope, output=output, conversation=conversation)
            if not deferred and scope.responsibility_id is None and not scope.attention:
                existing = await db.scalar(select(Message.id).where(Message.identity == f"answer:{turn.id}"))
                if existing is None:
                    db.add(Message(
                        session_id=session.id, turn_id=turn.id, role="assistant",
                        content=self.database.security.seal(output), identity=f"answer:{turn.id}",
                    ))
                if self.database.product_memory_review is not None and not scope.attention and scope.bot is None:
                    await self.database.product_memory_review.enqueue_in(db, turn, session)
                if self.database.product_skill_learning is not None and not scope.attention and scope.bot is None:
                    await self.database.product_skill_learning.enqueue_in(db, turn, session)
                await db.flush()
                await settle_failed_action_attempts(db, session.id, accepted_turn_id=turn.id)
            return True

    async def _save_checkpoint(self, turn_id: str, reference: dict, *, product: bool) -> bool:
        """Return False for an older workflow, whose existing settlement stays valid."""
        database = self.database
        async with database.sessions() as db:
            turn = await db.get(Turn, turn_id)
            if turn is None or turn.preparation is None:
                return False
            prepared = TypeAdapter(PreparedTurn).validate_json(database.security.unseal(turn.preparation))
            if not prepared.checkpoint_workspace:
                return False
        identity = str(uuid5(NAMESPACE_URL, "moyai-checkpoint:" + turn_id))
        async with database.sessions.begin() as db:
            session, turn = await locked_scope(database, db, prepared.scope, status="saving")
            saved = checkpoint(session.snapshot)
            if (
                saved is None or saved.workspace != reference or saved.turn_id != turn_id
                or saved.session_id != session.id or session.workspace_scope != prepared.scope.workspace_key
                or saved.scope != prepared.scope.workspace_key
                or saved.result_fingerprint != turn.result_fingerprint
                or json.loads(session.workspace or "null") != reference
            ):
                raise PermissionError("The checkpoint source changed before capture.")
            await require_settled(db, session.id)
            if product:
                context, manifest = await product_bindings(db, prepared.scope, reference)
                saved = saved.model_copy(update={"product_context": context, "restoration_manifest": manifest})
                session.snapshot = saved.model_dump_json()
            await db.execute(delete(ComputerOperation).where(ComputerOperation.session_id == session.id))
            lease_seconds = (
                database.settings.lambda_checkpoint_timeout + 120 if reference["provider"] in {"lambda", "kubernetes"} else 240
            )
            db.add(ComputerOperation(session_id=session.id, identity=identity, expires_at=int(time.time()) + lease_seconds))
            expected, revision = session.snapshot, session.revision
        try:
            with operation_span(database, "moyai.computer.checkpoint", attributes={
                **scope_attributes(prepared.scope), **workspace_attributes(reference),
                "moyai.checkpoint.source": "current",
            }):
                image = await self.snapshots.capture(
                    TypeAdapter(WorkspaceRef).validate_python(reference), require_live=True,
                )
            # A returned image is evidence, but publication still needs current
            # authority and the exact source. Stop/revocation cannot resurrect it.
            async with database.sessions.begin() as db:
                session, turn = await locked_scope(database, db, prepared.scope, status="saving")
                operation = await db.get(ComputerOperation, session.id)
                if (
                    session.snapshot != expected or session.revision != revision
                    or json.loads(session.workspace or "null") != reference
                    or operation is None or operation.identity != identity
                    or operation.expires_at <= time.time()
                ):
                    raise PermissionError("The computer changed while it was being saved.")
                if product and await product_bindings(db, prepared.scope, reference) != (
                    saved.product_context, saved.restoration_manifest,
                ):
                    raise PermissionError("The computer's project context changed during capture.")
                session.snapshot = saved.model_copy(update={"image_id": image}).model_dump_json()
                await self._settle_answer(db, turn, session)
            return True
        finally:
            async with database.sessions.begin() as db:
                await db.execute(delete(ComputerOperation).where(
                    ComputerOperation.session_id == prepared.scope.session_id,
                    ComputerOperation.identity == identity,
                ))

    async def settle(self, turn_id: str, *, snapshot: str | None = None, warning: str | None = None) -> None:
        async with self.database._admission_session(None) as db:
            session_id = await db.scalar(select(Turn.session_id).where(Turn.id == turn_id))
            if session_id is None:
                raise ValueError("Unknown turn.")
            # Read the mutable settlement intent only after taking Stop's lock.
            # Otherwise a stale "saving" object can resurrect a stopped approval.
            await db.execute(update(Session).where(
                Session.id == session_id,
            ).values(revision=Session.revision))
            turn = await db.get(Turn, turn_id)
            if turn is None:
                raise ValueError("Unknown turn.")
            session = await db.get(Session, turn.session_id)
            if session is None or session.active_turn != turn.id or turn.status != "saving":
                return
            await self._settle_answer(db, turn, session, snapshot=snapshot, warning=warning)

    async def _settle_answer(
        self, db, turn: Turn, session: Session | None, *, snapshot: str | None = None, warning: str | None = None,
    ) -> None:
        """Later cleanup cannot downgrade a published answer to failure or Stop."""
        prepared = TypeAdapter(PreparedTurn).validate_json(
            self.database.security.unseal(turn.preparation)
        ) if turn.preparation else None
        if prepared and prepared.checkpoint_waiting:
            stopped = session is None or session.deleted or session.status == "stopped"
            turn.status = "stopped" if stopped else "waiting"
            if session is not None and session.active_turn == turn.id:
                session.save_warning = warning
                session.status = "stopped" if stopped else "waiting"
                if stopped:
                    session.active_turn = None
                elif prepared.scope.bot_questions:
                    from .bot_questions import release
                    await release(self.database, db, turn, session, prepared.scope)
            return
        turn.status = "completed"
        if session is not None and session.active_turn == turn.id:
            stopped = session.deleted or session.status == "stopped"
            if snapshot and not stopped:
                session.snapshot = snapshot
            session.save_warning = warning
            # The accepted answer stays completed, but its bookkeeping cannot
            # clear a later Stop/deletion or publish a late computer image.
            session.status = "stopped" if stopped else "idle"
            session.active_turn = None
        await self.database.responsibilities.completed(db, turn, session)

    async def fail(
        self, turn_id: str, message: str, *, only_unsettled: bool = False,
        diagnostics: dict[str, Any] | None = None,
    ) -> None:
        async with self.database._admission_session(None) as db:
            # Resolve ownership without caching a mutable Turn. Stop, deletion
            # and answer publication fence the session first; take that same
            # lock before reading the outcome this failure is allowed to settle.
            session_id = await db.scalar(select(Turn.session_id).where(Turn.id == turn_id))
            if session_id is None:
                return
            locked = await db.scalar(update(Session).where(
                Session.id == session_id,
            ).values(revision=Session.revision).returning(Session.id))
            if locked is None:
                return
            turn = await db.get(Turn, turn_id)
            if turn is None:
                return
            if turn.status in ("completed", "stopped"):
                return
            if only_unsettled and turn.status not in ("starting", "running", "saving"):
                return
            session = await db.get(Session, session_id)
            if turn.status == "saving" and turn.result_accepted:
                await self._settle_answer(
                    db, turn, session,
                    warning="The answer was saved, but computer snapshot settlement was interrupted.",
                )
                return
            turn.status = "failed"
            turn.error = message
            turn.finished_at = now()
            # A message the turn had taken ends with it. One it had not taken stays for the worker to run next.
            await db.execute(update(Turn).where(
                Turn.parent_turn == turn.id, Turn.status == "accepted",
            ).values(status="included", finished_at=turn.finished_at))
            details = safe_failure_metadata(diagnostics)
            identity = f"failure-diagnostics:{turn.id}"
            if details and not await db.scalar(select(Event.id).where(Event.identity == identity)):
                db.add(Event(
                    session_id=session_id, turn_id=turn.id, kind=FAILURE_KIND, identity=identity,
                    content=self.database.security.seal(details),
                ))
            await db.flush()
            await settle_failed_action_attempts(db, session_id)
            if session and session.active_turn == turn.id:
                session.active_turn = None
                session.status = "failed"
                session.updated_at = turn.finished_at or now()
            await self.database.responsibilities.worker_changed(db, turn)

    async def stopped(self, turn_id: str, conversation: str | None = None) -> None:
        async with self.database._admission_session(None) as db:
            session_id = await db.scalar(select(Turn.session_id).where(Turn.id == turn_id))
            if session_id is None:
                return
            await db.execute(update(Session).where(
                Session.id == session_id,
            ).values(revision=Session.revision))
            turn = await db.get(Turn, turn_id)
            if turn is None:
                return
            session = await db.get(Session, turn.session_id)
            if session is None or session.active_turn != turn.id:
                return
            if turn.status == "saving" and turn.result_accepted:
                await self._settle_answer(
                    db, turn, session,
                    warning="The answer was saved before Stop interrupted computer snapshot settlement.",
                )
                return
            if conversation:
                session.conversation = self.database.security.seal(conversation)
                session.last_actor_id = turn.actor_id
                session.last_model = turn.model
                if turn.preparation:
                    prepared = TypeAdapter(PreparedTurn).validate_json(
                        self.database.security.unseal(turn.preparation)
                    )
                    session.last_grants = prepared.scope.grants_key
                    await self.database.dots.saved_checkpoint(db, prepared.scope)
            turn.status = "stopped"
            turn.finished_at = now()
            # Stop ends the messages a turn had taken itself. A turn whose answer was refused ends here without a Stop.
            await db.execute(update(Turn).where(
                Turn.parent_turn == turn.id, Turn.status == "accepted",
            ).values(status="stopped", finished_at=turn.finished_at))
            session.active_turn = None
            session.status = "stopped"
            session.updated_at = turn.finished_at or now()
            await self.database.responsibilities.worker_changed(db, turn)

"""Server-owned guest credentials and causal operation admission.

The guest can present an issued operation ID, but cannot mint an operation by
changing its SDK run, workflow or activity ID. Publication is deliberately a
trusted Python interface: no guest endpoint accepts a model result or mints a
frontier. The SDK continues to own graph execution and replay.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import secrets
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Any, Literal

from pydantic import SecretStr, TypeAdapter
from pydantic_ai import Conversation, ConversationTypeAdapter, DeferredToolRequests
from pydantic_ai.messages import (
    ModelMessage,
    ModelMessagesTypeAdapter,
    ModelRequest,
    ModelResponse,
    ToolCallPart,
    ToolReturnPart,
    UserPromptPart,
)
from pydantic_ai.usage import RunUsage
from pydantic_ai.workspaces import WorkspaceRef
from sqlalchemy import select, update
from sqlalchemy.orm import aliased

from .contracts import CompletedTurn, PreparedTurn, RunScope, SteeringInput
from .effects import effect_fingerprint
from .guest_agent_spec import helper_task
from .guest_contracts import (
    GUEST_PROTOCOL,
    ORDINARY_CHAT_PROFILE,
    SUPPORTED_GUEST_PROFILES,
    GuestAccessDenied,
    GuestBinding,
    GuestCredential,
    GuestModelResult,
    GuestOperationConflict,
    GuestOperationRef,
    WorkspaceProfile,
)
from .guest_models import GuestExecution, GuestNamespace, GuestOperation, GuestRun
from .guest_resume import HumanDecisions, verify_resume
from .guest_tool_receipts import GuestToolReceipt, assemble_tool_parts
from .input_identity import history_input_identity, identified_prompt
from .models import Session, Turn, new_id, now
from .steering import guidance_request

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

    from .database import Database
    from .storage import ObjectStore

TOKEN_LIFETIME = timedelta(minutes=15)
MODEL_RESPONSE = TypeAdapter(ModelResponse)
TOOL_RESULT = TypeAdapter(ToolReturnPart)
MAX_CONTEXT_BYTES = 2 * 1024 * 1024


def operation_ref(row: GuestOperation) -> GuestOperationRef:
    if row.kind == "resume":
        raise GuestOperationConflict()
    return GuestOperationRef(
        id=row.id, run_id=row.run_id, kind=row.kind, name=row.name,
        tool_call_id=row.slot if row.kind in {"tool", "helper"} else None,
    )


def input_fingerprint(messages: list[ModelMessage]) -> str:
    """SDK timestamps are observation metadata, not a new admitted user input."""
    return hashlib.sha256(ModelMessagesTypeAdapter.dump_json(messages, exclude={
        "__all__": {"timestamp": True, "parts": {"__all__": {"timestamp": True}}},
    })).hexdigest()


def terminal_response(result: GuestModelResult | None) -> ModelResponse:
    """Partial, filtered and errored responses cannot settle a task or helper."""
    if result is None or result.calls:
        raise GuestOperationConflict()
    response = MODEL_RESPONSE.validate_json(result.response)
    if not response.text or response.finish_reason != "stop":
        raise GuestOperationConflict()
    return response


class GuestExecutions:
    def __init__(self, database: Database):
        self.database = database

    @staticmethod
    async def successor(db: AsyncSession, parent: GuestOperation) -> GuestOperation | None:
        # Read historical successors too; older workers used the literal "model".
        return await db.scalar(select(GuestOperation).where(
            GuestOperation.run_id == parent.run_id, GuestOperation.parent_id == parent.id,
            GuestOperation.kind == "model",
        ))

    def append_model(self, db: AsyncSession, run: GuestRun, parent: GuestOperation, *,
                     identity: str, name: str, messages: bytes) -> GuestOperationRef:
        if run.head_id != parent.id:
            raise GuestOperationConflict()
        # Providers own the (nonempty) call IDs. Reserve only the empty sibling
        # slot for a model successor so a perfectly valid call ID cannot collide.
        successor = GuestOperation(id=identity, run_id=run.id, parent_id=parent.id, slot="", kind="model",
                                   name=name, arguments=self.database.security.seal(messages))
        db.add(successor)
        run.head_id = identity
        return operation_ref(successor)

    async def binding_for_cleanup(self, scope: RunScope) -> GuestBinding | None:
        """Recover the refs even if cancellation overtook the bootstrap reply."""
        async with self.database.sessions() as db:
            execution = await db.scalar(select(GuestExecution).where(GuestExecution.turn_id == scope.turn_id))
            if execution is None:
                return None
            if (execution.session_id != scope.session_id or scope.guest is not None
                    or TypeAdapter(RunScope).validate_json(self.database.security.unseal(execution.scope)) != scope):
                raise GuestAccessDenied()
            credential = GuestCredential.model_validate_json(self.database.security.unseal(execution.credential))
            return GuestBinding(execution.id, execution.incarnation, credential.model_operation_id)

    def _sealed_credential(self, credential: GuestCredential) -> str:
        # SecretStr's normal serializer masks secrets. Plaintext is permitted
        # only at this call to the existing encrypted store.
        saved = credential.model_dump(mode="json")
        saved["token"] = credential.token.get_secret_value()
        return self.database.security.seal(saved)

    def save_credential(self, execution: GuestExecution, credential: GuestCredential) -> None:
        execution.incarnation = credential.incarnation
        execution.token_hash = hashlib.sha256(credential.token.get_secret_value().encode()).hexdigest()
        execution.credential = self._sealed_credential(credential)
        execution.expires_at = credential.expires_at

    @staticmethod
    def fresh_incarnation(execution_id: str, root_id: str, operation_id: str,
                          profile: WorkspaceProfile | None) -> GuestCredential:
        return GuestCredential(
            execution_id=execution_id, root_id=root_id, model_operation_id=operation_id, profile=profile,
            incarnation=new_id(), token=SecretStr(secrets.token_urlsafe(32)),
            expires_at=(datetime.now(UTC) + TOKEN_LIFETIME).isoformat(),
        )

    async def start(
        self, scope: RunScope, workspace: WorkspaceRef, *, messages: list[ModelMessage],
        profile: WorkspaceProfile | None = None, resume: PreparedTurn | None = None, objects: ObjectStore | None = None,
    ) -> GuestCredential:
        """Called by the trusted launcher after recording the session computer.

        A repeated launch recovers its original credential. It never replaces
        an expired/retired incarnation or silently resets the run frontier.
        """
        if scope.guest is not None or (profile is not None and (profile not in SUPPORTED_GUEST_PROFILES or workspace.provider != "lambda")):
            raise GuestAccessDenied()
        encoded_messages = ModelMessagesTypeAdapter.dump_json(messages)
        if not messages or len(encoded_messages) > MAX_CONTEXT_BYTES:
            raise GuestOperationConflict()
        if resume is not None and (profile != ORDINARY_CHAT_PROFILE or resume.scope != scope):
            raise GuestAccessDenied()
        seals = None
        if resume is not None:
            if objects is None:
                raise GuestAccessDenied()
            seals = await verify_resume(self.database, objects, resume)
        decisions = HumanDecisions.load(resume) if resume is not None else None
        if decisions is not None and (not decisions.approved or messages != decisions.conversation.messages):
            raise GuestOperationConflict()
        encoded_workspace = TypeAdapter(WorkspaceRef).dump_json(workspace).decode()
        async with self.database.sessions.begin() as db:
            await self.database.fence_scope(db, scope)
            session = await db.get(Session, scope.session_id)
            if (
                session is None or session.workspace is None
                or session.workspace_scope != scope.workspace_key
                or TypeAdapter(WorkspaceRef).validate_json(session.workspace) != workspace
            ):
                raise GuestAccessDenied()
            if resume is not None:
                # A trusted launcher still cannot create a decision that the user's
                # actual admission did not save. Never accept decisions from the VM.
                turn = await db.get(Turn, scope.turn_id)
                if turn is None or (turn.preparation, turn.deferred_results) != seals:
                    raise GuestAccessDenied()
            previous = await db.scalar(select(GuestExecution).where(GuestExecution.turn_id == scope.turn_id))
            if previous is not None:
                if (
                    previous.workspace != encoded_workspace or previous.retired_at
                    or previous.expires_at <= now() or previous.protocol != GUEST_PROTOCOL
                    or TypeAdapter(RunScope).validate_json(self.database.security.unseal(previous.scope)) != scope
                ):
                    raise GuestAccessDenied()
                credential = GuestCredential.model_validate_json(self.database.security.unseal(previous.credential))
                if credential.incarnation != previous.incarnation or credential.profile != profile:
                    raise GuestAccessDenied()
                initial = await db.get(GuestOperation, credential.model_operation_id)
                if initial is None or initial.arguments is None or (initial.kind == 'resume') != (resume is not None):
                    raise GuestOperationConflict()
                initial_data = self.database.security.unseal(initial.arguments)
                if resume is not None:
                    if TypeAdapter(PreparedTurn).validate_json(initial_data) != resume:
                        raise GuestOperationConflict()
                elif input_fingerprint(ModelMessagesTypeAdapter.validate_json(initial_data)) != input_fingerprint(messages):
                    raise GuestOperationConflict()
                return credential
            execution_id, root_id, operation_id = new_id(), new_id(), new_id()
            credential = self.fresh_incarnation(execution_id, root_id, operation_id, profile)
            execution = GuestExecution(
                id=execution_id, turn_id=scope.turn_id, session_id=scope.session_id,
                scope=self.database.security.seal(TypeAdapter(RunScope).dump_json(scope)),
                workspace=encoded_workspace, protocol=GUEST_PROTOCOL,
            )
            self.save_credential(execution, credential)
            db.add(execution)
            await db.flush()
            db.add(GuestRun(id=root_id, execution_id=execution_id, depth=0, head_id=operation_id))
            await db.flush()
            db.add(GuestOperation(
                id=operation_id, run_id=root_id, slot="model", kind="resume" if resume is not None else "model",
                name=scope.model, arguments=self.database.security.seal(
                    TypeAdapter(PreparedTurn).dump_json(resume) if resume is not None else encoded_messages),
            ))
            if decisions is not None:
                for call in decisions.approved.values():
                    raw = call.args_as_dict()
                    db.add(GuestOperation(id=new_id(), run_id=root_id, parent_id=operation_id, slot=call.tool_call_id,
                                          kind='tool', name=call.tool_name, arguments=self.database.security.seal(raw),
                                          fingerprint=effect_fingerprint(call.tool_name, raw)))
            return credential

    async def renew(self, scope: RunScope) -> GuestCredential:
        """Extend a live incarnation without changing its history or token.

        Only the trusted lifecycle owner calls this method. Expired, stopped or
        replaced incarnations cannot revive themselves. Keeping the token during
        the incarnation makes a lost bootstrap-refresh reply safe to reconcile.
        """
        binding = scope.guest
        if binding is None:
            raise GuestAccessDenied()
        async with self.database.sessions.begin() as db:
            await self.database.fence_scope(db, scope)
            execution = await db.get(GuestExecution, binding.execution_id)
            if execution is None:
                raise GuestAccessDenied()
            credential = GuestCredential.model_validate_json(self.database.security.unseal(execution.credential))
            if credential.execution_id != execution.id or credential.incarnation != binding.incarnation:
                raise GuestAccessDenied()
            credential = credential.model_copy(update={
                "expires_at": (datetime.now(UTC) + TOKEN_LIFETIME).isoformat(),
            })
            execution.expires_at = credential.expires_at
            execution.credential = self._sealed_credential(credential)
            return credential

    async def bootstrap_decisions(self, scope: RunScope) -> tuple[str, ...]:
        """Recover the original workflow input even after its worker was lost."""
        async with self.database.sessions() as db:
            await self.database.authorize_scope(scope, db=db)
            assert scope.guest is not None
            op = await db.get(GuestOperation, scope.guest.operation_id)
            if op is None or op.parent_id or not op.arguments:
                raise GuestOperationConflict()
            if op.kind == "model":
                return ()
            if op.kind != "resume":
                raise GuestOperationConflict()
            resume = TypeAdapter(PreparedTurn).validate_json(self.database.security.unseal(op.arguments))
            return tuple(HumanDecisions.load(resume).approved)

    async def workspace(self, scope: RunScope) -> WorkspaceRef:
        async with self.database.sessions() as db:
            await self.database.authorize_scope(scope, db=db)
            if scope.guest is None:
                raise GuestAccessDenied()
            execution = await db.get(GuestExecution, scope.guest.execution_id)
            if execution is None:
                raise GuestAccessDenied()
            return TypeAdapter(WorkspaceRef).validate_json(execution.workspace)

    async def resolve(self, execution_id: str, token: str, operation_id: str) -> RunScope:
        """Authenticate and recover the original scope; never accept guest deps."""
        if not 32 <= len(token) <= 128:
            raise GuestAccessDenied()
        async with self.database.sessions() as db:
            execution = await db.get(GuestExecution, execution_id)
            if execution is None or not hmac.compare_digest(
                execution.token_hash, hashlib.sha256(token.encode()).hexdigest(),
            ):
                raise GuestAccessDenied()
            credential = GuestCredential.model_validate_json(self.database.security.unseal(execution.credential))
            if credential.execution_id != execution.id or credential.incarnation != execution.incarnation:
                raise GuestAccessDenied()
            scope = TypeAdapter(RunScope).validate_json(self.database.security.unseal(execution.scope))
            scope = replace(scope, guest=GuestBinding(execution.id, credential.incarnation, operation_id))
            await self.database.authorize_scope(scope, db=db)
            return scope

    async def authorize(self, db: AsyncSession, scope: RunScope) -> GuestOperation:
        """Shared live check, also called *inside* inference/effect admission."""
        binding = scope.guest
        if binding is None:
            raise GuestAccessDenied()
        execution = await db.get(GuestExecution, binding.execution_id)
        operation = await db.get(GuestOperation, binding.operation_id)
        run = await db.get(GuestRun, operation.run_id) if operation is not None else None
        session = await db.get(Session, scope.session_id)
        if (
            execution is None or operation is None or run is None
            or session is None or session.workspace_scope != scope.workspace_key
            or not session.workspace or json.loads(session.workspace) != json.loads(execution.workspace)
            or execution.turn_id != scope.turn_id or execution.session_id != scope.session_id
            or execution.incarnation != binding.incarnation or execution.retired_at is not None
            or execution.expires_at <= now() or execution.protocol != GUEST_PROTOCOL
            or run.execution_id != execution.id
            or TypeAdapter(RunScope).validate_json(self.database.security.unseal(execution.scope))
            != replace(scope, guest=None)
        ):
            raise GuestAccessDenied()
        return operation

    async def retire(self, scope: RunScope) -> WorkspaceRef:
        """Persist revocation before terminating the guest; no permission to restart."""
        if scope.guest is None:
            raise GuestAccessDenied()
        async with self.database.sessions.begin() as db:
            # Revocation is also valid after Stop. It cannot reopen authority.
            await db.execute(update(Session).where(Session.id == scope.session_id).values(status=Session.status))
            execution = await db.get(GuestExecution, scope.guest.execution_id)
            if (
                execution is None or execution.turn_id != scope.turn_id or execution.session_id != scope.session_id
                or execution.incarnation != scope.guest.incarnation
                or TypeAdapter(RunScope).validate_json(self.database.security.unseal(execution.scope))
                != replace(scope, guest=None)
            ):
                raise GuestAccessDenied()
            await db.execute(update(GuestExecution).where(
                GuestExecution.id == scope.guest.execution_id,
                GuestExecution.incarnation == scope.guest.incarnation,
            ).values(retired_at=now()))
            await db.execute(update(GuestNamespace).where(
                GuestNamespace.execution_id == scope.guest.execution_id,
                GuestNamespace.retired_at.is_(None),
            ).values(retired_at=now()))
            return TypeAdapter(WorkspaceRef).validate_json(execution.workspace)

    async def bind_model(self, scope: RunScope, fingerprint: str) -> str:
        """Bind one already-issued model operation to its materialized request.

        Callers fingerprint the actual server-built request; the original model,
        settings and scope are resolved on the server. This method issues no IDs.
        """
        async with self.database.sessions.begin() as db:
            await self.database.fence_scope(db, scope)
            return await self.model_identity(db, scope, fingerprint)

    async def model_identity(self, db: AsyncSession, scope: RunScope, fingerprint: str) -> str:
        """Called under the broker's existing admission fence and transaction."""
        if len(fingerprint) != 64 or any(char not in "0123456789abcdef" for char in fingerprint):
            raise GuestOperationConflict()
        operation = await self.authorize(db, scope)
        if operation.kind != "model" or operation.name != scope.model:
            raise GuestOperationConflict()
        if operation.fingerprint is not None:
            if operation.fingerprint != fingerprint:
                raise GuestOperationConflict()
        else:
            run = await db.get(GuestRun, operation.run_id)
            if run is None or run.head_id != operation.id:
                raise GuestOperationConflict()
            operation.fingerprint = fingerprint
        return f"guest/{scope.turn_id}/{operation.run_id}/{operation.id}"

    async def workspace_profile(self, scope: RunScope) -> WorkspaceProfile | None:
        async with self.database.sessions() as db:
            await self.database.authorize_scope(scope, db=db)
            assert scope.guest is not None
            execution = await db.get(GuestExecution, scope.guest.execution_id)
            assert execution is not None
            return GuestCredential.model_validate_json(self.database.security.unseal(execution.credential)).profile

    async def tool(self, scope: RunScope) -> tuple[GuestOperationRef, dict[str, Any]]:
        """Return recorded model-selected arguments, not guest-supplied arguments."""
        async with self.database.sessions.begin() as db:
            await self.database.fence_scope(db, scope)
            operation = await self.authorize(db, scope)
            if operation.kind not in {"tool", "helper"} or operation.arguments is None:
                raise GuestOperationConflict()
            arguments = json.loads(self.database.security.unseal(operation.arguments))
            if effect_fingerprint(operation.name, arguments) != operation.fingerprint:
                raise GuestOperationConflict()
            return operation_ref(operation), arguments

    async def selected_call(
        self, parent: RunScope, objects: ObjectStore, call_id: str, *, kind: Literal["tool", "helper"],
    ) -> tuple[RunScope, GuestOperationRef, GuestModelResult]:
        result = await self.result(parent, objects)
        call = next((item for item in result.calls if item.kind == kind and item.tool_call_id == call_id), None) if result else None
        if parent.guest is None or call is None or result is None:
            raise GuestOperationConflict()
        if await self.workspace_profile(parent) == ORDINARY_CHAT_PROFILE:
            # A guest must not reorder a side effect past an earlier SDK barrier.
            # The ordinary guest deliberately runs the whole batch in model order.
            ordered = MODEL_RESPONSE.validate_json(result.response).tool_calls
            prior = set()
            for item in ordered:
                if item.tool_call_id == call_id:
                    break
                prior.add(item.tool_call_id)
            else:
                raise GuestOperationConflict()
            if prior:
                async with self.database.sessions() as db:
                    incomplete = await db.scalar(select(GuestOperation.id).where(
                        GuestOperation.parent_id == parent.guest.operation_id, GuestOperation.slot.in_(prior),
                        GuestOperation.result_object.is_(None),
                    ).limit(1))
                    if incomplete is not None:
                        raise GuestOperationConflict()
        return replace(parent, guest=replace(parent.guest, operation_id=call.id)), call, result

    async def tool_result(self, scope: RunScope, objects: ObjectStore) -> GuestToolReceipt | None:
        async with self.database.sessions() as db:
            await self.database.authorize_scope(scope, db=db)
            operation = await self.authorize(db, scope)
            if operation.kind != "tool":
                raise GuestOperationConflict()
            ref, name, slot = operation.result_object, operation.name, operation.slot
        if ref is None:
            return None
        part = GuestToolReceipt.decode(await objects.get(ref), name, slot)
        await self.database.authorize_scope(scope)
        return part

    async def retain_tool_result(self, scope: RunScope, objects: ObjectStore, receipt: GuestToolReceipt) -> GuestToolReceipt:
        part = receipt.returned
        encoded = receipt.encode()
        if len(encoded) > MAX_CONTEXT_BYTES:
            raise GuestOperationConflict()
        reference = await objects.put(encoded)
        async with self.database.sessions.begin() as db:
            await self.database.fence_scope(db, scope)
            op = await self.authorize(db, scope)
            if op.kind != "tool" or (op.name, op.slot) != (part.tool_name, part.tool_call_id):
                raise GuestOperationConflict()
            # Concurrent reads may observe different bytes. The first durable
            # observation wins; retrieval and successors use exactly those bytes.
            if op.result_object is None:
                op.result_object = reference
            accepted, op_name, op_slot = op.result_object, op.name, op.slot
        result = receipt if accepted == reference else GuestToolReceipt.decode(await objects.get(accepted), op_name, op_slot)
        await self.database.authorize_scope(scope)
        return result

    async def model_input(self, scope: RunScope) -> tuple[list[ModelMessage], int]:
        """Build requests from accepted state, never a guest-proposed transcript."""
        async with self.database.sessions() as db:
            await self.database.authorize_scope(scope, db=db)
            operation = await self.authorize(db, scope)
            run = await db.get(GuestRun, operation.run_id)
            if operation.kind != "model" or operation.arguments is None or run is None:
                raise GuestOperationConflict()
            return ModelMessagesTypeAdapter.validate_json(
                self.database.security.unseal(operation.arguments),
            ), run.depth

    async def publish_model(
        self, scope: RunScope, objects: ObjectStore, response: ModelResponse,
    ) -> GuestModelResult:
        """Accept only a response obtained by the trusted model dispatcher.

        Late publication can retain already-admitted evidence after Stop.
        Retrieval/new dispatch still require current authority. The immutable
        object is written before its database reference is accepted.
        """
        if scope.guest is None:
            raise GuestAccessDenied()
        if any(isinstance(part, ToolCallPart) for part in response.parts) and response.finish_reason not in {
            "stop", "tool_call",
        }:
            # The broker's wire-response ledger retains this evidence. A
            # truncated/failed generation cannot issue new tool authority.
            raise GuestOperationConflict()
        response = replace(response, metadata={
            **(response.metadata or {}), "moyai_guest_operation": scope.guest.operation_id,
        })
        encoded = MODEL_RESPONSE.dump_json(response).decode()
        if len(encoded.encode()) > MAX_CONTEXT_BYTES:
            raise GuestOperationConflict()
        # Result retention is independent of the guest's connection/liveness.
        reference = await objects.put(encoded.encode())
        async with self.database.sessions.begin() as db:
            # Lock the same row as Stop/replacement without reopening authority.
            await db.execute(update(Session).where(Session.id == scope.session_id).values(status=Session.status))
            operation = await db.get(GuestOperation, scope.guest.operation_id)
            run = await db.get(GuestRun, operation.run_id) if operation else None
            execution = await db.get(GuestExecution, run.execution_id) if run else None
            if (
                operation is None or run is None or execution is None
                or execution.id != scope.guest.execution_id or execution.turn_id != scope.turn_id
                or execution.session_id != scope.session_id or operation.kind != "model"
                or operation.fingerprint is None
                or TypeAdapter(RunScope).validate_json(self.database.security.unseal(execution.scope))
                != replace(scope, guest=None)
            ):
                raise GuestOperationConflict()
            accepted_reference = operation.result_object
            if accepted_reference is None:
                calls = [part for part in response.parts if isinstance(part, ToolCallPart)]
                if len({part.tool_call_id for part in calls}) != len(calls) or any(
                    not part.tool_call_id or len(part.tool_call_id) > 250 or len(part.tool_name) > 250 for part in calls
                ):
                    raise GuestOperationConflict()
                operation.result_object = reference
                for part in calls:
                    arguments = part.args_as_dict()
                    db.add(GuestOperation(
                        id=new_id(), run_id=run.id, parent_id=operation.id, slot=part.tool_call_id,
                        kind="helper" if part.tool_name == "delegate_task" else "tool",
                        name=part.tool_name, arguments=self.database.security.seal(arguments),
                        fingerprint=effect_fingerprint(part.tool_name, arguments),
                    ))
                await db.flush()
            calls = [operation_ref(call) for call in await db.scalars(select(GuestOperation).where(
                GuestOperation.run_id == run.id, GuestOperation.parent_id == operation.id,
                GuestOperation.kind.in_(("tool", "helper")),
            ).order_by(GuestOperation.id))]
        if accepted_reference is not None and accepted_reference != reference:
            # Two brokers can decode the same retained wire response before
            # either publishes its typed result. The SDK assigns decode-time
            # timestamps; preserve the first accepted observation, comparing
            # every other SDK field before returning its original bytes.
            accepted_bytes = await objects.get(accepted_reference)
            accepted = MODEL_RESPONSE.validate_json(accepted_bytes)
            # Compare the same SDK wire representation on both sides: provider
            # metadata can contain datetimes that deserialize as JSON strings.
            candidate = MODEL_RESPONSE.validate_json(encoded)
            if replace(candidate, timestamp=accepted.timestamp) != accepted:
                raise GuestOperationConflict()
            encoded = accepted_bytes.decode()
        return GuestModelResult(response=encoded, calls=calls)

    async def result(self, scope: RunScope, objects: ObjectStore) -> GuestModelResult | None:
        async with self.database.sessions() as db:
            await self.database.authorize_scope(scope, db=db)
            operation = await self.authorize(db, scope)
            if operation.kind != "model":
                raise GuestOperationConflict()
            if operation.result_object is None:
                return None
            reference = operation.result_object
            calls = [operation_ref(call) for call in await db.scalars(select(GuestOperation).where(
                GuestOperation.run_id == operation.run_id, GuestOperation.parent_id == operation.id,
                GuestOperation.kind.in_(("tool", "helper")),
            ).order_by(GuestOperation.id))]
        response = MODEL_RESPONSE.validate_json(await objects.get(reference))
        return GuestModelResult(response=MODEL_RESPONSE.dump_json(response).decode(), calls=calls)

    async def call_receipts(self, calls: Sequence[GuestOperationRef], objects: ObjectStore) -> tuple[dict[str, str], dict[str, GuestToolReceipt]]:
        references: dict[str, str] = {}
        async with self.database.sessions() as db:
            for call in calls:
                row = await db.get(GuestOperation, call.id)
                if row is None or row.result_object is None:
                    raise GuestOperationConflict()
                references[call.id] = row.result_object
        returned = {}
        for call in calls:
            if call.tool_call_id is None:
                raise GuestOperationConflict()
            returned[call.tool_call_id] = GuestToolReceipt.decode(
                await objects.get(references[call.id]), call.name, call.tool_call_id,
            )
        return references, returned

    async def next_model(
        self, scope: RunScope, objects: ObjectStore, *,
        prepare_guidance: Callable[[str, str], Awaitable[SteeringInput]] | None = None,
    ) -> GuestOperationRef:
        """Issue one successor after every model-selected call has a saved result."""
        if scope.guest is None:
            raise GuestAccessDenied()
        # Read immutable objects outside the transaction. Recheck their exact
        # associations under the Stop/incarnation fence before accepting a head.
        result = await self.result(scope, objects)
        if result is None or not result.calls:
            raise GuestOperationConflict()
        messages, depth = await self.model_input(scope)
        references, returned = await self.call_receipts(result.calls, objects)
        response = MODEL_RESPONSE.validate_json(result.response)
        messages += [response, ModelRequest(
            parts=assemble_tool_parts(returned[call.tool_call_id] for call in response.tool_calls),
            instructions=messages[-1].instructions if isinstance(messages[-1], ModelRequest) else None,
        )]
        guidance = []
        if prepare_guidance is not None and depth == 0:
            async with self.database.sessions() as db:
                pending = list(await db.scalars(select(Turn.id).where(
                    Turn.parent_turn == scope.turn_id, Turn.status.in_(("steering", "signal_sent")),
                ).order_by(self.database.guidance_order().asc().nulls_first(), Turn.created_at, Turn.id)))
            for turn_id in pending:
                value = await prepare_guidance(scope.turn_id, turn_id)
                if value.turn_id != turn_id:
                    raise GuestOperationConflict()
                guidance.append(value)
        encoded = ModelMessagesTypeAdapter.dump_json(messages)
        if len(encoded) > MAX_CONTEXT_BYTES:
            raise GuestOperationConflict()
        async with self.database.sessions.begin() as db:
            await self.database.fence_scope(db, scope)
            previous = await self.authorize(db, scope)
            for identity, reference in references.items():
                call = await db.get(GuestOperation, identity)
                if call is None or call.parent_id != previous.id or call.result_object != reference:
                    raise GuestOperationConflict()
            existing = await self.successor(db, previous)
            if existing is not None:
                return operation_ref(existing)
            run = await db.get(GuestRun, previous.run_id)
            if run is None or run.head_id != previous.id:
                raise GuestOperationConflict()
            successor_id = new_id()
            for value in guidance:
                turn = await db.get(Turn, value.turn_id)
                if (turn is None or turn.parent_turn != scope.turn_id or turn.session_id != scope.session_id
                        or turn.actor_id != scope.actor_id or turn.model != scope.model
                        or turn.status not in ("steering", "signal_sent")):
                    raise GuestOperationConflict()
                messages.append(guidance_request(value, scope.turn_id))
                candidate = ModelMessagesTypeAdapter.dump_json(messages)
                if len(candidate) > MAX_CONTEXT_BYTES:
                    # Preserve this and later inputs as follow-ups; never acknowledge input we could not include.
                    break
                encoded = candidate
                self.database.mark_steering_accepted(turn, successor_id)
            return self.append_model(db, run, previous, identity=successor_id, name=scope.model, messages=encoded)

    async def helper(self, scope: RunScope) -> tuple[str, GuestOperationRef]:
        """Bind a synchronous child to a retained parent delegation, exactly once."""
        from .delegation_limits import MAX_DEPTH

        async with self.database.sessions.begin() as db:
            await self.database.fence_scope(db, scope)
            operation = await self.authorize(db, scope)
            if operation.kind != "helper" or operation.arguments is None:
                raise GuestOperationConflict()
            arguments = json.loads(self.database.security.unseal(operation.arguments))
            # The initial guest contract is self-delegation only. An arbitrary
            # agent/model/background choice is not authority for a second runtime.
            task = helper_task(arguments)
            parent = await db.get(GuestRun, operation.run_id)
            assert parent is not None  # authorize() verified this relationship.
            child = await db.scalar(select(GuestRun).where(
                GuestRun.execution_id == parent.execution_id, GuestRun.parent_operation_id == operation.id,
            ))
            if child is None:
                if parent.depth >= MAX_DEPTH:
                    raise GuestOperationConflict()
                selected_by = await db.get(GuestOperation, operation.parent_id)
                if selected_by is None or selected_by.kind != "model" or selected_by.arguments is None:
                    raise GuestOperationConflict()
                history = ModelMessagesTypeAdapter.validate_json(self.database.security.unseal(selected_by.arguments))
                owner = history_input_identity(history, scope.turn_id)
                await self.database.authorize_scope(scope, input_id=owner, db=db)
                prompt = identified_prompt(task, owner, scope.turn_id) if owner != scope.turn_id else task
                child = GuestRun(
                    id=new_id(), execution_id=parent.execution_id, parent_operation_id=operation.id,
                    depth=parent.depth + 1, head_id=new_id(),
                )
                db.add(child)
                await db.flush()
                db.add(GuestOperation(
                    id=child.head_id, run_id=child.id, slot="model", kind="model", name=scope.model,
                    arguments=self.database.security.seal(ModelMessagesTypeAdapter.dump_json([
                        ModelRequest(parts=[UserPromptPart(prompt)]),
                    ])),
                ))
                await db.flush()
            model = await db.scalar(select(GuestOperation).where(
                GuestOperation.run_id == child.id, GuestOperation.parent_id == "",
                GuestOperation.slot == "model", GuestOperation.kind == "model",
            ))
            assert model is not None
            return task, operation_ref(model)

    async def finish_helper(self, scope: RunScope, objects: ObjectStore) -> str:
        """Settle from a retained terminal model result, not guest-reported text."""
        response = terminal_response(await self.result(scope, objects))
        assert response.text is not None  # Validated by terminal_response.
        if scope.guest is None:
            raise GuestOperationConflict()
        async with self.database.sessions() as db:
            operation = await self.authorize(db, scope)
            run = await db.get(GuestRun, operation.run_id)
            if run is None or not run.parent_operation_id or run.head_id != operation.id:
                raise GuestOperationConflict()
            parent = await db.get(GuestOperation, run.parent_operation_id)
            if parent is None or parent.kind != "helper":
                raise GuestOperationConflict()
            parent_id = parent.id
            returned = ToolReturnPart(
                tool_name=parent.name, tool_call_id=parent.slot, content=response.text, timestamp=response.timestamp,
            )
        reference = await objects.put(TOOL_RESULT.dump_json(returned))
        async with self.database.sessions.begin() as db:
            await self.database.fence_scope(db, scope)
            parent = await db.get(GuestOperation, parent_id)
            if parent is None or parent.result_object not in (None, reference):
                raise GuestOperationConflict()
            parent.result_object = reference
        return response.text

    async def root_ready(self, scope: RunScope) -> bool:
        """Cheap hint for polling; only completed() can verify a terminal answer."""
        async with self.database.sessions() as db:
            await self.database.authorize_scope(scope, db=db)
            assert scope.guest is not None
            call = aliased(GuestOperation)
            batch = select(call.id).where(
                call.parent_id == GuestOperation.id, call.kind.in_(("tool", "helper")),
            )
            # A batch of settled tools may be waiting for a human. A normal
            # tool batch can also satisfy this hint briefly before it advances;
            # only the protected worker receipt and completed() may settle it.
            possible_terminal = ~batch.exists() | (
                batch.where(call.kind == "tool").exists()
                & ~batch.where(call.result_object.is_(None)).exists()
            )
            return await db.scalar(select(GuestOperation.id).join(
                GuestRun, GuestRun.head_id == GuestOperation.id,
            ).where(GuestRun.execution_id == scope.guest.execution_id, GuestRun.parent_operation_id == "",
                    GuestOperation.result_object.is_not(None), possible_terminal)) is not None

    async def completed(self, scope: RunScope, objects: ObjectStore) -> CompletedTurn:
        result = await self.result(scope, objects)
        if result is None or scope.guest is None:
            raise GuestOperationConflict()
        messages, _ = await self.model_input(scope)
        pending = None
        if result.calls:
            if await self.workspace_profile(scope) != ORDINARY_CHAT_PROFILE:
                raise GuestOperationConflict()
            response = MODEL_RESPONSE.validate_json(result.response)
            _, returned = await self.call_receipts(result.calls, objects)
            pending = DeferredToolRequests()
            settled = []
            for call in response.tool_calls:
                receipt = returned[call.tool_call_id]
                if receipt.deferred is None:
                    settled.append(receipt)
                    continue
                collection = pending.calls if receipt.deferred.disposition == 'external' else pending.approvals
                collection.append(call)
                if receipt.deferred.metadata is not None:
                    pending.metadata[call.tool_call_id] = receipt.deferred.metadata
            if not (pending.calls or pending.approvals):
                raise GuestOperationConflict()
            messages.append(response)
            if settled:
                messages.append(ModelRequest(parts=assemble_tool_parts(settled)))
        else:
            response = terminal_response(result)
            messages.append(response)
        async with self.database.sessions() as db:
            operation = await self.authorize(db, scope)
            run = await db.get(GuestRun, operation.run_id)
            if run is None or run.parent_operation_id or run.head_id != operation.id:
                raise GuestOperationConflict()
            execution = await db.get(GuestExecution, run.execution_id)
            assert execution is not None
            workspace = json.loads(execution.workspace)
            references = list(await db.scalars(select(GuestOperation.result_object).join(
                GuestRun, GuestRun.id == GuestOperation.run_id,
            ).where(
                GuestRun.execution_id == run.execution_id, GuestOperation.kind == "model",
                GuestOperation.result_object.is_not(None),
            )))
        usage = RunUsage()
        for reference in references:
            assert reference is not None
            usage.incr(MODEL_RESPONSE.validate_json(await objects.get(reference)).usage)
            usage.requests += 1
        conversation = Conversation(
            messages=messages, usage=usage, conversation_id=scope.conversation_id, deferred_tool_requests=pending,
        )
        return CompletedTurn(
            scope=scope, conversation=ConversationTypeAdapter.dump_json(conversation).decode(),
            output="" if pending else response.text or "", deferred=pending is not None,
            workspace=workspace, usage=TypeAdapter(RunUsage).dump_python(usage, mode="json"),
        )

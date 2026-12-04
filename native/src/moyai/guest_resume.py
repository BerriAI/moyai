"""Normalize saved human replies with the SDK, before a guest asks for its first model step."""
from __future__ import annotations

import json
from dataclasses import dataclass, replace
from typing import TYPE_CHECKING

from pydantic import TypeAdapter
from pydantic_ai import (
    Agent,
    Conversation,
    ConversationTypeAdapter,
    DeferredToolRequests,
    DeferredToolResults,
)
from pydantic_ai.messages import ModelMessage, ModelResponse, ToolCallPart
from pydantic_ai.models import Model
from pydantic_ai.tools import ToolApproved, ToolDefinition
from pydantic_ai.toolsets import ExternalToolset

from .continuations.product_continuation_errors import preparation_blocked
from .contracts import PreparedTurn
from .guest_contracts import GuestAccessDenied, GuestOperationConflict
from .guest_tool_receipts import GuestToolReceipt
from .images import hydrate_from_store, prompt_content
from .models import Turn

if TYPE_CHECKING:
    from .database import Database
    from .storage import ObjectStore


async def verify_resume(database: Database, objects: ObjectStore, resume: PreparedTurn) -> tuple[str, str]:
    """Rebuild the exact admitted input before accepting the launcher's copy.

    Return the immutable evidence observed so the launch transaction can recheck
    it after hydration. Object storage I/O never holds the session write fence.
    """
    async with database.sessions() as db:
        await database.authorize_scope(resume.scope, db=db)
        turn = await db.get(Turn, resume.scope.turn_id)
        if turn is None or not turn.preparation or not turn.deferred_results:
            raise GuestAccessDenied()
        seals = turn.preparation, turn.deferred_results
    recorded = TypeAdapter(PreparedTurn).validate_json(database.security.unseal(seals[0]))
    if recorded.deferred_results != json.loads(database.security.unseal(seals[1])):
        raise GuestAccessDenied()
    recorded.images = await database.input_images(recorded.scope.turn_id, session_id=recorded.scope.session_id)
    await hydrate_from_store(database, objects, recorded)
    # Placement is chosen after preparation. Existing workflows may narrow
    # web-question permissions on resume; they cannot grant new permissions.
    recorded.execution = resume.execution
    recorded.scope.bot_questions &= resume.scope.bot_questions
    recorded.scope.bot_account_requests &= resume.scope.bot_account_requests
    if recorded != resume:
        raise GuestAccessDenied()
    return seals


@dataclass(frozen=True)
class HumanDecisions:
    conversation: Conversation
    pending: DeferredToolRequests
    replies: DeferredToolResults
    approved: dict[str, ToolCallPart]

    @classmethod
    def load(cls, prepared: PreparedTurn) -> HumanDecisions:
        if not prepared.conversation or prepared.deferred_results is None:
            raise preparation_blocked('guest_input_unsupported')
        conversation = ConversationTypeAdapter.validate_json(prepared.conversation)
        pending = conversation.deferred_tool_requests
        replies = TypeAdapter(DeferredToolResults).validate_python(prepared.deferred_results)
        if (not pending or set(replies.calls) != {call.tool_call_id for call in pending.calls}
                or set(replies.approvals) != {call.tool_call_id for call in pending.approvals}):
            raise preparation_blocked('guest_input_unsupported')
        response = next((m for m in reversed(conversation.messages) if isinstance(m, ModelResponse)), None)
        if response is None:
            raise GuestOperationConflict()
        source = {call.tool_call_id: call for call in response.tool_calls}
        all_pending = [*pending.calls, *pending.approvals]
        if len(source) != len(response.tool_calls) or len({p.tool_call_id for p in all_pending}) != len(all_pending):
            raise GuestOperationConflict()
        for call in all_pending:
            original = source.get(call.tool_call_id)
            if original is None or (original.tool_name, original.args_as_dict()) != (call.tool_name, call.args_as_dict()):
                raise GuestOperationConflict()
        decisions = replies.to_tool_call_results()
        approved = {}
        for call in response.tool_calls:
            decision = decisions.get(call.tool_call_id)
            if isinstance(decision, ToolApproved):
                if call.tool_call_id not in replies.approvals or decision.override_args is not None:
                    # Edits need their own reviewed-argument identity. Never treat an
                    # arbitrary replacement payload as consent to the originally proposed call.
                    raise preparation_blocked('guest_input_unsupported')
                approved[call.tool_call_id] = call
        return cls(conversation, pending, replies, approved)


async def resolved_input(prepared: PreparedTurn, model: Model, *,
                         executed: dict[str, GuestToolReceipt] | None = None) -> list[ModelMessage]:
    """Apply only facts the human supplied or results of verified, already executed actions."""
    decisions = HumanDecisions.load(prepared)
    conversation, pending, replies = decisions.conversation, decisions.pending, decisions.replies
    executed = executed or {}
    if executed.keys() != decisions.approved.keys():
        raise preparation_blocked('guest_input_unsupported')
    replies = replace(replies, calls={**replies.calls, **{k: v.as_external_result() for k, v in executed.items()}},
                      approvals={k: v for k, v in replies.approvals.items() if k not in executed})
    # ExternalToolset has no callable implementations. Even a malformed history
    # cannot dispatch a connector, shell command, or other effect during admission.
    names = dict.fromkeys(call.tool_name for call in [*pending.calls, *pending.approvals])
    replay = Agent(model, toolsets=[ExternalToolset([ToolDefinition(name=name) for name in names])],
                   output_type=[str, DeferredToolRequests])
    async with replay.iter(prompt_content(prepared.prompt, prepared.images), conversation=conversation,
                           deferred_tool_results=replies, run_id=prepared.scope.root_run_id) as run:
        start = run.next_node
        if not Agent.is_user_prompt_node(start):
            raise preparation_blocked('guest_input_unsupported')
        resolve = await run.next(start)
        if not Agent.is_call_tools_node(resolve):
            raise preparation_blocked('guest_input_unsupported')
        request = await run.next(resolve)
        if not Agent.is_model_request_node(request):
            raise preparation_blocked('guest_input_unsupported')
        return [*run.all_messages(), request.request]

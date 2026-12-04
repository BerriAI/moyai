"""Normalize saved human replies with the SDK, before a guest asks for its first model step."""
from __future__ import annotations

from pydantic import TypeAdapter
from pydantic_ai import Agent, ConversationTypeAdapter, DeferredToolRequests, DeferredToolResults
from pydantic_ai.messages import ModelMessage
from pydantic_ai.models import Model
from pydantic_ai.tools import ToolApproved, ToolDefinition
from pydantic_ai.toolsets import ExternalToolset

from .continuations.product_continuation_errors import preparation_blocked
from .contracts import PreparedTurn
from .images import prompt_content


async def resolved_input(prepared: PreparedTurn, model: Model) -> list[ModelMessage]:
    """Apply facts the human already supplied, never execute a newly approved action here."""
    if not prepared.conversation or prepared.deferred_results is None:
        raise preparation_blocked('guest_input_unsupported')
    conversation = ConversationTypeAdapter.validate_json(prepared.conversation)
    pending = conversation.deferred_tool_requests
    replies = TypeAdapter(DeferredToolResults).validate_python(prepared.deferred_results)
    if (not pending or set(replies.calls) != {call.tool_call_id for call in pending.calls}
            or set(replies.approvals) != {call.tool_call_id for call in pending.approvals}
            or any(isinstance(result, ToolApproved) for result in replies.to_tool_call_results().values())):
        raise preparation_blocked('guest_input_unsupported')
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

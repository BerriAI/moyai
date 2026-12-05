"""Prepare a guest-requested provider call with the ordinary agent's SDK hooks.

The broker owns provider and account access. This adapter can execute exactly
one model node. Only the VM's graph may decide to run tools or ask for the
next admitted operation.
"""
from __future__ import annotations

from dataclasses import replace
from typing import TYPE_CHECKING

from pydantic_ai import Agent, RunContext
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.messages import ModelMessage, ModelResponse
from pydantic_ai.models import ModelRequestContext
from pydantic_ai.tools import ToolDefinition

from .contracts import RunScope
from .guest_agent_spec import INSTRUCTIONS, helper_definitions
from .guest_contracts import (
    ORDINARY_CHAT_PROFILE,
    WORKSPACE_READ_PROFILE,
    GuestOperationConflict,
    WorkspaceProfile,
)
from .guest_workspace_tools import GuestWorkspaceTools

if TYPE_CHECKING:
    from .runtime import Runtime


class GuestToolsForModel(AbstractCapability[RunScope]):
    """Intersect the ordinary agent's policy with the worker's executable surface."""

    def __init__(self, names: set[str] | None, helpers: list[ToolDefinition]):
        self.names = names
        self.offered: set[str] = set()
        self.helpers = {tool.name: tool for tool in helpers}

    async def before_model_request(self, ctx: RunContext[RunScope],
                                   request_context: ModelRequestContext) -> ModelRequestContext:
        # The SDK may add discovery tools after prepare_tools. Apply the intersection
        # to the actual outbound request, after ordinary capability preparation.
        params = request_context.model_request_parameters
        if self.names is None and (params.native_tools or params.output_tools):
            # An SDK upgrade must not silently move additional provider-side work outside admission.
            raise GuestOperationConflict()
        definitions = [self.helpers.get(tool.name, tool) for tool in params.function_tools
                       if tool.name in self.helpers or (tool.name != 'delegate_task' and
                       (self.names is None or tool.name in self.names))]
        self.offered.clear()
        self.offered.update(tool.name for tool in definitions)
        return replace(request_context, model_request_parameters=replace(
            params, function_tools=definitions, native_tools=[], output_tools=[],
        ))


async def request_workspace_model(
    runtime: Runtime, workspace: GuestWorkspaceTools, scope: RunScope, profile: WorkspaceProfile,
    messages: list[ModelMessage], *, depth: int, run_id: str,
) -> ModelResponse:
    model = runtime.models[scope.model]
    names = None if profile == ORDINARY_CHAT_PROFILE else {tool.name for tool in await workspace.definitions(scope, profile)}
    permitted = GuestToolsForModel(names, await helper_definitions(model, depth=depth + scope.delegation_depth))
    # The workspace permissions determine the native Coder definitions. Stop at
    # the returned model response, before the SDK can execute its proposed calls.
    ctx = await workspace.context(scope, read_only=profile == WORKSPACE_READ_PROFILE)
    async with runtime.agent.iter(None, message_history=messages, deps=scope, model=model,
                                  conversation_id=scope.conversation_id,
                                  run_id=scope.root_run_id if depth == 0 else run_id,
                                  instructions=INSTRUCTIONS, capabilities=[permitted], workspace=ctx.workspace) as run:
        initial = run.next_node
        if not Agent.is_user_prompt_node(initial):
            raise GuestOperationConflict()
        request = await run.next(initial)
        if not Agent.is_model_request_node(request):
            raise GuestOperationConflict()
        result = await run.next(request)
        if not Agent.is_call_tools_node(result):
            raise GuestOperationConflict()
        if any(call.tool_name not in permitted.offered for call in result.model_response.tool_calls):
            raise GuestOperationConflict()
        # The SDK stamps the local preparation run on its response. It isn't
        # the VM's graph identity and must not enter the retained history:
        # otherwise the next operation would try to resume this single node.
        return replace(result.model_response, run_id=None)

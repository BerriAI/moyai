"""Admit an SDK filesystem read against the session's recorded Lambda workspace."""

from __future__ import annotations

from dataclasses import replace
from typing import TYPE_CHECKING

from pydantic_ai import Agent, RunContext
from pydantic_ai.messages import RetryPromptPart, ToolCallPart, ToolReturnPart
from pydantic_ai.tools import ToolDefinition
from pydantic_ai.usage import RunUsage
from pydantic_ai.workspaces import ReadOnlyWorkspace, Workspace
from pydantic_ai_harness import Coder, FileSystem

from .contracts import RunScope
from .guest_contracts import GuestOperationConflict
from .guest_execution import MODEL_RESPONSE
from .remote_providers import backend

if TYPE_CHECKING:
    from .runtime import Runtime


class GuestWorkspaceReads:
    def __init__(self, runtime: Runtime):
        self.runtime = runtime
        # Inherit the installed Coder's file names, path policy and output limits.
        (files,) = (cap for cap in Coder().capabilities if isinstance(cap, FileSystem))
        self.tools = replace(files, read_only=True).get_toolset()

    async def context(self, scope: RunScope) -> RunContext[RunScope]:
        reference = await self.runtime.database.guests.workspace(scope)
        if reference.provider != "lambda":
            raise GuestOperationConflict()
        workspace = ReadOnlyWorkspace(Workspace(backend(self.runtime.settings, reference)))
        return RunContext(
            deps=scope, model=self.runtime.models[scope.model], usage=RunUsage(), workspace=workspace
        )

    async def definitions(self, scope: RunScope) -> list[ToolDefinition]:
        return [tool.tool_def for tool in (await self.tools.get_tools(await self.context(scope))).values()]

    async def execute(self, parent: RunScope, call_id: str) -> ToolReturnPart:
        guests, objects = self.runtime.database.guests, self.runtime.objects
        if not await guests.workspace_reads_enabled(parent):
            raise GuestOperationConflict()
        scope, _, parent_result = await guests.selected_call(parent, objects, call_id, kind="tool")
        cached = await guests.tool_result(scope, objects)
        if cached is not None:
            return cached
        operation, args = await guests.tool(scope)
        response = MODEL_RESPONSE.validate_json(parent_result.response)
        messages, _ = await guests.model_input(parent)
        ctx = await self.context(scope)
        if operation.name not in await self.tools.get_tools(ctx):
            raise GuestOperationConflict()
        call = ToolCallPart(operation.name, args, tool_call_id=call_id)
        # Resume exactly one model-selected tool with the ordinary agent's native
        # capability composition (authority, validation and event handlers). Never
        # advance its ModelRequestNode: the guest owns the next decision.
        async with self.runtime.agent.iter(
            None,
            message_history=[*messages, replace(response, parts=[call])],
            model=self.runtime.models[scope.model],
            deps=scope,
            run_id=operation.id,
            workspace=ctx.workspace,
        ) as run:
            initial = run.next_node
            if not Agent.is_user_prompt_node(initial):
                raise GuestOperationConflict()
            node = await run.next(initial)
            if not Agent.is_call_tools_node(node):
                raise GuestOperationConflict()
            successor = await run.next(node)
            if not Agent.is_model_request_node(successor) or len(successor.request.parts) != 1:
                raise GuestOperationConflict()
            part = successor.request.parts[0]
            if isinstance(part, RetryPromptPart):
                part = ToolReturnPart(
                    operation.name,
                    "Invalid arguments for this workspace read.",
                    tool_call_id=call_id,
                    outcome="failed",
                )
            if not isinstance(part, ToolReturnPart) or not isinstance(part.content, str):
                raise GuestOperationConflict()
        return await guests.retain_tool_result(scope, objects, replace(part, timestamp=response.timestamp))

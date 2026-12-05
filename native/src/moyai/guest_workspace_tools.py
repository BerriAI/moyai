"""Run the admitted Coder tool through the ordinary agent, on its recorded computer."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, replace
from typing import TYPE_CHECKING, Any

from pydantic_ai import Agent, DeferredToolRequests, RunContext, ToolsetTool, WrapperToolset
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.capabilities.abstract import WrapToolValidateHandler
from pydantic_ai.durable_exec._toolset import CallToolResult, unwrap_tool_call_result, wrap_tool_call_result
from pydantic_ai.exceptions import ApprovalRequired, CallDeferred, ToolFailed
from pydantic_ai.messages import (
    ModelMessage,
    ModelRequestPart,
    ModelResponse,
    RetryPromptPart,
    ToolCallPart,
    ToolReturnPart,
)
from pydantic_ai.tools import ToolDefinition
from pydantic_ai.toolsets import AbstractToolset, CombinedToolset
from pydantic_ai.usage import RunUsage
from pydantic_ai.workspaces import ReadOnlyWorkspace, Workspace
from pydantic_ai_harness import Coder, FileSystem, Shell

from .contracts import RunScope
from .effect_dispatch import dispatch_effect
from .effects import EffectReceipts, effect_fingerprint, requires_receipt
from .guest_contracts import (
    ORDINARY_CHAT_PROFILE,
    WORKSPACE_READ_PROFILE,
    WORKSPACE_TOOLS_PROFILE,
    GuestOperationConflict,
    GuestOperationRef,
    WorkspaceProfile,
)
from .guest_execution import MODEL_RESPONSE
from .guest_resume import HumanDecisions
from .guest_tool_receipts import GuestToolReceipt
from .input_identity import input_identity
from .remote_providers import backend

if TYPE_CHECKING:
    from .runtime import Runtime


@dataclass
class WorkspaceDispatch(WrapperToolset[RunScope]):
    """Fence the actual tool body after all ordinary validation and authority hooks."""

    runtime: Runtime
    sdk_result: bool

    async def call_tool(self, name: str, tool_args: dict[str, Any], ctx: RunContext[RunScope],
                        tool: ToolsetTool[RunScope]) -> Any:
        scope = ctx.deps
        op, raw = await self.runtime.database.guests.tool(scope)
        if op.name != name or op.tool_call_id != ctx.tool_call_id:
            raise GuestOperationConflict()
        # Revalidate the immutable *model* arguments with this exact SDK tool's
        # validator. Defaults/coercions are allowed; changed commands are not.
        expected = tool.args_validator.validate_python(raw, context=ctx.validation_context)
        if effect_fingerprint(name, expected) != effect_fingerprint(name, tool_args):
            raise GuestOperationConflict()
        receipts = EffectReceipts(self.runtime.database)
        ordinary_receipt = requires_receipt(tool.tool_def)
        if not ordinary_receipt:
            await receipts.reserve(scope, op.id, name, raw)
        async def execute() -> Any:
            invoke = self.wrapped.call_tool(name, tool_args, ctx, tool)
            if self.sdk_result:
                # Use the very same discriminated result and error codec as the
                # pinned SDK's Temporal tool activity (including ToolReturn media).
                return await wrap_tool_call_result(invoke)
            result = await invoke
            if not isinstance(result, str):
                raise GuestOperationConflict()
            return result

        result = await dispatch_effect(self.runtime.database, self.runtime.objects, scope, identity=op.id,
                                       name=name, args=raw, result_type=CallToolResult if self.sdk_result else str,
                                       execute=execute, input_id=input_identity(ctx))
        if self.sdk_result:
            # A deferred tool dispatched no approved action. Its typed outcome is
            # durable; do not leave the generic reservation blocking a later reply.
            try:
                result = unwrap_tool_call_result(result)
            except (ApprovalRequired, CallDeferred):
                if not ordinary_receipt:
                    await receipts.confirm(op.id)
                raise
        if not ordinary_receipt:
            await receipts.confirm(op.id)
        return result


class FenceWorkspaceMutation(AbstractCapability[RunScope]):
    def __init__(self, runtime: Runtime, *, sdk_result: bool = False):
        self.runtime = runtime
        self.sdk_result = sdk_result

    def get_wrapper_toolset(self, toolset: AbstractToolset[RunScope]) -> AbstractToolset[RunScope]:
        return WorkspaceDispatch(toolset, self.runtime, self.sdk_result)


class SelectedToolCall(AbstractCapability[RunScope]):
    """Project one SDK call without replacing the response used as its authority evidence."""

    _SKIPPED = 'This sibling belongs to a separate admitted operation.'

    def __init__(self, call_id: str):
        self.call_id = call_id

    async def wrap_tool_validate(self, ctx: RunContext[RunScope], *, call: ToolCallPart, tool_def: ToolDefinition,
                                 args: str | dict[str, Any], handler: WrapToolValidateHandler) -> dict[str, Any]:
        if call.tool_call_id != self.call_id:
            raise ToolFailed(self._SKIPPED)
        return await handler(args)

    def receipt(self, parts: Sequence[ModelRequestPart], name: str, siblings: set[str], *, unavailable: set[str]) -> GuestToolReceipt:
        selected: list[ModelRequestPart] = []
        for part in parts:
            if isinstance(part, ToolReturnPart) and part.tool_call_id in siblings:
                if part.outcome != 'failed' or part.content != self._SKIPPED:
                    raise GuestOperationConflict()
                siblings.remove(part.tool_call_id)
            elif isinstance(part, RetryPromptPart) and part.tool_call_id in siblings and part.tool_name in unavailable:
                # E.g. a writable sibling is absent from the read-only SDK toolset.
                # The SDK rejected it during name resolution, before our validation hook.
                siblings.remove(part.tool_call_id)
            else:
                selected.append(part)
        if siblings:
            raise GuestOperationConflict()
        return GuestToolReceipt.from_parts(selected, name, self.call_id)


class GuestWorkspaceTools:
    def __init__(self, runtime: Runtime):
        self.runtime = runtime
        coder = Coder[RunScope]()
        files, = (cap for cap in coder.capabilities if isinstance(cap, FileSystem))
        shell, = (cap for cap in coder.capabilities if isinstance(cap, Shell))
        self.reads = replace(files, read_only=True).get_toolset()
        self.all_tools = CombinedToolset([files.get_toolset(), shell.get_toolset()])

    def tools(self, profile: WorkspaceProfile | None) -> AbstractToolset[RunScope]:
        if profile == WORKSPACE_READ_PROFILE:
            return self.reads
        if profile == WORKSPACE_TOOLS_PROFILE:
            return self.all_tools
        raise GuestOperationConflict()

    async def context(self, scope: RunScope, *, read_only: bool) -> RunContext[RunScope]:
        reference = await self.runtime.database.guests.workspace(scope)
        if reference.provider != "lambda":
            raise GuestOperationConflict()
        workspace = Workspace(backend(self.runtime.settings, reference))
        return RunContext(deps=scope, model=self.runtime.models[scope.model], usage=RunUsage(),
                          workspace=ReadOnlyWorkspace(workspace) if read_only else workspace)

    async def definitions(self, scope: RunScope, profile: WorkspaceProfile) -> list[ToolDefinition]:
        ctx = await self.context(scope, read_only=profile == WORKSPACE_READ_PROFILE)
        return [tool.tool_def for tool in (await self.tools(profile).get_tools(ctx)).values()]

    async def execute(self, parent: RunScope, call_id: str) -> ToolReturnPart:
        guests, objects = self.runtime.database.guests, self.runtime.objects
        profile = await guests.workspace_profile(parent)
        scope, operation, parent_result = await guests.selected_call(parent, objects, call_id, kind="tool")
        response = MODEL_RESPONSE.validate_json(parent_result.response)
        messages, depth = await guests.model_input(parent)
        receipt = await self.project(scope, operation, response, messages, depth, profile)
        return receipt.worker_ack()

    async def project(self, scope: RunScope, operation: GuestOperationRef, response: ModelResponse,
                      messages: list[ModelMessage], depth: int, profile: WorkspaceProfile | None, *,
                      decisions: HumanDecisions | None = None) -> GuestToolReceipt:
        guests, objects = self.runtime.database.guests, self.runtime.objects
        call_id = operation.tool_call_id
        if not call_id:
            raise GuestOperationConflict()
        cached = await guests.tool_result(scope, objects)
        if cached is not None:
            return cached
        ordinary = profile == ORDINARY_CHAT_PROFILE
        tools = None if ordinary else self.tools(profile)
        ctx = await self.context(scope, read_only=True)
        is_read = operation.name in await self.reads.get_tools(ctx)
        if not is_read:
            if not ordinary and profile != WORKSPACE_TOOLS_PROFILE:
                raise GuestOperationConflict()
            ctx = await self.context(scope, read_only=False)
            if tools is not None and operation.name not in await tools.get_tools(ctx):
                raise GuestOperationConflict()
        selection = SelectedToolCall(call_id)
        siblings = {call.tool_call_id for call in response.tool_calls if call.tool_call_id != call_id}
        run_id = scope.root_run_id if depth == 0 else operation.run_id
        # Resume only the model-selected tool, never a coordinator model step.
        async with self.runtime.agent.iter(
            None, message_history=decisions.conversation.messages if decisions else [*messages, response],
            deferred_tool_results=decisions.replies if decisions else None,
            model=self.runtime.models[scope.model], deps=scope, run_id=run_id,
            conversation_id=scope.conversation_id,
            workspace=ctx.workspace, capabilities=[selection] if is_read else [selection, FenceWorkspaceMutation(self.runtime, sdk_result=ordinary)],
        ) as run:
            initial = run.next_node
            if not Agent.is_user_prompt_node(initial):
                raise GuestOperationConflict()
            node = await run.next(initial)
            if not Agent.is_call_tools_node(node):
                raise GuestOperationConflict()
            if decisions is not None:
                # The SDK's public deferred node has already matched all human
                # replies to the original response. Dispatch this approval only;
                # the other calls have their own immutable operations or results.
                selected = decisions.approved.get(call_id)
                if not ordinary or selected is None or selected.tool_name != operation.name or not node.tool_call_results:
                    raise GuestOperationConflict()
                node.tool_call_results = {key: value if key == call_id else 'skip'
                                          for key, value in node.tool_call_results.items()}
                siblings.clear()
            # The native policy hooks consult ctx.messages, which must retain every
            # sibling call. Select the node's work without rewriting that history.
            successor = await run.next(node)
            if Agent.is_model_request_node(successor):
                manager = run.ctx.deps.tool_manager
                unavailable = {p.tool_name for p in response.tool_calls if manager.get_tool_def(p.tool_name) is None}
                receipt = selection.receipt(successor.request.parts, operation.name, siblings, unavailable=unavailable)
            elif ordinary and depth == 0 and run.result and isinstance(run.result.output, DeferredToolRequests):
                selected, = (call for call in response.tool_calls if call.tool_call_id == call_id)
                receipt = GuestToolReceipt.waiting(run.result.output, selected, response.timestamp)
            else:
                raise GuestOperationConflict()
        return await guests.retain_tool_result(scope, objects, receipt.observed_at(response.timestamp))

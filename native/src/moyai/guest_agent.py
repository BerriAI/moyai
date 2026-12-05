"""Minimal guest agent using public Harness and Temporal interfaces.

This module deliberately has no application Runtime, RunScope, database,
ObjectStore, cloud client or gateway credential. The broker reconstructs every
model request from its accepted state; guest messages cannot mint authority.
"""

from __future__ import annotations

from contextvars import ContextVar
from dataclasses import dataclass, replace
from datetime import timedelta
from functools import cached_property
from typing import Any

import httpx2 as httpx
from pydantic import BaseModel, TypeAdapter
from pydantic_ai import Agent, DeferredToolRequests, RunContext
from pydantic_ai.capabilities import AbstractCapability, durable_operation
from pydantic_ai.capabilities.abstract import WrapRunHandler, WrapToolExecuteHandler
from pydantic_ai.durable_exec.temporal import TemporalDurability
from pydantic_ai.exceptions import ApprovalRequired, CallDeferred, ToolFailed
from pydantic_ai.messages import ModelMessage, ModelResponse, ToolCallPart, ToolReturnPart
from pydantic_ai.models import Model, ModelRequestParameters
from pydantic_ai.run import AgentRunResult
from pydantic_ai.settings import ModelSettings
from pydantic_ai.tools import ToolDefinition
from pydantic_ai.toolsets import AbstractToolset, FunctionToolset
from temporalio import activity
from temporalio.common import RetryPolicy
from temporalio.exceptions import ApplicationError

from .guest_agent_spec import AGENT_NAME, INSTRUCTIONS, helper_task, task_helpers
from .guest_contracts import (
    GUEST_ROUTE_PREFIX,
    ORDINARY_CHAT_PROFILE,
    GuestHelperResult,
    GuestHelperStart,
    GuestModelResult,
    GuestOperationRef,
    GuestToolCallInput,
    GuestToolResult,
    WorkspaceProfile,
)

_CHILD: ContextVar[str | None] = ContextVar("moyai_guest_child", default=None)
_INITIAL_OPERATION = "x-moyai-guest-initial-operation"
_agent: Agent[GuestRunInput, str | DeferredToolRequests] | None = None


@dataclass(frozen=True)
class GuestRunInput:
    initial_operation_id: str
    run_id: str
    prompt: str
    profile: WorkspaceProfile | None = None
    approved_calls: tuple[str, ...] = ()


def response_operation(response: ModelResponse) -> str:
    operation = (response.metadata or {}).get("moyai_guest_operation")
    if not isinstance(operation, str):
        raise ApplicationError("The broker response has no admitted operation.", non_retryable=True)
    return operation


class GuestClient:
    def __init__(self, url: str, execution_id: str, token: str, *, client: httpx.AsyncClient):
        self.url = url.rstrip("/") + f"{GUEST_ROUTE_PREFIX}/{execution_id}"
        self.token = token
        self.client = client

    async def post[Result: BaseModel](
        self, operation: str, action: str, result: type[Result], *, body: BaseModel | None = None,
    ) -> Result:
        response = await self.client.post(
            f"{self.url}/{operation}/{action}", headers={"Authorization": f"Bearer {self.token}"},
            json=body.model_dump(mode="json") if body is not None else None,
        )
        if response.status_code in {401, 403, 409}:
            raise ApplicationError(
                "The broker refused this guest operation.", type="MoyaiGuestOperationRefused", non_retryable=True,
            )
        response.raise_for_status()
        return result.model_validate_json(response.content)


class GuestInputActivities:
    """These activities run on the session VM, under its scoped broker credential."""

    def __init__(self, client: GuestClient):
        self.client = client

    @activity.defn(name='moyai_guest_approved_tool_v1')
    async def execute(self, root: str, call_id: str) -> None:
        await self.client.post(root, 'approved-tool', GuestOperationRef, body=GuestToolCallInput(tool_call_id=call_id))

    @activity.defn(name='moyai_guest_resolved_input_v1')
    async def finish(self, root: str) -> str:
        return (await self.client.post(root, 'resolved-input', GuestOperationRef)).id


class GuestModel(Model):
    def __init__(self, client: GuestClient, *, profile: WorkspaceProfile | None = None):
        super().__init__()
        self.workspace_profile = profile
        self.client = client

    @property
    def model_name(self) -> str:
        return "moyai-guest-broker"

    @property
    def system(self) -> str:
        return "moyai"

    async def request(
        self, messages: list[ModelMessage], model_settings: ModelSettings | None,
        model_request_parameters: ModelRequestParameters,
    ) -> ModelResponse:
        initial = ((model_settings or {}).get("extra_headers") or {}).get(_INITIAL_OPERATION)
        if not isinstance(initial, str):
            raise ApplicationError("The guest run has no admitted root.", non_retryable=True)
        previous = next((item for item in reversed(messages) if isinstance(item, ModelResponse)), None)
        operation = initial
        if previous is not None:
            operation = (await self.client.post(
                response_operation(previous), "next", GuestOperationRef,
            )).id
        result = await self.client.post(operation, "model", GuestModelResult)
        response = TypeAdapter(ModelResponse).validate_json(result.response)
        if self.workspace_profile:
            # Only the broker speaks to the model. The local SDK graph needs a
            # callable reference, never a copy of the broker's trusted handlers.
            response = replace(response, parts=[
                replace(part, tool_name="perform_workspace_tool", args={})
                if isinstance(part, ToolCallPart) and part.tool_name != "delegate_task" else part
                for part in response.parts
            ])
        return response


class GuestAuthority(AbstractCapability[GuestRunInput]):
    id = "moyai_guest_authority"

    def __init__(self, client: GuestClient):
        self.client = client

    def get_model_settings(self):
        def selected(ctx: RunContext[GuestRunInput]) -> ModelSettings:
            initial = (ctx.metadata or {}).get(_INITIAL_OPERATION)
            if not isinstance(initial, str):
                raise ApplicationError("The guest run has no admitted lineage.", non_retryable=True)
            return ModelSettings(extra_headers={_INITIAL_OPERATION: initial})
        return selected

    @durable_operation("helper")
    async def helper(self, parent_operation: str, tool_call_id: str) -> GuestHelperStart:
        return await self.client.post(
            parent_operation, "helper", GuestHelperStart, body=GuestToolCallInput(tool_call_id=tool_call_id),
        )

    @durable_operation("finish_helper")
    async def finish_helper(self, operation: str) -> GuestHelperResult:
        return await self.client.post(operation, "helper-result", GuestHelperResult)

    async def wrap_tool_execute(
        self, ctx: RunContext[GuestRunInput], *, call: ToolCallPart, tool_def: ToolDefinition,
        args: dict[str, Any], handler: WrapToolExecuteHandler,
    ) -> Any:
        if call.tool_name != "delegate_task":
            raise ApplicationError("This guest protocol does not support that tool.", non_retryable=True)
        response = next((item for item in reversed(ctx.messages) if isinstance(item, ModelResponse)), None)
        if response is None:
            raise ApplicationError("The helper has no parent response.", non_retryable=True)
        child = await self.helper(response_operation(response), call.tool_call_id)
        if helper_task(args) != child.task:
            raise ApplicationError("The helper differs from its admitted task.", non_retryable=True)
        token = _CHILD.set(child.operation.id)
        try:
            return await handler(args)
        finally:
            _CHILD.reset(token)

    async def wrap_run(
        self, ctx: RunContext[GuestRunInput], *, handler: WrapRunHandler,
    ) -> AgentRunResult[Any]:
        child_operation = _CHILD.get()
        result = await handler()
        if child_operation is not None:
            settled = await self.finish_helper(response_operation(result.response))
            if result.output != settled.output:
                raise ApplicationError("The helper differs from its retained result.", non_retryable=True)
        return result


class WorkspaceGuestAuthority(GuestAuthority):
    @durable_operation("workspace_tool")
    async def execute(self, operation: str, call_id: str) -> GuestToolResult:
        return await self.client.post(operation, "workspace-tool", GuestToolResult,
                                      body=GuestToolCallInput(tool_call_id=call_id))

    @cached_property
    def workspace_toolset(self) -> AbstractToolset[GuestRunInput]:
        async def perform_workspace_tool(ctx: RunContext[GuestRunInput]) -> str:
            response = next((m for m in reversed(ctx.messages) if isinstance(m, ModelResponse)), None)
            if response is None or not ctx.tool_call_id:
                raise ApplicationError("The workspace tool has no parent response.", non_retryable=True)
            value = await self.execute(response_operation(response), ctx.tool_call_id)
            part = TypeAdapter(ToolReturnPart).validate_json(value.result)
            if part.tool_call_id != ctx.tool_call_id or not isinstance(part.content, str):
                raise ApplicationError("The workspace tool has no matching receipt.", non_retryable=True)
            waiting = (part.metadata or {}).get('moyai_guest_waiting')
            if waiting == 'external':
                raise CallDeferred()
            if waiting == 'approval':
                raise ApprovalRequired()
            if part.outcome != "success":
                raise ToolFailed(part.content)
            return part.content

        return FunctionToolset(tools=[perform_workspace_tool], id="moyai_guest_workspace").with_metadata(temporal=False)

    def get_toolset(self) -> AbstractToolset[GuestRunInput]:
        return self.workspace_toolset

    async def prepare_tools(self, ctx: RunContext[GuestRunInput], tool_defs: list[ToolDefinition]) -> list[ToolDefinition]:
        if ctx.deps.profile == ORDINARY_CHAT_PROFILE:
            # The proxy represents tools with different SDK scheduling policies.
            # Executing in model order preserves all original sequential barriers.
            return [replace(tool, sequential=True) for tool in tool_defs]
        return tool_defs

    async def wrap_tool_execute(self, ctx: RunContext[GuestRunInput], *, call: ToolCallPart,
                                tool_def: ToolDefinition, args: dict[str, Any], handler: WrapToolExecuteHandler) -> Any:
        if call.tool_name == "perform_workspace_tool":
            return await handler(args)
        return await super().wrap_tool_execute(ctx, call=call, tool_def=tool_def, args=args, handler=handler)


def make_guest_agent(client: GuestClient, *, profile: WorkspaceProfile | None = None) -> Agent[GuestRunInput, str | DeferredToolRequests]:
    model = GuestModel(client, profile=profile)
    return Agent(
        model, name=AGENT_NAME, deps_type=GuestRunInput, instructions=INSTRUCTIONS,
        output_type=[str, DeferredToolRequests],
        metadata=lambda ctx: {_INITIAL_OPERATION: _CHILD.get() or ctx.deps.initial_operation_id},
        capabilities=[
            WorkspaceGuestAuthority(client) if profile else GuestAuthority(client), task_helpers(),
            TemporalDurability(
                activity_config={
                    "start_to_close_timeout": timedelta(minutes=10),
                    "schedule_to_close_timeout": timedelta(minutes=12),
                    "heartbeat_timeout": timedelta(seconds=30),
                    "retry_policy": RetryPolicy(maximum_attempts=3),
                },
            ),
        ],
    )


def configure_guest_agent(agent: Agent[GuestRunInput, str | DeferredToolRequests]) -> None:
    """Install this process's one agent, following the trusted worker pattern.

    Temporal reimports the workflow module inside its sandbox. The explicitly
    passed-through composition module retains the configured agent; a mutable
    workflow class attribute is only used by the SDK for activity registration.
    """
    global _agent
    _agent = agent


def current_guest_agent() -> Agent[GuestRunInput, str | DeferredToolRequests]:
    if _agent is None:
        raise RuntimeError("Configure the guest agent before starting its worker.")
    return _agent

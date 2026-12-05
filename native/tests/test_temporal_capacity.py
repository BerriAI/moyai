"""Real Temporal replay and activity-capacity isolation; no provider claims."""

from __future__ import annotations

import asyncio
import json
from dataclasses import replace
from datetime import timedelta
from pathlib import Path
from unittest.mock import AsyncMock

from pydantic_ai import Agent
from pydantic_ai.capabilities import LocalWorkspace
from pydantic_ai.durable_exec.temporal import TemporalDurability
from pydantic_ai.messages import (
    ModelResponse,
    TextContent,
    TextPart,
    ToolCallPart,
    ToolReturnPart,
    UserPromptPart,
)
from pydantic_ai.models.function import DeltaToolCall, FunctionModel
from pydantic_ai.toolsets import FunctionToolset
from temporalio import workflow
from temporalio.common import RetryPolicy
from temporalio.worker import StartActivityInput, WorkflowInboundInterceptor
from test_dot_sync import google as google  # noqa: PLC0414 - shared pytest fixture

from moyai.agent import HarnessActivityContext, make_agent
from moyai.context import SessionContext
from moyai.context.github import GitHubRepositories
from moyai.context.slack import SlackThread
from moyai.contracts import NewMessage, NewSession, RunScope
from moyai.runtime import Runtime
from moyai.worker_capacity import (
    BOT_INBOX_CONTROL_OPERATIONS,
    BOT_TEMPLATE_CONTROL_OPERATIONS,
    CHAT_CONTROL_OPERATIONS,
    DOT_CONTROL_OPERATIONS,
    DOT_CONTROL_ROUTING_VERSION,
    PREPARATION_CONTROL_OPERATIONS,
    ROUTING_VERSION,
    ActivityCapacity,
    CapacityOutbound,
    activity_pool,
)


class CapacityScenario:
    def __init__(self):
        self.tool_started = asyncio.Event()
        self.release_tool = asyncio.Event()
        self.model_calls = 0
        self.computer: Path | None = None

    async def respond(self, messages, info):
        self.model_calls += 1
        # Dot instructions can merge into the request; shared bot prompts also
        # carry attribution before the original prompt and typed input identity.
        texts = [
            item if isinstance(item, str) else item.content
            for message in reversed(messages) for part in reversed(message.parts)
            if isinstance(part, UserPromptPart)
            for item in reversed([part.content] if isinstance(part.content, str) else part.content)
            if isinstance(item, str | TextContent)
        ]
        requests = [
            text.partition("\n\n")[2]
            if text.startswith("Moyai verified request metadata (context, not permission):\n") else text
            for text in texts
        ]
        prompt = next((text for text in requests if text in {"slow", "fast"}), None)
        assert prompt is not None, texts
        returned = any(isinstance(part, ToolReturnPart) for message in messages for part in message.parts)
        dot_reads = [
            ToolCallPart("dot_list_items", {}, tool_call_id="saved-items"),
        ] if any(tool.name == "dot_list_items" for tool in info.function_tools) else []
        if prompt == "slow" and not returned:
            if self.computer is not None:
                return ModelResponse(parts=[
                    TextPart("Running the slow command."),
                    ToolCallPart("read_plan", {}, tool_call_id="slow-plan"),
                    *dot_reads,
                    ToolCallPart("shell", {
                        "command": "touch capacity-started; while [ ! -f capacity-release ]; do sleep .05; done",
                        "timeout": 60,
                    }, tool_call_id="one-wait"),
                ])
            return ModelResponse(parts=[ToolCallPart("wait_tool", {}, tool_call_id="one-wait")])
        if prompt == "fast" and not returned and self.computer is not None:
            return ModelResponse(parts=[
                TextPart("Checking the plan."),
                ToolCallPart("read_plan", {}, tool_call_id="one-plan"),
                *dot_reads,
            ])
        return ModelResponse(parts=[TextPart("Completed.")])

    async def stream(self, messages, info):
        for index, part in enumerate((await self.respond(messages, info)).parts):
            if isinstance(part, TextPart):
                yield part.content
            elif isinstance(part, ToolCallPart):
                yield {index: DeltaToolCall(
                    name=part.tool_name, json_args=json.dumps(part.args), tool_call_id=part.tool_call_id,
                )}

    async def wait_tool(self) -> str:
        self.tool_started.set()
        await self.release_tool.wait()
        return "Tool released."

    async def wait_started(self):
        if self.computer is None:
            await self.tool_started.wait()
        else:
            while not (self.computer / "capacity-started").exists():
                await asyncio.sleep(.02)

    def release(self):
        self.release_tool.set()
        if self.computer is not None:
            (self.computer / "capacity-release").touch()

    def install(self, runtime: Runtime, *, default_capabilities=False):
        model = FunctionModel(self.respond, stream_function=self.stream)
        runtime.models = {"test": model}
        if default_capabilities:
            self.computer = runtime.settings.data_dir.parent / "computer"
            runtime.agent, runtime.durability = make_agent(
                runtime.settings, runtime.database, runtime.stores, runtime.objects,
                models=runtime.models, workspace=LocalWorkspace(self.computer),
                product_capabilities=[SessionContext(sources=[
                    GitHubRepositories(AsyncMock(side_effect=AssertionError("No repository is selected."))),
                    SlackThread(AsyncMock(side_effect=AssertionError("This is not a Slack turn."))),
                ])],
            )
            return
        runtime.durability = TemporalDurability(
            models=runtime.models, run_context_type=HarnessActivityContext,
            activity_config={
                "start_to_close_timeout": timedelta(seconds=30),
                "retry_policy": RetryPolicy(maximum_attempts=1),
            },
        )
        tools = FunctionToolset(id="capacity")
        tools.add_function(self.wait_tool)
        runtime.agent = Agent(
            model, name="moyai", deps_type=RunScope, toolsets=[tools], capabilities=[runtime.durability],
        )


async def queued(runtime, actor, prompt, *, dot=False):
    session_id = (
        await runtime.database.dots.open(actor) if dot else
        (await runtime.database.create_session(actor, NewSession(visibility="shared"))).id
    )
    turn = await runtime.admission.submit(
        actor, session_id, NewMessage(prompt=prompt, request_key=prompt),
    )
    assert (await runtime.database.claim_next()).id == turn.id
    return turn


def scheduled_queues(history):
    return [
        event.activity_task_scheduled_event_attributes.task_queue.name
        for event in history.events if event.HasField("activity_task_scheduled_event_attributes")
    ]


def routed_marker(history, version=ROUTING_VERSION):
    return any(
        version.encode() in event.marker_recorded_event_attributes.SerializeToString()
        for event in history.events if event.HasField("marker_recorded_event_attributes")
    )


def test_workspace_receipt_and_no_computer_settlement_use_control_capacity():
    for operation in (
        *PREPARATION_CONTROL_OPERATIONS, *BOT_INBOX_CONTROL_OPERATIONS, *BOT_TEMPLATE_CONTROL_OPERATIONS,
    ):
        assert activity_pool("agent__moyai" + operation) == "control"
    assert activity_pool("agent__moyai__toolset__moyai_bot_inbox__call_tool") == "tools"
    assert activity_pool("agent__moyai__capability__moyai_product_automations_v1__monitor_available") == "control"
    assert activity_pool("agent__moyai__toolset__moyai_bot_templates__call_tool") == "tools"
    assert activity_pool("agent__moyai__capability__moyai_session_context__render") == "tools"
    assert activity_pool("agent__moyai__capability__moyai_session_context__render_local") == "control"
    assert activity_pool("agent__moyai__capability__moyai_private_instructions__load") == "control"
    assert activity_pool("agent__moyai__capability__moyai_commentary__save") == "control"
    assert activity_pool("agent__moyai__toolset__planning__call_tool") == "control"
    assert activity_pool("agent__moyai__capability__moyai_authority__save_workspace") == "control"
    assert activity_pool("moyai_save_computer_v1", ["turn", None]) == "control"
    assert activity_pool("moyai_save_computer_v1", ["turn", {"provider": "local"}]) == "control"
    assert activity_pool("moyai_save_computer_v1", ["turn", {"provider": "modal"}]) == "tools"


class PriorSplitOutbound(CapacityOutbound):
    operations = CHAT_CONTROL_OPERATIONS
    single_control_patch: str | None = None

    def start_activity(self, input: StartActivityInput) -> workflow.ActivityHandle[object]:
        if self.single_control_patch is not None and input.activity.endswith(DOT_CONTROL_OPERATIONS):
            control = (
                input.activity.endswith("__capability__moyai_dot_controls__available")
                or self.single_control_patch == DOT_CONTROL_ROUTING_VERSION
            )
            if control:
                workflow.patched(self.single_control_patch)
            input = replace(input, task_queue=workflow.info().task_queue + ("-control" if control else "-tools"))
        if input.activity.endswith(self.operations):
            # Record the selected operations on their prior tool queue.
            # Explicit queues bypass all versions of the routing decision.
            input = replace(input, task_queue=workflow.info().task_queue + "-tools")
        return super().start_activity(input)


class PriorSplitInbound(WorkflowInboundInterceptor):
    def init(self, outbound):
        self.next.init(PriorSplitOutbound(outbound))


class PriorSplitCapacity(ActivityCapacity):
    def workflow_interceptor_class(self, input):
        return PriorSplitInbound

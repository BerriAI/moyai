"""Real Temporal replay and activity-capacity isolation; no provider claims."""

from __future__ import annotations

import asyncio
import json
from dataclasses import replace
from datetime import timedelta
from pathlib import Path
from unittest.mock import AsyncMock

import pytest
from pydantic_ai import Agent
from pydantic_ai.capabilities import LocalWorkspace
from pydantic_ai.durable_exec.temporal import PydanticAIPlugin, TemporalDurability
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
from temporalio.api.enums.v1 import PendingActivityState
from temporalio.client import Client
from temporalio.common import RetryPolicy
from temporalio.runtime import Runtime as TemporalRuntime
from temporalio.runtime import TelemetryConfig
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Replayer, StartActivityInput, Worker, WorkflowInboundInterceptor
from test_dot_sync import google as google  # noqa: PLC0414 - shared pytest fixture
from test_dot_sync import later, seeded

from moyai.activities import ACTIVITIES
from moyai.agent import HarnessActivityContext, make_agent
from moyai.bot_contracts import BotCreate
from moyai.context import SessionContext
from moyai.context.github import GitHubRepositories
from moyai.context.session import LOCAL_CONTEXT_VERSION
from moyai.context.slack import SlackThread
from moyai.contracts import NewMessage, NewSession, RunScope
from moyai.execution import ExecutionAuthority
from moyai.preferences.settings_runtime import SETTINGS_ACTIVITIES, SETTINGS_WORKFLOWS
from moyai.product_drain import drain_checkpoint
from moyai.runtime import Runtime, configure
from moyai.storage import encrypted_converter
from moyai.worker import make_worker
from moyai.worker_capacity import (
    BOT_INBOX_CONTROL_OPERATIONS,
    BOT_INBOX_CONTROL_ROUTING_VERSION,
    BOT_TEMPLATE_CONTROL_OPERATIONS,
    BOT_TEMPLATE_CONTROL_ROUTING_VERSION,
    CHAT_CONTROL_OPERATIONS,
    CHAT_CONTROL_ROUTING_VERSION,
    DOT_CONTROL_OPERATIONS,
    DOT_CONTROL_ROUTING_VERSION,
    PREPARATION_CONTROL_OPERATIONS,
    PREPARATION_CONTROL_ROUTING_VERSION,
    ROUTING_VERSION,
    ActivityCapacity,
    CapacityOutbound,
    activity_pool,
)
from moyai.workflow import TurnWorkflow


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


@pytest.mark.parametrize("default_capabilities", [False, True, "bot"])
async def test_blocked_tool_cannot_consume_model_or_control_capacity_and_new_history_replays(
    runtime, actor, default_capabilities,
):
    scenario = CapacityScenario()
    scenario.install(runtime, default_capabilities=default_capabilities)
    runtime.settings.temporal_worker_activities = 1
    runtime.settings.temporal_workflow_cache_size = 0
    slow = await queued(runtime, actor, "slow")
    if default_capabilities == "bot":
        created = await runtime.database.bots.create(actor, BotCreate(
            name="Capacity bot", instructions="Answer the user's request.", request_key="capacity-bot",
        ))
        fast = await runtime.database.bot_execution.submit(
            actor, created.bot.id, NewMessage(prompt="fast", request_key="fast"),
        )
        assert (await runtime.database.claim_next()).id == fast.id
    else:
        fast = await queued(runtime, actor, "fast", dot=default_capabilities)
    converter = encrypted_converter(runtime.security, runtime.objects)
    async with await WorkflowEnvironment.start_local(
        plugins=[PydanticAIPlugin()], data_converter=converter,
    ) as environment:
        runtime.client = environment.client
        pools = make_worker(runtime)
        assert len(pools.workers) == 4
        for worker in pools.workers:
            assert worker.config().get("max_concurrent_activities") == 1
            assert worker.config().get("max_cached_workflows") == 0
        async with pools:
            slow_handle = await runtime.client.start_workflow(
                TurnWorkflow.run, slow.id, id=slow.workflow_id, task_queue=runtime.settings.temporal_queue,
            )
            try:
                await asyncio.wait_for(scenario.wait_started(), 15)
                fast_handle = await runtime.client.start_workflow(
                    TurnWorkflow.run, fast.id, id=fast.workflow_id, task_queue=runtime.settings.temporal_queue,
                )
                try:
                    # Replaying every task without a workflow cache can exceed
                    # ten seconds on CI. Assert the held tool is still running
                    # below so this deadline is not the isolation guarantee.
                    result = await asyncio.wait_for(fast_handle.result(), 30)
                except TimeoutError as error:
                    pending = await fast_handle.fetch_history()
                    scheduled = [
                        (event.activity_task_scheduled_event_attributes.activity_type.name,
                         event.activity_task_scheduled_event_attributes.task_queue.name)
                        for event in pending.events if event.HasField("activity_task_scheduled_event_attributes")
                    ]
                    raise AssertionError(f"Fast turn blocked after scheduling: {scheduled}") from error
                assert result["status"] == "completed"
                assert not scenario.release_tool.is_set()
                pending = (await slow_handle.describe()).raw_description.pending_activities
                toolset = "shell" if default_capabilities else "capacity"
                assert any(
                    item.activity_type.name == f"agent__moyai__toolset__{toolset}__call_tool"
                    and item.state == PendingActivityState.PENDING_ACTIVITY_STATE_STARTED
                    for item in pending
                )
                if default_capabilities:
                    fast_history = await fast_handle.fetch_history()
                    scheduled = {
                        event.activity_task_scheduled_event_attributes.activity_type.name:
                        event.activity_task_scheduled_event_attributes.task_queue.name
                        for event in fast_history.events
                        if event.HasField("activity_task_scheduled_event_attributes")
                    }
                    for name in (
                        "agent__moyai__capability__planning__read_plan",
                        "agent__moyai__capability__moyai_authority__check",
                        "agent__moyai__capability__memory__load_snapshot",
                        "agent__moyai__capability__moyai_private_instructions__load",
                        "agent__moyai__capability__moyai_dot_instructions__load",
                        "agent__moyai__capability__moyai_commentary__save",
                        "agent__moyai__toolset__planning__call_tool",
                        "agent__moyai__capability__moyai_dot_controls__available",
                        "agent__moyai__capability__moyai_bot_inbox__available",
                        "agent__moyai__capability__moyai_bot_templates__draft",
                        "agent__moyai__capability__moyai_session_context__render_local",
                    ):
                        assert scheduled[name] == runtime.settings.temporal_queue + "-control"
                    assert routed_marker(fast_history, LOCAL_CONTEXT_VERSION)
                    if default_capabilities == "bot":
                        assert scheduled["agent__moyai__capability__moyai_bot_instructions__load"] == runtime.settings.temporal_queue + "-control"
                        assert routed_marker(fast_history, PREPARATION_CONTROL_ROUTING_VERSION)
                    else:
                        assert scheduled["agent__moyai__toolset__moyai_dot_controls__call_tool"] == runtime.settings.temporal_queue + "-control"
                    assert routed_marker(fast_history, DOT_CONTROL_ROUTING_VERSION)
                    assert routed_marker(fast_history, BOT_INBOX_CONTROL_ROUTING_VERSION)
                    assert routed_marker(fast_history, BOT_TEMPLATE_CONTROL_ROUTING_VERSION)
            finally:
                scenario.release()
            assert (await asyncio.wait_for(slow_handle.result(), 15))["status"] == "completed"
            history = await slow_handle.fetch_history()
        assert set(scheduled_queues(history)) == {
            f"{runtime.settings.temporal_queue}-{pool}" for pool in ("model", "tools", "control")
        }
        assert routed_marker(history)
        if default_capabilities:
            assert routed_marker(history, CHAT_CONTROL_ROUTING_VERSION)
            assert routed_marker(history, DOT_CONTROL_ROUTING_VERSION)
        calls = scenario.model_calls
        await Replayer(
            workflows=[TurnWorkflow], plugins=[PydanticAIPlugin()], data_converter=converter,
            interceptors=[ActivityCapacity()],
        ).replay_workflow(history)
        assert scenario.model_calls == calls
        assert not pools.is_running


async def test_blocked_gmail_probe_uses_tool_capacity_without_blocking_chat_and_replays(runtime, actor, google):
    scenario = CapacityScenario()
    scenario.install(runtime, default_capabilities=True)
    runtime.settings.temporal_worker_activities = 1
    runtime.settings.temporal_workflow_cache_size = 0
    # This independent shared chat cannot change the owner's private-context
    # fingerprint when either its prompt or its eventual answer is persisted.
    fast = await queued(runtime, actor, "fast")
    setup = await seeded(runtime, actor, google)
    prepared = await later(runtime, actor, setup)
    started, release = asyncio.Event(), asyncio.Event()
    probe, recent = google

    async def blocked_probe(*args, **kwargs):
        started.set()
        await release.wait()
        return probe.return_value

    probe.side_effect = blocked_probe
    converter = encrypted_converter(runtime.security, runtime.objects)
    async with await WorkflowEnvironment.start_local(
        plugins=[PydanticAIPlugin()], data_converter=converter,
    ) as environment:
        runtime.client = environment.client
        async with make_worker(runtime):
            sync_handle = await runtime.client.start_workflow(
                TurnWorkflow.run, prepared.scope.turn_id, id=f"sync-{prepared.scope.turn_id}",
                task_queue=runtime.settings.temporal_queue,
            )
            try:
                await asyncio.wait_for(started.wait(), 15)
                pending = await sync_handle.fetch_history()
                queues = [
                    event.activity_task_scheduled_event_attributes.task_queue.name
                    for event in pending.events if event.HasField("activity_task_scheduled_event_attributes")
                    and event.activity_task_scheduled_event_attributes.activity_type.name == "moyai_dot_sync_input_v4"
                ]
                assert queues == [runtime.settings.temporal_queue + "-tools"]
                fast_handle = await runtime.client.start_workflow(
                    TurnWorkflow.run, fast.id, id=fast.workflow_id, task_queue=runtime.settings.temporal_queue,
                )
                assert (await asyncio.wait_for(fast_handle.result(), 10))["status"] == "completed"
                assert not release.is_set()
                calls = scenario.model_calls
                assert calls > 0
                await Replayer(
                    workflows=[TurnWorkflow], plugins=[PydanticAIPlugin()], data_converter=converter,
                    interceptors=[ActivityCapacity()],
                ).replay_workflow(pending)
                assert scenario.model_calls == calls and probe.await_count == 2
            finally:
                release.set()
            assert (await asyncio.wait_for(sync_handle.result(), 15))["status"] == "completed"
            history = await sync_handle.fetch_history()
        await Replayer(
            workflows=[TurnWorkflow], plugins=[PydanticAIPlugin()], data_converter=converter,
            interceptors=[ActivityCapacity()],
        ).replay_workflow(history)
        assert scenario.model_calls == calls and probe.await_count == 2 and recent.await_count == 1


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


@pytest.mark.parametrize("patch", [PREPARATION_CONTROL_ROUTING_VERSION, DOT_CONTROL_ROUTING_VERSION])
async def test_histories_with_either_prior_dot_availability_patch_replay(runtime, actor, monkeypatch, patch):
    monkeypatch.setattr(PriorSplitOutbound, "operations", ())
    monkeypatch.setattr(PriorSplitOutbound, "single_control_patch", patch)
    scenario = CapacityScenario()
    scenario.install(runtime, default_capabilities=True)
    turn = await queued(runtime, actor, "slow", dot=True)
    converter = encrypted_converter(runtime.security, runtime.objects)
    async with await WorkflowEnvironment.start_local(
        plugins=[PydanticAIPlugin()], data_converter=converter,
    ) as environment:
        runtime.client = environment.client
        with monkeypatch.context() as prior:
            prior.setattr("moyai.worker.ActivityCapacity", PriorSplitCapacity)
            pools = make_worker(runtime)
        async with pools:
            handle = await runtime.client.start_workflow(
                TurnWorkflow.run, turn.id, id=turn.workflow_id, task_queue=runtime.settings.temporal_queue,
            )
            try:
                await asyncio.wait_for(scenario.wait_started(), 15)
                pending = await handle.fetch_history()
            finally:
                scenario.release()
            assert (await asyncio.wait_for(handle.result(), 15))["status"] == "completed"
            completed = await handle.fetch_history()
        calls = scenario.model_calls
        for history in (pending, completed):
            assert routed_marker(history, PREPARATION_CONTROL_ROUTING_VERSION) is (
                patch == PREPARATION_CONTROL_ROUTING_VERSION
            )
            assert routed_marker(history, DOT_CONTROL_ROUTING_VERSION) is (patch == DOT_CONTROL_ROUTING_VERSION)
            await Replayer(
                workflows=[TurnWorkflow], plugins=[PydanticAIPlugin()], data_converter=converter,
                interceptors=[ActivityCapacity()],
            ).replay_workflow(history)
        assert scenario.model_calls == calls


@pytest.mark.parametrize("operations,has_control_marker,has_dot_marker", [
    (CHAT_CONTROL_OPERATIONS, False, True),
    (("__capability__moyai_dot_instructions__load",), True, True),
    (DOT_CONTROL_OPERATIONS, True, False),
    (BOT_INBOX_CONTROL_OPERATIONS, True, True),
    (BOT_TEMPLATE_CONTROL_OPERATIONS, True, True),
])
async def test_existing_split_chat_control_history_replays_before_and_after_completion(
    runtime, actor, monkeypatch, operations, has_control_marker, has_dot_marker,
):
    monkeypatch.setattr(PriorSplitOutbound, "operations", operations)
    scenario = CapacityScenario()
    scenario.install(runtime, default_capabilities=True)
    runtime.settings.temporal_workflow_cache_size = 0
    turn = await queued(runtime, actor, "slow", dot=True)
    converter = encrypted_converter(runtime.security, runtime.objects)
    async with await WorkflowEnvironment.start_local(
        plugins=[PydanticAIPlugin()], data_converter=converter,
    ) as environment:
        runtime.client = environment.client
        with monkeypatch.context() as legacy:
            legacy.setattr("moyai.worker.ActivityCapacity", PriorSplitCapacity)
            pools = make_worker(runtime)
        async with pools:
            handle = await runtime.client.start_workflow(
                TurnWorkflow.run, turn.id, id=turn.workflow_id, task_queue=runtime.settings.temporal_queue,
            )
            try:
                await asyncio.wait_for(scenario.wait_started(), 15)
                pending = await handle.fetch_history()
                calls = scenario.model_calls
                await Replayer(
                    workflows=[TurnWorkflow], plugins=[PydanticAIPlugin()], data_converter=converter,
                    interceptors=[ActivityCapacity()],
                ).replay_workflow(pending)
                assert scenario.model_calls == calls
            finally:
                scenario.release()
            assert (await asyncio.wait_for(handle.result(), 15))["status"] == "completed"
            completed = await handle.fetch_history()
        for history in (pending, completed):
            control_queues = {
                event.activity_task_scheduled_event_attributes.activity_type.name:
                event.activity_task_scheduled_event_attributes.task_queue.name
                for event in history.events if event.HasField("activity_task_scheduled_event_attributes")
                and event.activity_task_scheduled_event_attributes.activity_type.name.endswith(operations)
            }
            assert control_queues == {
                "agent__moyai" + operation: runtime.settings.temporal_queue + "-tools"
                for operation in operations
            }
            assert routed_marker(history)
            assert routed_marker(history, CHAT_CONTROL_ROUTING_VERSION) is has_control_marker
            assert routed_marker(history, DOT_CONTROL_ROUTING_VERSION) is has_dot_marker
            assert routed_marker(history, BOT_INBOX_CONTROL_ROUTING_VERSION) is (
                operations != BOT_INBOX_CONTROL_OPERATIONS
            )
            assert routed_marker(history, BOT_TEMPLATE_CONTROL_ROUTING_VERSION) is (
                operations != BOT_TEMPLATE_CONTROL_OPERATIONS
            )
        calls = scenario.model_calls
        await Replayer(
            workflows=[TurnWorkflow], plugins=[PydanticAIPlugin()], data_converter=converter,
            interceptors=[ActivityCapacity()],
        ).replay_workflow(completed)
        assert scenario.model_calls == calls


async def test_existing_session_context_history_replays_before_and_after_completion(runtime, actor, monkeypatch):
    scenario = CapacityScenario()
    scenario.install(runtime, default_capabilities=True)
    runtime.settings.temporal_workflow_cache_size = 0
    turn = await queued(runtime, actor, "slow", dot=True)
    converter = encrypted_converter(runtime.security, runtime.objects)
    async with await WorkflowEnvironment.start_local(
        plugins=[PydanticAIPlugin()], data_converter=converter,
    ) as environment:
        runtime.client = environment.client
        with monkeypatch.context() as prior:
            # The previous capability always called the original render activity.
            prior.setattr(SessionContext, "get_instructions", lambda self: self.render_sources)
            async with make_worker(runtime):
                handle = await runtime.client.start_workflow(
                    TurnWorkflow.run, turn.id, id=turn.workflow_id, task_queue=runtime.settings.temporal_queue,
                )
                try:
                    await asyncio.wait_for(scenario.wait_started(), 15)
                    pending = await handle.fetch_history()
                finally:
                    scenario.release()
                assert (await asyncio.wait_for(handle.result(), 15))["status"] == "completed"
                completed = await handle.fetch_history()
        calls = scenario.model_calls
        for history in (pending, completed):
            assert not routed_marker(history, LOCAL_CONTEXT_VERSION)
            assert any(
                event.HasField("activity_task_scheduled_event_attributes")
                and event.activity_task_scheduled_event_attributes.activity_type.name.endswith(
                    "__moyai_session_context__render",
                )
                and event.activity_task_scheduled_event_attributes.task_queue.name.endswith("-tools")
                for event in history.events
            )
            await Replayer(
                workflows=[TurnWorkflow], plugins=[PydanticAIPlugin()], data_converter=converter,
                interceptors=[ActivityCapacity()],
            ).replay_workflow(history)
        assert scenario.model_calls == calls


async def test_existing_unsplit_native_history_replays_with_versioned_routing(runtime, actor):
    scenario = CapacityScenario()
    scenario.install(runtime)
    turn = await queued(runtime, actor, "slow")
    converter = encrypted_converter(runtime.security, runtime.objects)
    async with await WorkflowEnvironment.start_local(
        plugins=[PydanticAIPlugin()], data_converter=converter,
    ) as environment:
        runtime.client = environment.client
        configure(runtime)
        TurnWorkflow.__pydantic_ai_agents__ = [runtime.agent]
        # Exact 3ae6c5d worker/TurnWorkflow routing: no outbound interceptor,
        # one queue for SDK activities and application activities.
        async with Worker(
            runtime.client, task_queue=runtime.settings.temporal_queue,
            workflows=[TurnWorkflow, *SETTINGS_WORKFLOWS],
            activities=[*ACTIVITIES, drain_checkpoint, *SETTINGS_ACTIVITIES],
            interceptors=[ExecutionAuthority(runtime.database)],
            max_concurrent_activities=32, max_concurrent_workflow_tasks=16,
        ):
            handle = await runtime.client.start_workflow(
                TurnWorkflow.run, turn.id, id=turn.workflow_id, task_queue=runtime.settings.temporal_queue,
            )
            try:
                await asyncio.wait_for(scenario.tool_started.wait(), 15)
                pending_history = await handle.fetch_history()
                calls = scenario.model_calls
                await Replayer(
                    workflows=[TurnWorkflow], plugins=[PydanticAIPlugin()], data_converter=converter,
                    interceptors=[ActivityCapacity()],
                ).replay_workflow(pending_history)
                assert scenario.model_calls == calls
            finally:
                scenario.release()
            assert (await asyncio.wait_for(handle.result(), 15))["status"] == "completed"
            history = await handle.fetch_history()
        assert set(scheduled_queues(history)) == {runtime.settings.temporal_queue}
        assert not routed_marker(history)
        calls = scenario.model_calls
        await Replayer(
            workflows=[TurnWorkflow], plugins=[PydanticAIPlugin()], data_converter=converter,
            interceptors=[ActivityCapacity()],
        ).replay_workflow(history)
        assert scenario.model_calls == calls


@pytest.mark.parametrize("shutdown_seconds", [0, 240])
async def test_split_workers_register_one_owner_before_polling_and_all_become_ready(runtime, shutdown_seconds):
    runtime.settings.worker_shutdown_seconds = shutdown_seconds
    async with await WorkflowEnvironment.start_local(plugins=[PydanticAIPlugin()]) as environment:
        runtime.client = environment.client
        pools = make_worker(runtime)
        allowances = [
            worker.config().get("graceful_shutdown_timeout", timedelta()).total_seconds()
            for worker in pools.workers
        ]
        assert allowances == [shutdown_seconds] * len(pools.workers)
        assert all(value > 0 for value in allowances) if shutdown_seconds else not any(allowances)

        async def register():
            assert not any(worker.is_running for worker in pools.workers)

        pools.register = AsyncMock(side_effect=register)
        async with pools:
            async with asyncio.timeout(5):
                while not pools.is_running:
                    await asyncio.sleep(.01)
            pools.register.assert_awaited_once()
        assert not pools.is_running


async def test_replacement_polls_while_old_worker_finishes_one_model_activity(runtime, actor):
    scenario = CapacityScenario()
    started, release = asyncio.Event(), asyncio.Event()

    async def held_model(messages, info):
        scenario.model_calls += 1
        started.set()
        await release.wait()
        return ModelResponse(parts=[TextPart("Completed without replay.")])

    scenario.respond = held_model
    scenario.install(runtime)
    runtime.settings.worker_shutdown_seconds = 4
    turn = await queued(runtime, actor, "draining model")
    converter = encrypted_converter(runtime.security, runtime.objects)
    async with await WorkflowEnvironment.start_local(
        plugins=[PydanticAIPlugin()], data_converter=converter,
    ) as environment:
        runtime.client = environment.client
        old = make_worker(runtime)
        async with old:
            handle = await runtime.client.start_workflow(
                TurnWorkflow.run, turn.id, id=turn.workflow_id, task_queue=runtime.settings.temporal_queue,
            )
            await asyncio.wait_for(started.wait(), 15)
            closing = None
            try:
                # Separate SDK runtimes model separate worker processes; one
                # runtime rejects duplicate pollers for the same queue.
                runtime.client = await Client.connect(
                    environment.client.service_client.config.target_host,
                    namespace=environment.client.namespace, data_converter=converter,
                    plugins=[PydanticAIPlugin()],
                    runtime=TemporalRuntime(telemetry=TelemetryConfig()),
                )
                replacement = make_worker(runtime)
                async with replacement:
                    async with asyncio.timeout(5):
                        while not replacement.is_running:
                            await asyncio.sleep(.01)
                    closing = asyncio.create_task(old.shutdown())
                    # This exceeds the former one-second per-pool slice while
                    # remaining inside the configured four-second shared grace.
                    await asyncio.sleep(1.5)
                    assert not closing.done() and scenario.model_calls == 1
                    release.set()
                    result = await asyncio.wait_for(handle.result(), 15)
                    assert result["status"] == "completed"
                    await asyncio.wait_for(closing, 10)
                    assert scenario.model_calls == 1
            finally:
                release.set()
                if closing is not None:
                    await asyncio.gather(closing, return_exceptions=True)
                runtime.client = environment.client


async def test_repeated_cancellation_retires_all_real_temporal_pollers(runtime):
    async with await WorkflowEnvironment.start_local(plugins=[PydanticAIPlugin()]) as environment:
        runtime.client = environment.client
        pools = make_worker(runtime)
        ready = asyncio.Event()
        released = []

        async def lifetime():
            try:
                async with pools:
                    async with asyncio.timeout(5):
                        while not pools.is_running:
                            await asyncio.sleep(.01)
                    ready.set()
                    await asyncio.Event().wait()
            finally:
                released.append(tuple(worker.is_running for worker in pools.workers))

        task = asyncio.create_task(lifetime())
        await asyncio.wait_for(ready.wait(), 5)
        for _ in range(5):
            task.cancel()
            await asyncio.sleep(0)
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, 10)
        assert released == [(False, False, False, False)]

"""Occurrence-scoped completion through the actual canonical PostgreSQL writer."""

import asyncio
from dataclasses import replace
from uuid import uuid4

import pytest
import test_bot_automation_tools as tools_fixtures
import test_bot_automations as bots
import test_product_automations as fixtures
from pydantic_ai import Agent, Conversation, RunContext, RunUsage
from pydantic_ai.exceptions import ToolFailed
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart
from pydantic_ai.models.function import FunctionModel
from sqlalchemy import func, select

from moyai.automations.product_automation_models import ProductAutomationOperation as Operation
from moyai.automations.product_automation_tools import COMPLETE_MONITOR, capability, toolset
from moyai.automations.product_automations import Mutation, native_schedule_id
from moyai.bot_contracts import BotControl
from moyai.effects import EffectReceipts, PendingEffectError, effect_id
from moyai.models import Effect

pytestmark = fixtures.pytestmark
product_database = fixtures.product_database
admitted_product = fixtures.admitted_product
automations = fixtures.automations


async def monitor_context(ctx, *, manual=False, personal=False):
    if personal:
        bot = None
        saved, binding = await fixtures.activate(ctx)
    else:
        bot, saved, binding = await bots.bot_schedule(ctx)
    occurrence = (
        await ctx.service.run_now(ctx.grant, saved["id"], Mutation(
            revision=saved["revision"], request_key="manual-monitor-check",
        )) if manual else await fixtures.occurrence(ctx, saved, binding)
    )
    assert (await ctx.product.database.claim_next()).id == occurrence["turn_id"]
    prepared = await ctx.product.database.admission.prepare(occurrence["turn_id"])
    run = RunContext(
        deps=prepared.scope, model=FunctionModel(lambda *_: ModelResponse(parts=[TextPart("Done")])),
        usage=RunUsage(), run_id=prepared.scope.root_run_id, tool_call_id=uuid4().hex,
    )
    return bot, saved, binding, prepared, run


async def complete(ctx, run):
    tools = toolset(ctx.service)
    selected = (await tools.get_tools(run))[COMPLETE_MONITOR]
    call = ToolCallPart(COMPLETE_MONITOR, {}, tool_call_id=run.tool_call_id)
    receipt = effect_id(run, call)
    await EffectReceipts(ctx.product.database).reserve(run.deps, receipt, COMPLETE_MONITOR, call.args)
    return await tools.call_tool(COMPLETE_MONITOR, {}, run, selected), receipt


async def test_scheduled_monitor_retires_once_and_keeps_history_on_concurrent_replay(automations):
    ctx = automations
    _, saved, binding, _, run = await monitor_context(ctx)
    another = replace(run, tool_call_id=uuid4().hex)
    attempts = await asyncio.gather(complete(ctx, run), complete(ctx, another), return_exceptions=True)
    assert sum(isinstance(result, PendingEffectError) for result in attempts) == 1
    (first, receipt), = [result for result in attempts if isinstance(result, tuple)]
    replay, second = await complete(ctx, replace(run, tool_call_id=uuid4().hex))
    assert first == replay
    assert first["outcome"] == "completed" and first["revision"] == saved["revision"] + 1
    async with ctx.product.database.sessions() as db:
        assert (await db.get(Effect, receipt)).state == "confirmed"
        assert (await db.get(Effect, second)).state == "confirmed"
        assert await db.scalar(select(func.count()).select_from(Operation).where(
            Operation.operation_scope.startswith("bot-monitor:"),
        )) == 1
    assert (await ctx.service.reconcile(saved["id"]))["status"] == "ready"
    assert native_schedule_id(saved["id"], "default") not in ctx.remote.schedules
    assert (await fixtures.occurrence(ctx, saved, binding))["status"] == "skipped"
    assert len((await ctx.service.history(ctx.grant, saved["id"]))["history"]) == 2
    assert (await ctx.service.preview(ctx.grant, saved["id"]))["native"]["state"] == "deleted"


@pytest.mark.parametrize("action", ["pause", "enable", "retire"])
async def test_owner_changes_fence_an_earlier_monitor(automations, action):
    ctx = automations
    _, saved, _, _, run = await monitor_context(ctx)
    changed = await ctx.service.mutate(ctx.grant, action, saved["id"], Mutation(
        revision=saved["revision"], request_key="owner-changes-monitor",
    ))
    with pytest.raises(ToolFailed, match="refused before dispatch"):
        await complete(ctx, run)
    current = await ctx.service.preview(ctx.grant, saved["id"])
    assert current["revision"] == changed["revision"]
    assert current["native"]["state"] == changed["native_state"]
    async with ctx.product.database.sessions() as db:
        assert (await db.scalar(select(Effect))).state == "not_dispatched"


@pytest.mark.parametrize("source", ["manual", "personal", "human", "delegated", "slack", "sibling"])
async def test_completion_is_unavailable_outside_its_scheduled_bot_source(automations, source):
    ctx = automations
    if source == "human":
        _, _, run = await tools_fixtures.bot_context(ctx)
    else:
        _, _, _, _, run = await monitor_context(ctx, manual=source == "manual", personal=source == "personal")
        if source == "delegated":
            run = replace(run, deps=replace(run.deps, delegation_generated=True))
        elif source in {"slack", "sibling"}:
            changed = {"audience": "slack:other"} if source == "slack" else {"bot_id": str(uuid4())}
            run = replace(run, deps=replace(run.deps, bot=replace(run.deps.bot, **changed)))
    assert not await capability(ctx.service).monitor_available(run.deps, run.run_id)
    expected = PermissionError if source in {"slack", "sibling"} else ToolFailed
    with pytest.raises(expected):
        await complete(ctx, run)


async def test_revoked_bot_authority_cannot_replay_completion(automations):
    ctx = automations
    bot, saved, _, _, run = await monitor_context(ctx)
    first, _ = await complete(ctx, run)
    await ctx.product.database.bots.control(ctx.product.actor, bot.id, BotControl(revision=1, action="pause"))
    with pytest.raises(PermissionError, match="lifecycle changed"):
        await complete(ctx, replace(run, tool_call_id=uuid4().hex))
    assert (await ctx.service.preview(ctx.grant, saved["id"]))["revision"] == first["revision"]


async def test_persisted_child_cannot_complete_its_parent_monitor(automations):
    from moyai.delegation import DelegationService

    ctx = automations
    _, saved, _, _, parent = await monitor_context(ctx)
    child = await DelegationService(ctx.product.database).start(parent.deps, "child", "Read the release status.")
    turn = await ctx.product.database.claim_next()
    prepared = await ctx.product.database.admission.prepare(turn.id)
    assert prepared.scope.session_id == child["session_id"]
    run = replace(parent, deps=prepared.scope, run_id=prepared.scope.root_run_id, tool_call_id=uuid4().hex)
    assert not await capability(ctx.service).monitor_available(run.deps, run.run_id)
    with pytest.raises(ToolFailed, match="refused before dispatch"):
        await complete(ctx, run)
    assert (await ctx.service.preview(ctx.grant, saved["id"]))["native"]["state"] == "active"


async def test_owner_edit_after_completion_cannot_be_retired_again_by_replay(automations):
    from moyai.automations.product_automations import Migration

    ctx = automations
    _, saved, _, _, run = await monitor_context(ctx)
    first, _ = await complete(ctx, run)
    changed = await ctx.service.mutate(ctx.grant, "migrate", saved["id"], Migration(
        revision=first["revision"], request_key="owner-reactivates-monitor", activate=True,
    ))
    with pytest.raises(ToolFailed, match="refused before dispatch"):
        await complete(ctx, replace(run, tool_call_id=uuid4().hex))
    current = await ctx.service.preview(ctx.grant, saved["id"])
    assert current["revision"] == changed["revision"] and current["native"]["state"] == "active"


async def test_completion_commit_survives_scheduler_unavailability(automations):
    ctx = automations
    _, saved, _, _, run = await monitor_context(ctx)
    original = ctx.service.connect

    async def offline():
        raise OSError("isolated scheduler outage")

    ctx.service.connect = offline
    result, _ = await complete(ctx, run)
    assert result["native_state"] == "deleted" and result["sync_state"] == "pending"
    ctx.service.connect = original
    await ctx.service.dispatch_pending()
    assert (await ctx.service.reconcile(saved["id"]))["status"] == "ready"
    assert native_schedule_id(saved["id"], "default") not in ctx.remote.schedules


async def test_sdk_offers_completion_only_to_monitor_without_general_management_approval(automations):
    ctx = automations
    _, saved, _, prepared, run = await monitor_context(ctx)

    def respond(messages, info):
        assert COMPLETE_MONITOR in {tool.name for tool in info.function_tools}
        if any(isinstance(part, ToolReturnPart) for message in messages for part in message.parts):
            return ModelResponse(parts=[TextPart("Monitor completed.")])
        return ModelResponse(parts=[ToolCallPart(COMPLETE_MONITOR, {}, tool_call_id="finish-monitor")])

    agent = Agent(FunctionModel(respond), capabilities=[
        EffectReceipts(ctx.product.database), capability(ctx.service),
    ])
    result = await agent.run(
        prepared.prompt, deps=run.deps, run_id=run.run_id,
        conversation=Conversation(conversation_id=run.deps.conversation_id),
    )
    assert result.output == "Monitor completed."
    assert (await ctx.service.preview(ctx.grant, saved["id"]))["native"]["state"] == "deleted"


async def test_monitor_completion_and_availability_replay_in_real_temporal(automations, tmp_path):
    import json
    import shutil
    from pathlib import Path

    from pydantic_ai.capabilities import LocalWorkspace
    from pydantic_ai.durable_exec.temporal import PydanticAIPlugin
    from pydantic_ai.models.function import DeltaToolCall
    from temporalio.testing import WorkflowEnvironment
    from temporalio.worker import Replayer

    from moyai.models import Turn
    from moyai.runtime import Runtime
    from moyai.storage import encrypted_converter
    from moyai.stores import NativeStores
    from moyai.worker import make_worker
    from moyai.worker_capacity import ActivityCapacity
    from moyai.workflow import TurnWorkflow

    ctx = automations
    settings = ctx.product.settings.model_copy(update={"product_mode": "standalone"})
    stores = NativeStores(settings)
    try:
        await stores.start(provision=True)
    finally:
        await stores.close()
    runtime = Runtime(settings)
    runtime.product_identity = runtime.database.product_identity = ctx.product.adapter
    runtime.product_automations = ctx.service
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    shutil.copytree(Path(__file__).parents[1] / "skills", workspace / "skills")
    calls = 0

    def model(_messages, info):
        nonlocal calls
        calls += 1
        assert COMPLETE_MONITOR in {tool.name for tool in info.function_tools}
        if calls == 1:
            return ModelResponse(parts=[ToolCallPart(COMPLETE_MONITOR, {}, tool_call_id="complete-monitor")])
        return ModelResponse(parts=[TextPart("Monitor completed.")])

    async def stream(messages, info):
        for part in model(messages, info).parts:
            if isinstance(part, ToolCallPart):
                yield {0: DeltaToolCall(name=part.tool_name, json_args=json.dumps(part.args), tool_call_id=part.tool_call_id)}
            elif isinstance(part, TextPart):
                yield part.content

    try:
        await runtime.start(
            models={"test": FunctionModel(model, stream_function=stream)},
            workspace=LocalWorkspace(workspace), skills_directory="skills",
        )
        _, saved, _, _, run = await monitor_context(ctx)
        async with runtime.database.sessions() as db:
            turn = await db.get(Turn, run.deps.turn_id)
        converter = encrypted_converter(runtime.security, runtime.objects)
        async with await WorkflowEnvironment.start_local(
            plugins=[PydanticAIPlugin()], data_converter=converter,
        ) as environment:
            runtime.client = environment.client
            ctx.service.connect = runtime.connect
            async with make_worker(runtime):
                handle = await environment.client.start_workflow(
                    TurnWorkflow.run, turn.id, id=turn.workflow_id, task_queue=settings.temporal_queue,
                )
                assert (await asyncio.wait_for(handle.result(), 45))["status"] == "completed"
                history = await handle.fetch_history()
            await Replayer(
                interceptors=[ActivityCapacity()], workflows=[TurnWorkflow],
                plugins=[PydanticAIPlugin()], data_converter=converter,
            ).replay_workflow(history)
        assert calls == 2
        assert (await ctx.service.preview(ctx.grant, saved["id"]))["native"]["state"] == "deleted"
        available = [
            event.activity_task_scheduled_event_attributes for event in history.events
            if event.HasField("activity_task_scheduled_event_attributes")
            and event.activity_task_scheduled_event_attributes.activity_type.name.endswith("__monitor_available")
        ]
        assert available and all(event.task_queue.name.endswith("-control") for event in available)
    finally:
        await runtime.close()

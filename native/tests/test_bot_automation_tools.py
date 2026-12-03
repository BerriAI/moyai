"""Bot chat scheduling crosses SDK approval, persisted resume and canonical ownership."""

from dataclasses import replace
from uuid import uuid4

import pytest
import test_bot_automations as bots
import test_product_automations as fixtures
from fastapi import HTTPException
from pydantic_ai import (
    Agent,
    Conversation,
    ConversationTypeAdapter,
    DeferredToolRequests,
    RunContext,
    RunUsage,
)
from pydantic_ai.exceptions import ToolFailed
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart
from pydantic_ai.models.function import FunctionModel
from sqlalchemy import func, select

from moyai.automations.product_automation_tools import CreateRequest, TargetRequest, capability, toolset
from moyai.bot_contracts import BotCreate, BotMemberRemove
from moyai.contracts import NewMessage, RunScope
from moyai.effects import EffectReceipts
from moyai.models import Effect

pytestmark = fixtures.pytestmark
product_database = fixtures.product_database
admitted_product = fixtures.admitted_product
automations = fixtures.automations


@pytest.mark.parametrize("wrapped", [False, True])
async def test_bot_approval_presents_validated_request_without_mutating(automations, wrapped):
    from moyai.api_views import PendingToolCall
    from moyai.automations.automation_approvals import proposal
    ctx = automations
    bot, _, run = await bot_context(ctx)
    body = request(run).model_dump(mode="json")
    call = PendingToolCall(
        tool_name="automation_create", tool_call_id="approval", part_kind="tool-call",
        args={"request": body} if wrapped else body,
    )
    summary = await proposal(ctx.service, ctx.grant, bot.id, call)
    assert summary.name == body["definition"]["name"]
    assert summary.prompt == body["definition"]["prompt"]
    assert "paused" in summary.effect
    assert summary.schedules[0].timezone == body["definition"]["triggers"][0]["schedule"]["timezone"]
    assert not (await ctx.service.listing(ctx.grant, bot_id=bot.id))["automations"]
    call.args = '{"revision":'
    assert await proposal(ctx.service, ctx.grant, bot.id, call) is None
    call.args = {**body, "destination": "new_chat"}
    assert await proposal(ctx.service, ctx.grant, bot.id, call) is None


async def test_bot_approval_resolves_authorized_current_target_and_rejects_stale_requests(automations):
    from moyai.api_views import PendingToolCall
    from moyai.automations.automation_approvals import proposal
    ctx = automations
    bot, saved, _ = await bots.bot_schedule(ctx, activate=False)
    body = {"automation_id": saved["id"], "revision": saved["revision"],
            "request_key": "enable-test-approval", "turn_id": str(uuid4())}
    call = PendingToolCall(
        tool_name="automation_enable", tool_call_id="enable", part_kind="tool-call", args=body,
    )
    summary = await proposal(ctx.service, ctx.grant, bot.id, call)
    assert summary.name == (await ctx.service.preview(ctx.grant, saved["id"]))["definition"]["name"]
    assert "creator" in summary.effect
    assert await proposal(ctx.service, ctx.grant, str(uuid4()), call) is None
    principal, _ = await bots.member(ctx, bot, use=True)
    assert await proposal(ctx.service, principal.grant, bot.id, call) is None
    call.args = {**body, "revision": body["revision"] + 1}
    assert await proposal(ctx.service, ctx.grant, bot.id, call) is None


async def bot_context(ctx, *, actor=None, bot=None):
    actor = actor or ctx.product.actor
    if bot is None:
        bot = (await ctx.product.database.bots.create(
            actor, BotCreate(request_key=uuid4().hex, name="Chat schedule helper"),
        )).bot
    turn = await ctx.product.database.bot_execution.submit(
        actor, bot.id, NewMessage(prompt="Create my daily bot schedule.", request_key=uuid4().hex),
    )
    assert (await ctx.product.database.claim_next()).id == turn.id
    prepared = await ctx.product.database.admission.prepare(turn.id)
    run = RunContext(
        deps=prepared.scope, model=FunctionModel(lambda *_: ModelResponse(parts=[TextPart("Done")])),
        usage=RunUsage(), run_id=prepared.scope.root_run_id, tool_call_id="bot-create",
    )
    return bot, prepared, run


def request(run, **changes):
    return CreateRequest(
        revision=0, request_key="bot-schedule-" + uuid4().hex, turn_id=run.deps.turn_id,
        definition=fixtures.definition(name="Bot morning check", model="", environment_id="none", **changes),
    )


async def read_tool(ctx, run, name, args):
    tools = toolset(ctx.service)
    return await tools.call_tool(name, args, run, (await tools.get_tools(run))[name])


@pytest.mark.parametrize("approved", [False, True])
async def test_sdk_defers_bot_mutation_and_persisted_resume_honors_exact_decision(automations, approved):
    ctx = automations
    bot, prepared, run = await bot_context(ctx)
    body = request(run)
    calls = 0

    def model(_messages, _info):
        nonlocal calls
        calls += 1
        return ModelResponse(parts=[
            ToolCallPart("automation_create", {"request": body.model_dump(mode="json")}, tool_call_id="create")
            if calls == 1 else TextPart("Finished the requested scheduling decision.")
        ])

    agent = Agent(
        FunctionModel(model), deps_type=RunScope, output_type=[str, DeferredToolRequests],
        capabilities=[EffectReceipts(ctx.product.database), capability(ctx.service)],
    )
    first = await agent.run(
        prepared.prompt, deps=prepared.scope, run_id=prepared.scope.root_run_id,
        conversation=Conversation(conversation_id=prepared.scope.conversation_id),
    )
    assert isinstance(first.output, DeferredToolRequests)
    assert [call.tool_name for call in first.output.approvals] == ["automation_create"]
    assert not (await ctx.service.listing(ctx.grant, bot_id=bot.id))["automations"]
    async with ctx.product.database.sessions() as db:
        assert await db.scalar(select(func.count()).select_from(Effect)) == 0
    assert await ctx.product.database.save_result(
        prepared.scope, conversation=ConversationTypeAdapter.dump_json(first.conversation).decode(),
        output="", workspace=None, usage={}, deferred=True,
    )
    resumed = await ctx.product.database.resume(
        ctx.product.actor, run.deps.session_id, run.deps.turn_id, "approve-create", {"approvals": {"create": approved}},
    )
    assert (await ctx.product.database.claim_next()).id == resumed.id
    resumed_input = await ctx.product.database.admission.prepare(resumed.id)
    from pydantic import TypeAdapter
    from pydantic_ai import DeferredToolResults
    second = await agent.run(
        None, deps=resumed_input.scope, run_id=resumed_input.scope.root_run_id,
        conversation=ConversationTypeAdapter.validate_json(resumed_input.conversation),
        deferred_tool_results=TypeAdapter(DeferredToolResults).validate_python(resumed_input.deferred_results),
    )
    assert isinstance(second.output, str)
    inventory = (await ctx.service.listing(ctx.grant, bot_id=bot.id))["automations"]
    assert len(inventory) == int(approved)
    if approved:
        saved = await ctx.service.preview(ctx.grant, inventory[0]["id"], bot_id=bot.id)
        assert saved["definition"]["bot_id"] == bot.id
        assert saved["definition"]["session_id"] is None
        assert saved["definition"]["connection_ids"] == []
        assert saved["native"]["state"] == "paused"
        assert saved["owner_id"] == ctx.grant.user_id
        async with ctx.product.database.sessions() as db:
            effect = await db.scalar(select(Effect))
            assert effect.state == "confirmed" and effect.turn_id == resumed.id
    else:
        async with ctx.product.database.sessions() as db:
            assert await db.scalar(select(func.count()).select_from(Effect)) == 0


async def test_bot_tools_cannot_list_or_read_personal_and_other_bot_schedules(automations):
    ctx = automations
    personal = await fixtures.create(ctx)
    other, other_schedule, _ = await bots.bot_schedule(ctx, activate=False)
    bot, _, run = await bot_context(ctx)
    listed = await read_tool(ctx, run, "automation_list", {})
    assert listed["automations"] == [] and listed["turn_id"] == run.deps.turn_id
    for identity in [personal["id"], other_schedule["id"]]:
        for name in ["automation_preview", "automation_history"]:
            with pytest.raises(ToolFailed):
                await read_tool(ctx, run, name, {"automation_id": identity})
    assert bot.id != other.id


async def test_use_only_members_cannot_manage_chat_schedules(automations):
    ctx = automations
    bot, _, _ = await bots.bot_schedule(ctx, activate=False)
    principal, actor = await bots.member(ctx, bot, use=True)
    _, _, run = await bot_context(ctx, actor=actor, bot=bot)
    with pytest.raises(HTTPException) as denied:
        await ctx.service.authorize_tool(run.deps, run.run_id)
    assert denied.value.status_code == 403
    assert principal.id != ctx.grant.user_id


async def test_configurer_chat_writes_keep_creator_billing_and_editor_receipt(automations):
    ctx = automations
    bot, _, _ = await bots.bot_schedule(ctx, activate=False)
    principal, actor = await bots.member(ctx, bot, use=True, configure=True)
    _, _, run = await bot_context(ctx, actor=actor, bot=bot)
    run.tool_call_approved = True
    body = request(run)
    tools, selected, receipt = await fixtures.reserved_call(ctx, run, "automation_create", body)
    result = await tools.call_tool("automation_create", {"request": body}, run, selected)
    preview = await ctx.service.preview(principal.grant, result["id"], bot_id=bot.id)
    assert preview["owner_id"] == ctx.grant.user_id
    async with ctx.product.database.sessions() as db:
        assert (await db.get(Effect, receipt)).actor_id == principal.id
        operation = await db.get(fixtures.Operation, (principal.id, f"session:{run.deps.session_id}", body.request_key))
        assert operation.automation_id == result["id"]
    await ctx.product.database.bots.remove_member(
        ctx.product.actor, bot.id, BotMemberRemove(revision=2, user_id=actor.id),
    )
    with pytest.raises((HTTPException, PermissionError)):
        await ctx.service.authorize_tool(run.deps, run.run_id)


async def test_bot_chat_scope_and_approved_turn_cannot_be_forged(automations):
    ctx = automations
    bot, _, run = await bot_context(ctx)
    assert not await ctx.service.bots.approved_turn(run.deps, str(uuid4()))
    for change in (
        {"delegation_generated": True},
        {"bot": replace(run.deps.bot, audience="slack:other")},
    ):
        scope = replace(run.deps, **change)
        with pytest.raises((HTTPException, PermissionError)):
            await ctx.service.authorize_tool(scope, scope.root_run_id)
    with pytest.raises(HTTPException):
        await ctx.service.authorize_tool(run.deps, run.run_id + ":delegated")
    run.tool_call_approved = True
    body = request(run).model_copy(update={"turn_id": str(uuid4())})
    tools, selected, receipt = await fixtures.reserved_call(ctx, run, "automation_create", body)
    with pytest.raises(ToolFailed, match="refused before dispatch"):
        await tools.call_tool("automation_create", {"request": body}, run, selected)
    async with ctx.product.database.sessions() as db:
        assert (await db.get(Effect, receipt)).state == "not_dispatched"
    assert not (await ctx.service.listing(ctx.grant, bot_id=bot.id))["automations"]


async def test_bot_chat_cannot_redirect_an_approved_change_to_a_personal_schedule(automations):
    ctx = automations
    personal, _ = await fixtures.activate(ctx)
    _, _, run = await bot_context(ctx)
    run.tool_call_approved = True
    body = TargetRequest(
        automation_id=personal["id"], revision=personal["revision"], request_key="pause-other",
        turn_id=run.deps.turn_id,
    )
    tools, selected, receipt = await fixtures.reserved_call(ctx, run, "automation_pause", body)
    with pytest.raises(ToolFailed, match="refused before dispatch"):
        await tools.call_tool("automation_pause", {"request": body}, run, selected)
    assert (await ctx.service.preview(ctx.grant, personal["id"]))["native"]["state"] == "active"
    async with ctx.product.database.sessions() as db:
        assert (await db.get(Effect, receipt)).state == "not_dispatched"


async def test_scheduled_bot_work_cannot_create_its_own_schedule_authority(automations):
    ctx = automations
    _, saved, binding = await bots.bot_schedule(ctx)
    occurrence = await fixtures.occurrence(ctx, saved, binding)
    assert (await ctx.product.database.claim_next()).id == occurrence["turn_id"]
    scope = (await ctx.product.database.admission.prepare(occurrence["turn_id"])).scope
    with pytest.raises(HTTPException):
        await ctx.service.authorize_tool(scope, scope.root_run_id)


async def test_bot_schedule_approval_roundtrip_and_histories_replay_in_temporal(automations, tmp_path, monkeypatch):
    import asyncio
    import json
    import shutil
    from pathlib import Path

    from pydantic_ai.capabilities import LocalWorkspace
    from pydantic_ai.durable_exec.temporal import PydanticAIPlugin
    from pydantic_ai.models.function import DeltaToolCall
    from temporalio import workflow
    from temporalio.testing import WorkflowEnvironment
    from temporalio.worker import Replayer
    from test_temporal_capacity import routed_marker

    from moyai.runtime import Runtime
    from moyai.storage import encrypted_converter
    from moyai.stores import NativeStores
    from moyai.worker import make_worker
    from moyai.worker_capacity import ActivityCapacity
    from moyai.workflow import BOT_CLARIFICATIONS_VERSION, TurnWorkflow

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
    calls, original_turn = 0, ""

    def model(_messages, info):
        nonlocal calls
        calls += 1
        if calls == 1:
            assert "automation_create" in {tool.name for tool in info.function_tools}
            return ModelResponse(parts=[ToolCallPart("automation_create", {"request": {
                "revision": 0, "request_key": "temporal-bot-schedule", "turn_id": original_turn,
                "definition": fixtures.definition(name="Temporal bot check", model="").model_dump(mode="json"),
            }}, tool_call_id="schedule")])
        return ModelResponse(parts=[TextPart("The bot schedule is saved paused.")])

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
        bot = (await runtime.database.bots.create(
            ctx.product.actor, BotCreate(request_key="temporal-scheduler-bot", name="Temporal schedule helper"),
        )).bot
        turn = await runtime.database.bot_execution.submit(
            ctx.product.actor, bot.id, NewMessage(prompt="Create a daily schedule, paused.", request_key="schedule"),
        )
        original_turn = turn.id
        assert (await runtime.database.claim_next()).id == turn.id
        converter = encrypted_converter(runtime.security, runtime.objects)
        async with await WorkflowEnvironment.start_local(
            plugins=[PydanticAIPlugin()], data_converter=converter,
        ) as environment:
            runtime.client = environment.client
            ctx.service.connect = runtime.connect
            histories = []
            async with make_worker(runtime):
                original_patched = workflow.patched
                with monkeypatch.context() as legacy:
                    legacy.setattr(workflow, "patched", lambda key: (
                        key != BOT_CLARIFICATIONS_VERSION and original_patched(key)
                    ))
                    first = await environment.client.start_workflow(
                        TurnWorkflow.run, turn.id, id=turn.workflow_id, task_queue=settings.temporal_queue,
                    )
                    assert (await asyncio.wait_for(first.result(), 45))["status"] == "waiting"
                    histories.append(await first.fetch_history())
                assert not routed_marker(histories[0], BOT_CLARIFICATIONS_VERSION)
                assert not (await ctx.service.listing(ctx.grant, bot_id=bot.id))["automations"]
                resumed = await runtime.database.resume(
                    ctx.product.actor, turn.session_id, turn.id, "approve", {"approvals": {"schedule": True}},
                )
                assert (await runtime.database.claim_next()).id == resumed.id
                second = await environment.client.start_workflow(
                    TurnWorkflow.run, resumed.id, id=resumed.workflow_id, task_queue=settings.temporal_queue,
                )
                assert (await asyncio.wait_for(second.result(), 45))["status"] == "completed"
                histories.append(await second.fetch_history())
                assert routed_marker(histories[1], BOT_CLARIFICATIONS_VERSION)
            for history in histories:
                await Replayer(
                    interceptors=[ActivityCapacity()], workflows=[TurnWorkflow],
                    plugins=[PydanticAIPlugin()], data_converter=converter,
                ).replay_workflow(history)
        saved, = (await ctx.service.listing(ctx.grant, bot_id=bot.id))["automations"]
        assert saved["native"]["state"] == "paused" and calls == 2
        assert any(
            b"moyai-bot-chat-automations-v1" in event.marker_recorded_event_attributes.SerializeToString()
            for event in histories[0].events if event.HasField("marker_recorded_event_attributes")
        )
    finally:
        await runtime.close()

"""Signed Slack + canonical PostgreSQL + SDK approval; live proof is separate."""

from dataclasses import replace
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi import HTTPException
from pydantic import TypeAdapter
from pydantic_ai import (
    Agent,
    Conversation,
    ConversationTypeAdapter,
    DeferredToolRequests,
    DeferredToolResults,
)
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart
from pydantic_ai.models.function import FunctionModel
from sqlalchemy import delete, func, select, text
from test_bot_automation_tools import request
from test_bot_slack_controls import control
from test_bot_slack_inputs import intake, message
from test_product_automations import admitted_product, automations, product_database, pytestmark
from test_product_bot_slack import admit, linked_bot, slack_sdk

from moyai.automations.product_automation_tools import BOT_TOOLS, capability
from moyai.bot_contracts import BotMemberEdit, BotMemberRemove, BotPermissions
from moyai.bot_models import BotSharedCoordinator
from moyai.contracts import RunScope
from moyai.effects import EffectReceipts
from moyai.models import Effect

__all__ = ["admitted_product", "automations", "linked_bot", "product_database", "pytestmark", "slack_sdk"]


async def context(linked, service, *, historical=False):
    assert linked.product.database is service.product.database
    if historical:
        async with linked.product.database.sessions.begin() as db:
            await db.execute(delete(BotSharedCoordinator).where(BotSharedCoordinator.bot_id == linked.bot.bot_id))
    turn = await admit(linked)
    assert (await linked.product.database.claim_next()).id == turn.id
    prepared = await linked.product.database.admission.prepare(turn.id)
    return turn, prepared


@pytest.mark.parametrize("historical", [False, True])
async def test_signed_slack_configurer_can_manage_only_the_same_bot(automations, linked_bot, historical):
    _, prepared = await context(linked_bot, automations, historical=historical)
    principal = await automations.service.authorize_tool(prepared.scope, prepared.scope.root_run_id)
    assert principal.id == linked_bot.product.user_id
    for scope in [
        replace(prepared.scope, delegation_generated=True),
        replace(prepared.scope, bot=replace(prepared.scope.bot, audience="slack:forged")),
    ]:
        with pytest.raises((HTTPException, PermissionError)):
            await automations.service.authorize_tool(scope, scope.root_run_id)


@pytest.mark.parametrize("approved,activate", [(False, False), (True, False), (True, True)])
async def test_slack_schedule_creation_waits_for_the_original_senders_exact_approval(
    automations, linked_bot, approved, activate,
):
    ctx = automations
    turn, prepared = await context(linked_bot, ctx)
    body = request(SimpleNamespace(deps=prepared.scope))
    calls = 0
    current_turn = turn.id

    def respond(messages, info):
        nonlocal calls
        calls += 1
        assert "automation_create" in {tool.name for tool in info.function_tools}
        if calls == 2 and activate:
            created = next(
                part.content for item in messages for part in item.parts
                if isinstance(part, ToolReturnPart) and part.tool_name == "automation_create"
            )
            return ModelResponse(parts=[ToolCallPart("automation_enable", {"request": {
                "automation_id": created["id"], "revision": created["revision"],
                "request_key": "enable-approved-schedule", "turn_id": current_turn,
            }}, tool_call_id="enable")])
        return ModelResponse(parts=[
            ToolCallPart("automation_create", {"request": body.model_dump(mode="json")}, tool_call_id="create")
            if calls == 1 else TextPart("The requested scheduling decision is recorded.")
        ])

    agent = Agent(
        FunctionModel(respond), deps_type=RunScope, output_type=[str, DeferredToolRequests],
        capabilities=[EffectReceipts(ctx.product.database), capability(ctx.service)],
    )
    first = await agent.run(
        prepared.prompt, deps=prepared.scope, run_id=prepared.scope.root_run_id,
        conversation=Conversation(conversation_id=prepared.scope.conversation_id),
    )
    assert isinstance(first.output, DeferredToolRequests)
    assert [call.tool_call_id for call in first.output.approvals] == ["create"]
    assert not (await ctx.service.listing(ctx.grant, bot_id=linked_bot.bot.bot_id))["automations"]
    async with ctx.product.database.sessions() as db:
        assert await db.scalar(select(func.count()).select_from(Effect)) == 0
    assert await ctx.product.database.save_result(
        prepared.scope, conversation=ConversationTypeAdapter.dump_json(first.conversation).decode(),
        output="", workspace=None, usage={}, deferred=True,
    )
    command = "approve" if approved else "reject"
    wrong_thread = await intake(ctx.product.database, linked_bot.bot.bot_id, message(
        kind="message", channel="DIRECT01", root="1795900050.000001",
        text=f"{command} {turn.id} create", stamp="1795900051.000001", event_id="EvWRONGTHREAD",
    ))
    with pytest.raises((HTTPException, PermissionError)):
        await ctx.product.database.bot_slack_inputs.admit(wrong_thread)
    assert not (await ctx.service.listing(ctx.grant, bot_id=linked_bot.bot.bot_id))["automations"]
    inbox = await intake(ctx.product.database, linked_bot.bot.bot_id, control(
        f"{command} {turn.id} create", channel="DIRECT01",
    ))
    resumed = await ctx.product.database.bot_slack_inputs.admit(inbox)
    assert resumed is not None and resumed.actor_id == turn.actor_id and resumed.session_id == turn.session_id
    assert (await ctx.product.database.claim_next()).id == resumed.id
    continuation = await ctx.product.database.admission.prepare(resumed.id)
    current_turn = resumed.id
    second = await agent.run(
        None, deps=continuation.scope, run_id=continuation.scope.root_run_id,
        conversation=ConversationTypeAdapter.validate_json(continuation.conversation),
        deferred_tool_results=TypeAdapter(DeferredToolResults).validate_python(continuation.deferred_results),
    )
    assert isinstance(second.output, DeferredToolRequests if activate else str)
    inventory = (await ctx.service.listing(ctx.grant, bot_id=linked_bot.bot.bot_id))["automations"]
    assert len(inventory) == int(approved)
    if approved:
        saved = await ctx.service.preview(ctx.grant, inventory[0]["id"], bot_id=linked_bot.bot.bot_id)
        assert saved["definition"]["bot_id"] == linked_bot.bot.bot_id
        assert saved["definition"]["session_id"] is None and saved["definition"]["connection_ids"] == []
        assert saved["native"]["state"] == "paused"
        assert saved["owner_id"] == ctx.grant.user_id
    assert continuation.scope.bot.slack == prepared.scope.bot.slack
    if activate:
        assert [call.tool_call_id for call in second.output.approvals] == ["enable"]
        assert await ctx.product.database.save_result(
            continuation.scope, conversation=ConversationTypeAdapter.dump_json(second.conversation).decode(),
            output="", workspace=None, usage={}, deferred=True,
        )
        inbox = await intake(ctx.product.database, linked_bot.bot.bot_id, control(
            f"approve {resumed.id} enable", 2, channel="DIRECT01",
        ))
        enabled_turn = await ctx.product.database.bot_slack_inputs.admit(inbox)
        assert enabled_turn is not None and enabled_turn.actor_id == turn.actor_id
        assert (await ctx.product.database.claim_next()).id == enabled_turn.id
        enabled_input = await ctx.product.database.admission.prepare(enabled_turn.id)
        third = await agent.run(
            None, deps=enabled_input.scope, run_id=enabled_input.scope.root_run_id,
            conversation=ConversationTypeAdapter.validate_json(enabled_input.conversation),
            deferred_tool_results=TypeAdapter(DeferredToolResults).validate_python(enabled_input.deferred_results),
        )
        assert isinstance(third.output, str)
        final = await ctx.service.preview(ctx.grant, inventory[0]["id"], bot_id=linked_bot.bot.bot_id)
        assert final["native"]["state"] == "active" and calls == 3
        assert enabled_input.scope.bot.slack == prepared.scope.bot.slack


@pytest.mark.parametrize("configure", [False, True])
async def test_slack_tool_catalog_and_execution_require_configure_permission(
    automations, linked_bot, slack_sdk, configure,
):
    ctx, database = automations, linked_bot.product.database
    user_id, email = "google:" + uuid4().hex, "slack-configurer@example.test"
    async with ctx.product.source.begin() as db:
        await db.execute(text(
            "INSERT INTO moyai.users(id,kind,email,name,created_at,updated_at) "
            "VALUES(:id,'google',:email,'Slack configurer','c','u')"
        ), {"id": user_id, "email": email})
        await db.execute(text(
            "UPDATE moyai.users SET linked_user_id=:id,email=:email WHERE id=:source"
        ), {"id": user_id, "email": email, "source": linked_bot.source})
    slack_sdk.profile_overrides = {"profile": {"email": email, "real_name": "Slack configurer"}}
    principal = await ctx.product.adapter.current(user_id)
    async with database.sessions.begin() as db:
        await ctx.product.adapter.project_native_user(db, principal)
    bot = await database.bots.read(ctx.product.actor, linked_bot.bot.bot_id)
    await database.bots.set_member(ctx.product.actor, bot.id, BotMemberEdit(
        revision=bot.revision, username=email, acknowledge_history=True,
        permissions=BotPermissions(can_use=True, can_configure=configure),
    ))
    _, prepared = await context(linked_bot, ctx)

    def respond(_messages, info):
        names = {tool.name for tool in info.function_tools}
        assert (BOT_TOOLS <= names) if configure else not (BOT_TOOLS & names)
        return ModelResponse(parts=[TextPart("The catalog follows the current permissions.")])

    agent = Agent(
        FunctionModel(respond), deps_type=RunScope, capabilities=[capability(ctx.service)],
    )
    await agent.run(
        prepared.prompt, deps=prepared.scope, run_id=prepared.scope.root_run_id,
        conversation=Conversation(conversation_id=prepared.scope.conversation_id),
    )
    if configure:
        assert (await ctx.service.authorize_tool(prepared.scope, prepared.scope.root_run_id)).id == user_id
        current = await database.bots.read(ctx.product.actor, bot.id)
        await database.bots.remove_member(ctx.product.actor, bot.id, BotMemberRemove(
            revision=current.revision, user_id=user_id,
        ))
    with pytest.raises((HTTPException, PermissionError)):
        await ctx.service.authorize_tool(prepared.scope, prepared.scope.root_run_id)


async def test_historical_slack_workflow_keeps_its_original_tool_catalog(automations, linked_bot, monkeypatch):
    from moyai.automations.product_automation_tools import BOT_SLACK_TOOLS_VERSION, bot_schedule_source

    _, prepared = await context(linked_bot, automations)
    ctx = SimpleNamespace(deps=prepared.scope)
    assert bot_schedule_source(ctx)
    monkeypatch.setattr("moyai.automations.product_automation_tools.workflow.in_workflow", lambda: True)
    monkeypatch.setattr(
        "moyai.automations.product_automation_tools.workflow.patched",
        lambda version: version != BOT_SLACK_TOOLS_VERSION,
    )
    assert not bot_schedule_source(ctx)


@pytest.mark.parametrize("auto_approve", [False, True])
async def test_slack_approved_schedule_and_both_workflows_replay_without_duplicate_mutation(
    automations, linked_bot, tmp_path, monkeypatch, auto_approve,
):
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
    from test_product_automations import definition
    from test_temporal_capacity import routed_marker

    from moyai.runtime import Runtime
    from moyai.storage import encrypted_converter
    from moyai.stores import NativeStores
    from moyai.worker import make_worker
    from moyai.worker_capacity import ActivityCapacity
    from moyai.workflow import BOT_CLARIFICATIONS_VERSION, TurnWorkflow

    ctx = automations
    if auto_approve:
        from moyai.bot_contracts import BotAutomationPolicyEdit

        bot = await ctx.product.database.bots.read(ctx.product.actor, linked_bot.bot.bot_id)
        await ctx.product.database.bots.set_automation_policy(
            ctx.product.actor, bot.id, BotAutomationPolicyEdit(revision=bot.revision, auto_approve=True),
        )
    settings = ctx.product.settings.model_copy(update={"product_mode": "standalone"})
    stores = NativeStores(settings)
    try:
        await stores.start(provision=True)
    finally:
        await stores.close()
    runtime = Runtime(settings)
    runtime.product_identity = runtime.database.product_identity = ctx.product.adapter
    runtime.product_automations = ctx.service
    monkeypatch.setattr(runtime.database.bot_slack, "client", ctx.product.database.bot_slack.client)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    shutil.copytree(Path(__file__).parents[1] / "skills", workspace / "skills")
    calls, original_turn = 0, ""

    def respond(_messages, info):
        nonlocal calls
        calls += 1
        assert "automation_create" in {tool.name for tool in info.function_tools}
        if calls == 1:
            return ModelResponse(parts=[ToolCallPart("automation_create", {"request": {
                "revision": 0, "request_key": "temporal-slack-schedule", "turn_id": original_turn,
                "definition": definition(name="Slack-approved check", model="").model_dump(mode="json"),
            }}, tool_call_id="schedule")])
        return ModelResponse(parts=[TextPart("The bot schedule is saved paused.")])

    async def stream(messages, info):
        for part in respond(messages, info).parts:
            if isinstance(part, ToolCallPart):
                yield {0: DeltaToolCall(name=part.tool_name, json_args=json.dumps(part.args), tool_call_id=part.tool_call_id)}
            elif isinstance(part, TextPart):
                yield part.content

    try:
        await runtime.start(
            models={"test": FunctionModel(respond, stream_function=stream)},
            workspace=LocalWorkspace(workspace), skills_directory="skills",
        )
        turn = await admit(linked_bot)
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
                    if not auto_approve:
                        legacy.setattr(workflow, "patched", lambda key: (
                            key != BOT_CLARIFICATIONS_VERSION and original_patched(key)
                        ))
                    first = await environment.client.start_workflow(
                        TurnWorkflow.run, turn.id, id=turn.workflow_id, task_queue=settings.temporal_queue,
                    )
                    assert (await asyncio.wait_for(first.result(), 45))["status"] == (
                        "completed" if auto_approve else "waiting"
                    )
                    histories.append(await first.fetch_history())
                assert routed_marker(histories[0], BOT_CLARIFICATIONS_VERSION) is auto_approve
                if not auto_approve:
                    assert not (await ctx.service.listing(ctx.grant, bot_id=linked_bot.bot.bot_id))["automations"]
                    inbox = await intake(runtime.database, linked_bot.bot.bot_id, control(
                        f"approve {turn.id} schedule", channel="DIRECT01",
                    ))
                    resumed = await runtime.database.bot_slack_inputs.admit(inbox)
                    assert resumed is not None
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
        saved, = (await ctx.service.listing(ctx.grant, bot_id=linked_bot.bot.bot_id))["automations"]
        assert saved["native"]["state"] == "paused" and calls == 2
        assert any(
            b"moyai-bot-slack-automations-v1" in event.marker_recorded_event_attributes.SerializeToString()
            for event in histories[0].events if event.HasField("marker_recorded_event_attributes")
        )
        assert any(
            b"moyai-bot-automation-policy-v1" in event.marker_recorded_event_attributes.SerializeToString()
            for event in histories[0].events if event.HasField("marker_recorded_event_attributes")
        )
    finally:
        await runtime.close()

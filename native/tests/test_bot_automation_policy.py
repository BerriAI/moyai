"""Bot automation delegation through the SDK and canonical PostgreSQL writer."""

from dataclasses import replace
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi import HTTPException
from pydantic_ai import Agent, Conversation, DeferredToolRequests
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart
from pydantic_ai.models.function import FunctionModel
from pydantic_ai.toolsets import AbstractToolset
from sqlalchemy import func, select
from test_bot_automation_tools import bot_context, request
from test_bot_automations import bot_schedule, member
from test_bot_slack_automation_tools import context as slack_context
from test_product_automations import admitted_product, automations, occurrence, product_database, pytestmark
from test_product_bot_slack import linked_bot, slack_sdk

from moyai.agent import Authority
from moyai.automations.product_automation_tools import (
    BOT_POLICY_VERSION,
    BOT_TOOLS,
    AutomationTools,
    capability,
)
from moyai.automations.product_automations import Mutation
from moyai.bot_contracts import BotAutomationPolicyEdit, BotCreate
from moyai.bot_models import BotChange
from moyai.bot_tool_placement import BotToolPlacement
from moyai.contracts import RunScope
from moyai.effects import EffectReceipts
from moyai.models import Effect

__all__ = ["admitted_product", "automations", "linked_bot", "product_database", "pytestmark", "slack_sdk"]


async def set_policy(ctx, bot_id, auto_approve=True):
    policy = await ctx.product.database.bots.automation_policy(ctx.product.actor, bot_id)
    return await ctx.product.database.bots.set_automation_policy(
        ctx.product.actor, bot_id, BotAutomationPolicyEdit(revision=policy.revision, auto_approve=auto_approve),
    )


@pytest.mark.parametrize("auto_approve", [False, True])
async def test_staged_coordinator_keeps_canonical_configuration_authority(automations, auto_approve):
    ctx = automations
    bot = (await ctx.product.database.bots.create(
        ctx.product.actor, BotCreate(request_key=uuid4().hex, name="Configuration routing"),
    )).bot
    if auto_approve:
        await set_policy(ctx, bot.id)
    _, prepared, run = await bot_context(ctx, bot=bot)
    prepared.scope.bot_coordinator_events = prepared.scope.bot_clarifications = True
    body = request(run)
    calls = 0

    def respond(_messages, _info):
        nonlocal calls
        calls += 1
        return ModelResponse(parts=[
            ToolCallPart("automation_create", {"request": body.model_dump(mode="json")}, tool_call_id="create")
            if calls == 1 else TextPart("Handled the configuration outcome.")
        ])

    agent = Agent(
        FunctionModel(respond), deps_type=RunScope, output_type=[str, DeferredToolRequests],
        capabilities=[
            Authority(ctx.product.database), BotToolPlacement(),
            EffectReceipts(ctx.product.database), capability(ctx.service),
        ],
    )
    result = await agent.run(
        prepared.prompt, deps=prepared.scope, run_id=prepared.scope.root_run_id,
        conversation=Conversation(conversation_id=prepared.scope.conversation_id),
    )
    assert result.output == "Handled the configuration outcome."
    returned = next(
        part for message in result.conversation.messages for part in message.parts
        if isinstance(part, ToolReturnPart) and part.tool_call_id == "create"
    )
    inventory = (await ctx.service.listing(ctx.grant, bot_id=bot.id))["automations"]
    assert len(inventory) == int(auto_approve)
    async with ctx.product.database.sessions() as db:
        effects = list(await db.scalars(select(Effect)))
    if auto_approve:
        assert returned.outcome == "success" and len(effects) == 1
        assert effects[0].state == "confirmed"
    else:
        assert returned.outcome == "failed" and effects == []
        assert "administration controls" in str(returned.content)
        assert "Do not delegate" in str(returned.content)


async def test_policy_defaults_off_requires_configure_and_records_revision(automations):
    ctx = automations
    first, _, _ = await bot_schedule(ctx)
    second, _, _ = await bot_schedule(ctx)
    policy = await ctx.product.database.bots.automation_policy(ctx.product.actor, first.id)
    assert not policy.auto_approve
    _, use_only = await member(ctx, first, use=True)
    for action in (
        ctx.product.database.bots.automation_policy(use_only, first.id),
        ctx.product.database.bots.set_automation_policy(
            use_only, first.id, BotAutomationPolicyEdit(revision=policy.revision, auto_approve=True),
        ),
    ):
        with pytest.raises(HTTPException) as error:
            await action
        assert error.value.status_code == 403
    enabled = await set_policy(ctx, first.id)
    assert enabled.auto_approve
    assert not (await ctx.product.database.bots.automation_policy(ctx.product.actor, second.id)).auto_approve
    with pytest.raises(HTTPException) as error:
        await ctx.product.database.bots.set_automation_policy(
            ctx.product.actor, first.id, BotAutomationPolicyEdit(revision=policy.revision, auto_approve=False),
        )
    assert error.value.status_code == 409
    async with ctx.product.database.sessions() as db:
        audit = await db.get(BotChange, (first.id, enabled.revision))
        assert audit.actor_id == ctx.product.actor.id and audit.action == "automation_policy"


@pytest.mark.parametrize("source", ["web", "slack", "scheduled"])
async def test_auto_approval_creates_and_enables_same_bot_schedule_without_cards(automations, linked_bot, source):
    ctx = automations
    original = None
    if source == "scheduled":
        bot, original, binding = await bot_schedule(ctx)
        await set_policy(ctx, bot.id)
        admitted = await occurrence(ctx, original, binding)
        assert (await ctx.product.database.claim_next()).id == admitted["turn_id"]
        prepared = await ctx.product.database.admission.prepare(admitted["turn_id"])
    elif source == "slack":
        bot = await ctx.product.database.bots.read(ctx.product.actor, linked_bot.bot.bot_id)
        await set_policy(ctx, bot.id)
        _, prepared = await slack_context(linked_bot, ctx)
    else:
        bot = (await ctx.product.database.bots.create(
            ctx.product.actor, BotCreate(request_key=uuid4().hex, name="Auto schedule helper"),
        )).bot
        await set_policy(ctx, bot.id)
        _, prepared, _ = await bot_context(ctx, bot=bot)
    body = request(SimpleNamespace(deps=prepared.scope))
    calls = 0

    def respond(messages, info):
        nonlocal calls
        calls += 1
        assert BOT_TOOLS <= {tool.name for tool in info.function_tools}
        returns = {
            part.tool_name: part.content for message in messages for part in message.parts
            if isinstance(part, ToolReturnPart) and isinstance(part.content, dict)
        }
        if calls == 1:
            part = ToolCallPart("automation_create", {"request": body.model_dump(mode="json")}, tool_call_id="create")
        elif calls == 2:
            created = returns["automation_create"]
            part = ToolCallPart("automation_enable", {"request": {
                "automation_id": created["id"], "revision": created["revision"],
                "turn_id": prepared.scope.turn_id, "request_key": "enable-auto-schedule",
            }}, tool_call_id="enable")
        elif calls == 3 and original:
            part = ToolCallPart("automation_retire", {"request": {
                "automation_id": original["id"], "revision": original["revision"],
                "turn_id": prepared.scope.turn_id, "request_key": "retire-original-monitor",
            }}, tool_call_id="retire")
        else:
            part = TextPart("Schedule saved and enabled.")
        return ModelResponse(parts=[part])

    agent = Agent(
        FunctionModel(respond), deps_type=RunScope, output_type=[str, DeferredToolRequests],
        capabilities=[EffectReceipts(ctx.product.database), capability(ctx.service)],
    )
    result = await agent.run(
        prepared.prompt, deps=prepared.scope, run_id=prepared.scope.root_run_id,
        conversation=Conversation(conversation_id=prepared.scope.conversation_id),
    )
    assert result.output == "Schedule saved and enabled."
    inventory = (await ctx.service.listing(ctx.grant, bot_id=bot.id))["automations"]
    created, = [item for item in inventory if not original or item["id"] != original["id"]]
    assert created["native"]["state"] == "active"
    if original:
        assert (await ctx.service.preview(ctx.grant, original["id"]))["native"]["state"] == "deleted"
    async with ctx.product.database.sessions() as db:
        effects = list(await db.scalars(select(Effect)))
        assert len(effects) == (3 if original else 2)
        assert all(effect.state == "confirmed" for effect in effects)


async def test_policy_revocation_after_catalog_preparation_cannot_dispatch(automations):
    ctx = automations
    bot = (await ctx.product.database.bots.create(
        ctx.product.actor, BotCreate(request_key=uuid4().hex, name="Revocable scheduling"),
    )).bot
    await set_policy(ctx, bot.id)
    _, prepared, run = await bot_context(ctx, bot=bot)
    body = request(run)
    calls = 0

    async def respond(_messages, info):
        nonlocal calls
        calls += 1
        if calls == 1:
            assert "automation_create" in {tool.name for tool in info.function_tools}
            await set_policy(ctx, bot.id, False)
            return ModelResponse(parts=[ToolCallPart(
                "automation_create", {"request": body.model_dump(mode="json")}, tool_call_id="revoked",
            )])
        return ModelResponse(parts=[TextPart("Permission changed.")])

    agent = Agent(
        FunctionModel(respond), deps_type=RunScope, output_type=[str, DeferredToolRequests],
        capabilities=[EffectReceipts(ctx.product.database), capability(ctx.service)],
    )
    with pytest.raises(PermissionError):
        await agent.run(
            prepared.prompt, deps=prepared.scope, run_id=prepared.scope.root_run_id,
            conversation=Conversation(conversation_id=prepared.scope.conversation_id),
        )
    assert not (await ctx.service.listing(ctx.grant, bot_id=bot.id))["automations"]
    async with ctx.product.database.sessions() as db:
        assert await db.scalar(select(func.count()).select_from(Effect).where(Effect.state == "confirmed")) == 0


async def test_scheduled_coordinator_can_edit_pause_and_retire_its_own_schedule(automations):
    ctx = automations
    bot, saved, binding = await bot_schedule(ctx)
    await set_policy(ctx, bot.id)
    admitted = await occurrence(ctx, saved, binding)
    assert (await ctx.product.database.claim_next()).id == admitted["turn_id"]
    prepared = await ctx.product.database.admission.prepare(admitted["turn_id"])
    definition = (await ctx.service.preview(ctx.grant, saved["id"]))["definition"]
    definition["prompt"] = "Read the isolated source and stay silent if unchanged."
    actions = ["update", "enable", "pause", "retire"]
    states = []

    def respond(messages, _info):
        returns = [part.content for message in messages for part in message.parts
                   if isinstance(part, ToolReturnPart) and isinstance(part.content, dict)]
        if len(returns) == len(actions):
            states.extend(item["native_state"] for item in returns)
            return ModelResponse(parts=[TextPart("Recorded all schedule changes.")])
        action = actions[len(returns)]
        body = {
            "automation_id": saved["id"], "revision": returns[-1]["revision"] if returns else saved["revision"],
            "turn_id": prepared.scope.turn_id, "request_key": "scheduled-" + action,
            **({"definition": definition} if action == "update" else {}),
        }
        return ModelResponse(parts=[ToolCallPart(
            "automation_" + action, {"request": body}, tool_call_id=action,
        )])

    agent = Agent(FunctionModel(respond), deps_type=RunScope, output_type=[str, DeferredToolRequests], capabilities=[
        EffectReceipts(ctx.product.database), capability(ctx.service),
    ])
    result = await agent.run(
        prepared.prompt, deps=prepared.scope, run_id=prepared.scope.root_run_id,
        conversation=Conversation(conversation_id=prepared.scope.conversation_id),
    )
    assert result.output == "Recorded all schedule changes."
    assert states == ["paused", "active", "paused", "deleted"]
    final = await ctx.service.preview(ctx.grant, saved["id"])
    assert final["definition"]["prompt"] == definition["prompt"]
    assert final["revision"] == saved["revision"] + 4


async def test_use_only_requester_cannot_borrow_auto_approval(automations):
    ctx = automations
    bot, _, _ = await bot_schedule(ctx)
    _, actor = await member(ctx, bot, use=True)
    await set_policy(ctx, bot.id)
    _, prepared, _ = await bot_context(ctx, bot=bot, actor=actor)
    tools = capability(ctx.service)
    assert isinstance(tools, AutomationTools)
    assert await tools.bot_schedule_policy(prepared.scope, prepared.scope.root_run_id) == "unavailable"
    with pytest.raises(HTTPException) as error:
        await ctx.service.authorize_tool(prepared.scope, prepared.scope.root_run_id)
    assert error.value.status_code == 403


@pytest.mark.parametrize("source", ["off", "manual", "delegated", "other_bot"])
async def test_scheduled_policy_does_not_invent_authority(automations, source):
    ctx = automations
    bot, saved, binding = await bot_schedule(ctx)
    if source != "off":
        await set_policy(ctx, bot.id)
    admitted = await ctx.service.run_now(ctx.grant, saved["id"], Mutation(
        revision=saved["revision"], request_key=uuid4().hex,
    )) if source == "manual" else await occurrence(ctx, saved, binding)
    assert (await ctx.product.database.claim_next()).id == admitted["turn_id"]
    prepared = await ctx.product.database.admission.prepare(admitted["turn_id"])
    scope = prepared.scope
    if source == "delegated":
        scope = replace(scope, delegation_generated=True)
    elif source == "other_bot":
        scope = replace(scope, bot=replace(scope.bot, bot_id=str(uuid4())))
    with pytest.raises((PermissionError, HTTPException)):
        await ctx.service.authorize_tool(scope, scope.root_run_id)


async def test_old_workflows_do_not_read_or_apply_new_policy(automations, monkeypatch):
    ctx = automations
    bot = (await ctx.product.database.bots.create(
        ctx.product.actor, BotCreate(request_key=uuid4().hex, name="Historical approvals"),
    )).bot
    await set_policy(ctx, bot.id)
    _, _, run = await bot_context(ctx, bot=bot)
    tools = capability(ctx.service)
    assert isinstance(tools.toolset, AbstractToolset)
    definitions = [item.tool_def for item in (await tools.toolset.get_tools(run)).values()]
    monkeypatch.setattr("moyai.automations.product_automation_tools.workflow.in_workflow", lambda: True)
    monkeypatch.setattr("moyai.automations.product_automation_tools.workflow.patched", lambda version: version != BOT_POLICY_VERSION)
    result = await tools.prepare_tools(run, definitions)
    assert next(tool for tool in result if tool.name == "automation_create").kind == "unapproved"

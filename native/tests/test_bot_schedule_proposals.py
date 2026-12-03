"""Real PostgreSQL transaction/authority proof, not app/provider E2E proof."""

import asyncio
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import Literal, cast
from uuid import uuid4

import pytest
from fastapi import HTTPException
from pydantic import ValidationError
from pydantic_ai import Agent, Conversation, DeferredToolRequests, RunContext, RunUsage
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart
from pydantic_ai.models.function import FunctionModel
from pydantic_ai.toolsets import AbstractToolset
from sqlalchemy import func, select, text
from test_bot_authority_fences_postgres import blocked_by, cancel_remaining
from test_bot_automation_tools import bot_context, request
from test_bot_automations import bot_schedule, member
from test_product_automations import (
    admitted_product,
    automations,
    occurrence,
    product_database,
    pytestmark,
)

from moyai.agent import Authority
from moyai.automations import bot_schedule_proposals
from moyai.automations.bot_schedule_proposals import (
    MAX_PENDING,
    BotScheduleCreate,
    BotScheduleDecision,
    BotScheduleProposalInput,
    BotScheduleStateChange,
    BotScheduleUpdate,
)
from moyai.automations.product_automation_models import ProductAutomationOperation as Operation
from moyai.automations.product_automation_tools import capability
from moyai.automations.product_automations import AutomationDefinition, Mutation
from moyai.bot_contracts import BotControl, BotCreate
from moyai.bot_inbox import BotInboxService
from moyai.bot_models import Bot
from moyai.bot_tool_placement import BotToolPlacement
from moyai.contracts import NewMessage, RunScope
from moyai.effects import EffectReceipts
from moyai.models import Effect, Session, Turn, User
from moyai.runtime import Runtime

__all__ = ["admitted_product", "automations", "product_database", "pytestmark"]


async def proposal(ctx, *, bot=None, actor=None, body=None, call="propose"):
    bot, prepared, run = await bot_context(ctx, bot=bot, actor=actor)
    prepared.scope.bot_coordinator_events = prepared.scope.bot_clarifications = True
    body = body or BotScheduleProposalInput(intent=BotScheduleCreate(
        action="create", definition=request(run).definition,
    ))
    receipt = await ctx.service.proposals.propose(prepared.scope, run.run_id, call, body)
    return bot, prepared, body, receipt


async def decide(ctx, bot, identity, decision: Literal["approve", "decline", "cancel"] = "approve", *, grant=None):
    return await ctx.service.proposals.decide(
        grant or ctx.grant, bot.id, identity, BotScheduleDecision(decision=decision),
    )


async def close_turn(ctx, prepared, *, status="completed"):
    async with ctx.product.database.sessions.begin() as db:
        turn = await db.get(Turn, prepared.scope.turn_id)
        session = await db.get(Session, prepared.scope.session_id)
        turn.status = status
        session.status, session.active_turn = "idle", None


async def test_proposal_releases_no_schedule_and_applies_after_turn_finishes(automations):
    ctx = automations
    bot, prepared, body, receipt = await proposal(ctx)
    assert receipt.state == "pending"
    assert not (await ctx.service.listing(ctx.grant, bot_id=bot.id))["automations"]
    duplicate = await ctx.service.proposals.propose(prepared.scope, prepared.scope.root_run_id, "propose", body)
    assert duplicate == receipt
    await close_turn(ctx, prepared)
    first, duplicate = await asyncio.gather(*(decide(ctx, bot, receipt.id) for _ in range(2)))
    assert first == duplicate and first.state == "applied"
    assert first.result.native_state == "paused"
    saved = await ctx.service.preview(ctx.grant, first.result.id)
    assert saved["definition"]["bot_id"] == bot.id
    assert isinstance(body.intent, BotScheduleCreate)
    assert saved["definition"]["prompt"] == body.intent.definition.prompt
    async with ctx.product.database.sessions() as db:
        assert await db.scalar(select(func.count()).select_from(Operation).where(
            Operation.operation_scope == "bot-proposal:" + bot.id,
        )) == 1


async def test_proposal_and_canonical_mutation_roll_back_together(automations, monkeypatch):
    ctx = automations
    bot, _, _, receipt = await proposal(ctx)
    original = ctx.service.proposals._close

    def fail_after_mutation(*args, **kwargs):
        value = original(*args, **kwargs)
        if value.state == "applied":
            raise RuntimeError("Injected loss before transaction commit")
        return value

    with monkeypatch.context() as patch:
        patch.setattr(ctx.service.proposals, "_close", fail_after_mutation)
        with pytest.raises(RuntimeError, match="Injected loss"):
            await decide(ctx, bot, receipt.id)
    assert not (await ctx.service.listing(ctx.grant, bot_id=bot.id))["automations"]
    page = await ctx.service.proposals.listing(ctx.grant, bot.id)
    assert page.proposals[0].state == "pending"
    assert (await decide(ctx, bot, receipt.id)).state == "applied"


async def test_temporary_authority_outage_preserves_pending_review(automations, monkeypatch):
    ctx = automations
    bot, _, _, receipt = await proposal(ctx)

    async def unavailable(*_args):
        raise HTTPException(503, "Source authority temporarily unavailable.")

    with monkeypatch.context() as patch:
        patch.setattr(ctx.service.proposals, "_source", unavailable)
        with pytest.raises(HTTPException) as failure:
            await decide(ctx, bot, receipt.id)
        assert failure.value.status_code == 503
    assert (await ctx.service.proposals.listing(ctx.grant, bot.id)).proposals[0].state == "pending"
    assert (await decide(ctx, bot, receipt.id)).state == "applied"


async def test_use_only_sender_can_propose_but_only_current_configurer_can_review(automations):
    ctx = automations
    bot = (await ctx.product.database.bots.create(
        ctx.product.actor, BotCreate(request_key=uuid4().hex, name="Shared proposals"),
    )).bot
    principal, actor = await member(ctx, bot, use=True)
    bot = await ctx.product.database.bots.read(ctx.product.actor, bot.id)
    _, _, _, receipt = await proposal(ctx, bot=bot, actor=actor)
    for action in (
        ctx.service.proposals.listing(principal.grant, bot.id),
        decide(ctx, bot, receipt.id, grant=principal.grant),
    ):
        with pytest.raises(HTTPException) as failure:
            await action
        assert failure.value.status_code == 403
    inbox = BotInboxService(cast(Runtime, SimpleNamespace(
        database=ctx.product.database, product_identity=ctx.product.adapter,
    )))
    sender_items = await inbox.listing(actor, bot_id=bot.id, view="open", before=None, limit=20)
    assert not sender_items.items
    reviewer_items = await inbox.listing(ctx.product.actor, bot_id=bot.id, view="open", before=None, limit=20)
    item = reviewer_items.items[0].configuration_proposal
    assert item is not None and item.id == receipt.id
    assert (await decide(ctx, bot, receipt.id)).resolved_by == ctx.product.actor.id
    closed = await inbox.listing(ctx.product.actor, bot_id=bot.id, view="closed", before=None, limit=20)
    item = closed.items[0].configuration_proposal
    assert item is not None and item.state == "applied"


async def test_source_identity_revocation_closes_proposal_for_a_still_authorized_reviewer(automations):
    ctx = automations
    bot = (await ctx.product.database.bots.create(
        ctx.product.actor, BotCreate(request_key=uuid4().hex, name="Source revocation"),
    )).bot
    _, actor = await member(ctx, bot, use=True)
    bot = await ctx.product.database.bots.read(ctx.product.actor, bot.id)
    _, _, _, receipt = await proposal(ctx, bot=bot, actor=actor)
    async with ctx.product.database.sessions.begin() as db:
        sender = await db.get(User, actor.id)
        sender.auth_version += 1
    result = await decide(ctx, bot, receipt.id)
    assert result.state == "stale" and result.result is None


async def test_configure_only_reviewer_can_review_without_conversation_access(automations):
    ctx = automations
    bot = (await ctx.product.database.bots.create(
        ctx.product.actor, BotCreate(request_key=uuid4().hex, name="Configuration reviewer"),
    )).bot
    principal, actor = await member(ctx, bot, configure=True)
    bot = await ctx.product.database.bots.read(ctx.product.actor, bot.id)
    _, _, _, receipt = await proposal(ctx, bot=bot)
    inbox = BotInboxService(cast(Runtime, SimpleNamespace(
        database=ctx.product.database, product_identity=ctx.product.adapter,
    )))
    items = await inbox.listing(actor, bot_id=bot.id, view="open", before=None, limit=20)
    assert len(items.items) == 1 and items.items[0].configuration_proposal is not None
    assert (await decide(ctx, bot, receipt.id, grant=principal.grant)).resolved_by == actor.id


@pytest.mark.parametrize("change", ["restart", "pause", "stop", "expire", "revoke"])
async def test_stale_proposals_close_without_mutation(automations, change):
    ctx = automations
    bot, prepared, _, receipt = await proposal(ctx)
    if change in {"restart", "pause"}:
        await ctx.product.database.bots.control(ctx.product.actor, bot.id, BotControl(
            revision=bot.revision, action=change,
        ))
    elif change == "stop":
        await ctx.product.database.stop(ctx.product.actor, prepared.scope.session_id)
    elif change == "revoke":
        from test_product_authority import demote
        await demote(ctx.product)
        # Revoking this shared source/reviewer sign-in refuses the endpoint;
        # a separate test covers source-only revocation with a current reviewer.
        with pytest.raises(HTTPException):
            await decide(ctx, bot, receipt.id)
        return
    else:
        async with ctx.product.database.sessions.begin() as db:
            event = await ctx.service.proposals._event(db, bot.id, receipt.id)
            value = ctx.service.proposals._load(event)
            value.expires_at = (datetime.now(UTC) - timedelta(seconds=1)).isoformat()
            ctx.service.proposals._save(event, value)
    result = await decide(ctx, bot, receipt.id)
    assert result.state == "stale" and result.reason and result.result is None
    assert not (await ctx.service.listing(ctx.grant, bot_id=bot.id))["automations"]


@pytest.mark.parametrize("lock_row", ["bot", "session"])
@pytest.mark.parametrize("expired", [False, True])
async def test_schedule_expiry_is_rechecked_after_real_source_fence_wait(
    automations, monkeypatch, lock_row, expired,
):
    ctx = automations
    bot, prepared, _, receipt = await proposal(ctx)
    await close_turn(ctx, prepared)
    database, proposals = ctx.product.database, ctx.service.proposals
    async with database.sessions() as db:
        value = proposals._load(await proposals._event(db, bot.id, receipt.id))
        expiry = datetime.fromisoformat(value.expires_at)
    clock = [expiry - timedelta(seconds=1)]

    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return clock[0]

    monkeypatch.setattr(bot_schedule_proposals, "datetime", Clock)
    entered = asyncio.Event()
    source = proposals._source

    async def observed_source(db, turn):
        entered.set()
        await source(db, turn)

    monkeypatch.setattr(proposals, "_source", observed_source)
    applying = None
    try:
        async with database.sessions.begin() as holder:
            await holder.get(
                Bot if lock_row == "bot" else Session,
                bot.id if lock_row == "bot" else prepared.scope.session_id,
                with_for_update=True,
            )
            pid = await holder.scalar(text("SELECT pg_backend_pid()"))
            applying = asyncio.create_task(decide(ctx, bot, receipt.id))
            await blocked_by(holder, applying, pid)
            assert entered.is_set(), "Approval must cross the actual source fence."
            if expired:
                clock[0] = expiry
        result = await asyncio.wait_for(applying, 15)
    finally:
        await cancel_remaining(applying)
    assert result.state == ("stale" if expired else "applied")
    assert (await decide(ctx, bot, receipt.id)) == result
    inventory = (await ctx.service.listing(ctx.grant, bot_id=bot.id))["automations"]
    assert len(inventory) == int(not expired)
    if expired:
        assert result.result is None and result.reason == "This proposal expired. Request a new proposal."
    async with database.sessions() as db:
        assert await db.scalar(select(func.count()).select_from(Operation).where(
            Operation.operation_scope == "bot-proposal:" + bot.id,
        )) == int(not expired)


async def test_stop_closes_completed_source_proposals_and_new_input_cannot_revive_them(automations):
    ctx = automations
    bot, prepared, _, receipt = await proposal(ctx)
    await close_turn(ctx, prepared)
    await ctx.product.database.stop(ctx.product.actor, prepared.scope.session_id)
    await ctx.product.database.bot_execution.submit(
        ctx.product.actor, bot.id, NewMessage(prompt="A separate new request.", request_key=uuid4().hex),
    )
    result = await decide(ctx, bot, receipt.id)
    assert result.state == "stale" and "stopped" in result.reason
    assert result.result is None


@pytest.mark.parametrize("control", ["stop", "restart"])
async def test_lifecycle_races_approval_without_reviving_a_closed_proposal(automations, control):
    ctx = automations
    bot, prepared, _, receipt = await proposal(ctx)
    await close_turn(ctx, prepared)
    transition = (
        ctx.product.database.stop(ctx.product.actor, prepared.scope.session_id) if control == "stop" else
        ctx.product.database.bots.control(ctx.product.actor, bot.id, BotControl(revision=bot.revision, action="restart"))
    )
    _, result = await asyncio.wait_for(asyncio.gather(transition, decide(ctx, bot, receipt.id)), timeout=10)
    assert result.state in {"applied", "stale"}
    assert (await decide(ctx, bot, receipt.id)).state == result.state
    inventory = (await ctx.service.listing(ctx.grant, bot_id=bot.id))["automations"]
    assert len(inventory) == int(result.state == "applied")

@pytest.mark.parametrize("action", ["update", "enable", "pause", "retire"])
async def test_targets_use_canonical_revision_and_bot_scope(automations, action):
    ctx = automations
    bot, saved, _ = await bot_schedule(ctx, activate=False)
    preview = await ctx.service.preview(ctx.grant, saved["id"])
    body = BotScheduleProposalInput(intent=(
        BotScheduleUpdate(
            action="update", automation_id=saved["id"], revision=saved["revision"],
            definition=AutomationDefinition.model_validate({
                **preview["definition"], "prompt": "Updated exact instructions.",
            }),
        ) if action == "update" else BotScheduleStateChange(
            action=action, automation_id=saved["id"], revision=saved["revision"],
        )
    ))
    _, _, _, receipt = await proposal(ctx, bot=bot, body=body)
    result = await decide(ctx, bot, receipt.id)
    assert result.state == "applied" and result.result.revision == saved["revision"] + 1
    assert result.result.native_state == {"enable": "active", "retire": "deleted"}.get(action, "paused")


async def test_changed_target_closes_visibly_and_cross_bot_target_is_refused(automations):
    ctx = automations
    bot, saved, _ = await bot_schedule(ctx, activate=False)
    body = BotScheduleProposalInput(intent=BotScheduleStateChange(
        action="enable", automation_id=saved["id"], revision=saved["revision"],
    ))
    _, prepared, _, receipt = await proposal(ctx, bot=bot, body=body)
    await ctx.service.mutate(ctx.grant, "pause", saved["id"], Mutation(
        revision=saved["revision"], request_key=uuid4().hex,
    ))
    assert (await decide(ctx, bot, receipt.id)).state == "stale"
    await close_turn(ctx, prepared)
    with pytest.raises(HTTPException) as failure:
        await proposal(ctx, body=body)
    assert failure.value.status_code == 404


async def test_cancellation_races_application_and_duplicate_decisions_share_outcome(automations):
    ctx = automations
    bot, _, _, receipt = await proposal(ctx)
    results = await asyncio.gather(decide(ctx, bot, receipt.id, "cancel"), decide(ctx, bot, receipt.id))
    assert results[0] == results[1]
    state = results[0].state
    assert state in {"applied", "cancelled"}
    inventory = (await ctx.service.listing(ctx.grant, bot_id=bot.id))["automations"]
    assert len(inventory) == int(state == "applied")
    assert (await decide(ctx, bot, receipt.id, "decline")).state == state


async def test_identity_payload_bound_and_pending_count_bounded(automations):
    ctx = automations
    bot, prepared, body, first = await proposal(ctx)
    changed = body.model_copy(update={"supersedes": first.id})
    with pytest.raises(HTTPException) as failure:
        await ctx.service.proposals.propose(prepared.scope, prepared.scope.root_run_id, "propose", changed)
    assert failure.value.status_code == 409
    for n in range(MAX_PENDING - 1):
        await ctx.service.proposals.propose(prepared.scope, prepared.scope.root_run_id, f"proposal-{n}", body)
    with pytest.raises(HTTPException, match="ten pending"):
        await ctx.service.proposals.propose(prepared.scope, prepared.scope.root_run_id, "overflow", body)
    replacement = await ctx.service.proposals.propose(prepared.scope, prepared.scope.root_run_id, "replace", changed)
    page = await ctx.service.proposals.listing(ctx.grant, bot.id)
    assert sum(value.state == "pending" for value in page.proposals) == MAX_PENDING
    assert next(value for value in page.proposals if value.id == first.id).state == "cancelled"
    assert replacement.state == "pending"
    assert len((await ctx.service.proposals.listing(ctx.grant, bot.id, limit=3)).proposals) == 3


async def test_bot_definition_cannot_smuggle_personal_or_repository_authority(automations):
    ctx = automations
    bot, prepared, body, _ = await proposal(ctx)
    assert isinstance(body.intent, BotScheduleCreate)
    definition = body.intent.definition.model_copy(update={"repo_url": "https://github.com/example/repo"})
    bad = body.model_copy(update={"intent": body.intent.model_copy(update={"definition": definition})})
    with pytest.raises(ValidationError):
        await ctx.service.proposals.propose(prepared.scope, prepared.scope.root_run_id, "bad", bad)
    assert len((await ctx.service.proposals.listing(ctx.grant, bot.id)).proposals) == 1


async def test_native_sdk_records_proposal_without_deferred_approval_or_external_effect(automations):
    ctx = automations
    bot, prepared, run = await bot_context(ctx)
    prepared.scope.bot_clarifications = prepared.scope.bot_coordinator_events = True
    body = BotScheduleProposalInput(intent=BotScheduleCreate(action="create", definition=request(run).definition))
    calls = 0

    def respond(_messages, info):
        nonlocal calls
        calls += 1
        assert "automation_propose" in {tool.name for tool in info.function_tools}
        return ModelResponse(parts=[
            ToolCallPart("automation_propose", body.model_dump(mode="json"), tool_call_id="propose")
            if calls == 1 else TextPart("The proposal is ready for a configurer.")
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
    assert result.output == "The proposal is ready for a configurer."
    returned = next(
        part for message in result.conversation.messages for part in message.parts
        if isinstance(part, ToolReturnPart) and part.tool_call_id == "propose"
    )
    assert returned.outcome == "success"
    assert len((await ctx.service.proposals.listing(ctx.grant, bot.id)).proposals) == 1
    async with ctx.product.database.sessions() as db:
        assert await db.scalar(select(func.count()).select_from(Effect).where(
            Effect.turn_id == prepared.scope.turn_id,
        )) == 0


@pytest.mark.parametrize("source", ["human", "old", "scheduled"])
async def test_proposal_inventory_only_advertises_supported_human_inputs(automations, source):
    ctx = automations
    if source == "scheduled":
        _, saved, binding = await bot_schedule(ctx)
        admitted = await occurrence(ctx, saved, binding)
        assert (await ctx.product.database.claim_next()).id == admitted["turn_id"]
        prepared = await ctx.product.database.admission.prepare(admitted["turn_id"])
        run = RunContext(
            deps=prepared.scope, usage=RunUsage(), run_id=prepared.scope.root_run_id,
            model=FunctionModel(lambda *_: ModelResponse(parts=[TextPart("Done")])),
        )
    else:
        _, prepared, run = await bot_context(ctx)
    if source != "old":
        prepared.scope.bot_clarifications = prepared.scope.bot_coordinator_events = True
    tools = capability(ctx.service)
    assert isinstance(tools.toolset, AbstractToolset)
    definitions = [item.tool_def for item in (await tools.toolset.get_tools(run)).values()]
    definitions = await tools.prepare_tools(run, definitions)
    assert ("automation_propose" in {definition.name for definition in definitions}) == (source == "human")

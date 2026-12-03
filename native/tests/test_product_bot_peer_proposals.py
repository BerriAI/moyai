"""Disposable PostgreSQL/SDK checks; not actual-app or live-provider E2E proof."""

import asyncio
from dataclasses import replace
from types import SimpleNamespace
from typing import Literal
from uuid import UUID, uuid4

import pytest
from fastapi import HTTPException
from sqlalchemy import select, text
from test_bot_automation_tools import bot_context
from test_bot_automations import bot_schedule, member
from test_bot_peer_requests import decision
from test_bot_schedule_proposals import close_turn
from test_product_automations import admitted_product, automations, occurrence, product_database, pytestmark

from moyai.bot_contracts import BotControl, BotCreate
from moyai.bot_peer_models import BotPeerGrant, BotPeerRequest
from moyai.bot_peer_proposals import BotPeerProposalDecision, BotPeerProposalInput
from moyai.bot_peer_request_contracts import BotPeerRequestEdit
from moyai.bot_peer_tools import BotPeerTools
from moyai.models import User

__all__ = ["admitted_product", "automations", "product_database", "pytestmark"]


async def proposal(ctx, *, source=None, sender=None, target=None, action: Literal["request", "cancel"] = "request"):
    source, prepared, run = await bot_context(ctx, bot=source, actor=sender)
    prepared.scope.bot_clarifications = prepared.scope.bot_coordinator_events = True
    service = ctx.product.database.bot_peer_requests.proposals
    body = BotPeerProposalInput(target_bot_id=UUID(target) if target else uuid4(), action=action, reason="Help releases")
    receipt = await service.propose(prepared.scope, run.run_id, "propose", body)
    return SimpleNamespace(source=source, prepared=prepared, run=run, service=service, body=body, receipt=receipt)


async def resolve(ctx, value, *, choice: Literal["approve", "decline", "cancel"] = "approve", reviewer=None):
    return await value.service.decide(
        reviewer or ctx.product.actor, value.source.id, value.receipt.id,
        BotPeerProposalDecision(decision=choice, acknowledge_audience=True),
    )


@pytest.mark.parametrize("choice", ["approve", "cancel"])
async def test_concurrent_reviewers_serialize_one_source_disclosure(automations, choice):
    ctx = automations
    source = (await ctx.product.database.bots.create(ctx.product.actor, BotCreate(
        request_key=uuid4().hex, name="Source",
    ))).bot
    _, configurer = await member(ctx, source, configure=True)
    value = await proposal(ctx, source=source)
    await close_turn(ctx, value.prepared)
    results = await asyncio.wait_for(asyncio.gather(
        resolve(ctx, value), resolve(ctx, value, choice=choice, reviewer=configurer),
        resolve(ctx, value),
    ), 20)
    assert all(result == results[0] for result in results)
    assert results[0].state in {"applied", "cancelled"}
    async with ctx.product.database.sessions() as db:
        rows = list(await db.scalars(select(BotPeerRequest)))
        assert len(rows) == int(results[0].state == "applied")
        if rows:
            assert rows[0].revision == 1


@pytest.mark.parametrize("control", ["stop", "restart"])
async def test_lifecycle_and_approval_share_one_source_fence(automations, control):
    ctx = automations
    value = await proposal(ctx)
    await close_turn(ctx, value.prepared)

    async def stop():
        if control == "stop":
            return await ctx.product.database.stop(ctx.product.actor, value.prepared.scope.session_id)
        current = await ctx.product.database.bots.read(ctx.product.actor, value.source.id)
        return await ctx.product.database.bots.control(ctx.product.actor, current.id, BotControl(
            revision=current.revision, action="restart",
        ))

    results = await asyncio.wait_for(asyncio.gather(stop(), resolve(ctx, value), return_exceptions=True), 20)
    assert all(not isinstance(result, Exception) or isinstance(result, HTTPException)
               and result.status_code == 409 for result in results)
    final = await resolve(ctx, value)
    assert final.state in {"applied", "stale"}
    async with ctx.product.database.sessions() as db:
        assert len(list(await db.scalars(select(BotPeerRequest)))) == int(final.state == "applied")


@pytest.mark.parametrize("change", ["native_auth", "removed", "shared", "ineligible"])
async def test_original_sender_revocation_prevents_disclosure(automations, change):
    ctx = automations
    source = (await ctx.product.database.bots.create(ctx.product.actor, BotCreate(
        request_key=uuid4().hex, name="Source",
    ))).bot
    _, sender = await member(ctx, source, use=True)
    value = await proposal(ctx, source=source, sender=sender)
    if change == "native_auth":
        async with ctx.product.database.sessions.begin() as db:
            user = await db.get(User, sender.id)
            user.auth_version += 1
    else:
        async with ctx.product.source.begin() as db:
            if change == "removed":
                await db.execute(text("DELETE FROM moyai.users WHERE id=:id"), {"id": sender.id})
            elif change == "shared":
                await db.execute(text("UPDATE moyai.users SET kind='shared' WHERE id=:id"), {"id": sender.id})
            else:
                await db.execute(text("UPDATE moyai.users SET email='outside@external.test' WHERE id=:id"), {"id": sender.id})
    assert (await resolve(ctx, value)).state == "stale"
    async with ctx.product.database.sessions() as db:
        assert list(await db.scalars(select(BotPeerRequest))) == []


async def test_temporary_authority_failure_keeps_proposal_pending(automations, monkeypatch):
    import moyai.bot_peer_proposals as proposals

    ctx = automations
    value = await proposal(ctx)

    async def unavailable(*_args):
        raise HTTPException(503, "Source authority temporarily unavailable.")

    with monkeypatch.context() as patch:
        patch.setattr(proposals, "source_fence", unavailable)
        with pytest.raises(HTTPException) as error:
            await resolve(ctx, value)
        assert error.value.status_code == 503
    assert (await value.service.listing(ctx.product.actor, value.source.id)).proposals[0].state == "pending"
    assert (await resolve(ctx, value)).state == "applied"


async def test_cancellation_proposal_races_target_approval_without_partial_grants(automations):
    ctx = automations
    source = (await ctx.product.database.bots.create(ctx.product.actor, BotCreate(
        request_key=uuid4().hex, name="Source",
    ))).bot
    _, other = await member(ctx, source, use=True)
    target = (await ctx.product.database.bots.create(other, BotCreate(
        request_key=uuid4().hex, name="Target",
    ))).bot
    requests = ctx.product.database.bot_peer_requests
    await requests.edit(ctx.product.actor, source.id, target.id, BotPeerRequestEdit(
        revision=0, action="request", reason="Initial request", acknowledge_audience=True,
    ))
    value = await proposal(ctx, source=source, target=target.id, action="cancel")
    review = (await requests.reviews(other)).items[0]
    results = await asyncio.wait_for(asyncio.gather(
        resolve(ctx, value), requests.decide(other, target.id, review.id, decision(review)), return_exceptions=True,
    ), 20)
    assert all(not isinstance(result, Exception) or isinstance(result, HTTPException)
               and result.status_code == 409 for result in results)
    final = await resolve(ctx, value)
    status = await requests.status(ctx.product.actor, source.id, target.id)
    assert (final.state, status.state) in {("applied", "cancelled"), ("stale", "granted")}
    async with ctx.product.database.sessions() as db:
        grants = list(await db.scalars(select(BotPeerGrant).where(BotPeerGrant.revoked.is_(False))))
        assert len(grants) == int(status.state == "granted")


@pytest.mark.parametrize("source", ["human", "old", "child", "scheduled"])
async def test_proposal_inventory_requires_current_attributed_coordinator(automations, source):
    ctx = automations
    if source == "scheduled":
        _, saved, binding = await bot_schedule(ctx)
        admitted = await occurrence(ctx, saved, binding)
        assert (await ctx.product.database.claim_next()).id == admitted["turn_id"]
        prepared = await ctx.product.database.admission.prepare(admitted["turn_id"])
    else:
        _, prepared, _ = await bot_context(ctx)
    if source != "old":
        prepared.scope.bot_clarifications = prepared.scope.bot_coordinator_events = True
    if source == "child":
        prepared.scope = replace(prepared.scope, delegation_depth=1)
    from pydantic_ai import RunContext, RunUsage
    from pydantic_ai.messages import ModelResponse, TextPart
    from pydantic_ai.models.function import FunctionModel

    run = RunContext(
        deps=prepared.scope, usage=RunUsage(), run_id=prepared.scope.root_run_id,
        model=FunctionModel(lambda *_: ModelResponse(parts=[TextPart("Done")])),
    )
    capability = BotPeerTools(ctx.product.database)
    definitions = [tool.tool_def for tool in (await capability.tools.get_tools(run)).values()]
    definitions = await capability.prepare_tools(run, definitions)
    assert ("bot_peer_propose_request" in {tool.name for tool in definitions}) == (source == "human")
    assert ("bot_peer_request_access" in {tool.name for tool in definitions}) == (source == "old")

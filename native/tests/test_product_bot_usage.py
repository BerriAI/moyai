"""Real PostgreSQL admission/receipts with a controlled provider; app proof is separate."""

import asyncio
import json
import os
from datetime import UTC, datetime

import httpx2
import pytest
from fastapi import HTTPException
from sqlalchemy import select, update
from test_bot_inbox import waiting
from test_bot_inference import shared_bot
from test_inference_usage import WireStream, payload
from test_product_authority import admitted_product
from test_product_inference import inference, perform

from moyai.bot_contracts import BotControl
from moyai.bot_models import BotChange
from moyai.bot_usage import BotBudgetEdit, BotBudgetReached, BotUsageService, month
from moyai.contracts import NewMessage
from moyai.delegation import DelegationService
from moyai.inference_usage import InferenceUsage
from moyai.product_inference import ProductInferenceRequest

__all__ = ["admitted_product", "inference"]
pytestmark = pytest.mark.skipif(not os.getenv("MOYAI_TEST_POSTGRES"), reason="Disposable PostgreSQL required.")


@pytest.fixture(autouse=True)
def receipt_deadline(monkeypatch):
    monkeypatch.setattr("moyai.inference_usage.WRITE_TIMEOUT_SECONDS", 10.0)


async def limit(ctx, bot_id, amount):
    usage = BotUsageService(ctx.product.database)
    current = await usage.report(ctx.product.actor, bot_id)
    return await usage.edit(ctx.product.actor, bot_id, BotBudgetEdit(revision=current.revision, limit_usd=amount))


async def test_parked_answer_survives_budget_rejection_and_accepted_retry(inference):
    ctx = inference
    member, bot = await shared_bot(ctx)
    db = ctx.product.database
    prepared = await db.admission.prepare(ctx.turn.id)
    prepared.scope.bot_questions = True
    await waiting(ctx.product, prepared)
    await db.settle(ctx.turn.id)
    reply = NewMessage(prompt="Blue", reply_to=ctx.turn.id, request_key="answer")
    await limit(ctx, bot.id, "0")
    with pytest.raises(HTTPException) as denied:
        await db.bot_execution.submit(member, bot.id, reply)
    assert denied.value.status_code == 409 and await db.claim_next() is None
    await limit(ctx, bot.id, "1")
    accepted = await db.bot_execution.submit(member, bot.id, reply)
    await limit(ctx, bot.id, "0")
    assert (await db.bot_execution.submit(member, bot.id, reply)).id == accepted.id


async def test_zero_blocks_dispatch_and_new_input_but_keeps_original_receipt_and_result_access(inference):
    ctx = inference
    member, bot = await shared_bot(ctx)
    before = ctx.turn
    report = await limit(ctx, bot.id, "0")
    assert report.state == "reached" and report.limit_supported
    with pytest.raises(BotBudgetReached):
        await perform(ctx)
    assert ctx.calls == []
    with pytest.raises(HTTPException) as blocked:
        await ctx.product.database.bot_execution.submit(member, bot.id, NewMessage(prompt="New", request_key="new"))
    assert blocked.value.status_code == 409
    duplicate = await ctx.product.database.bot_execution.submit(
        member, bot.id, NewMessage(prompt="A bounded task.", request_key="member"),
    )
    assert duplicate.id == before.id
    await ctx.product.database.authorize_scope(ctx.scope)
    async with ctx.product.database.sessions() as db:
        assert not list(await db.scalars(select(ProductInferenceRequest)))
    raised = await limit(ctx, bot.id, "1")
    assert raised.state == "available"
    assert (await perform(ctx)).status_code == 200
    assert len(ctx.calls) == 1


async def test_exact_creator_budget_covers_child_and_old_coordinator_after_restart(inference):
    ctx = inference
    _, bot = await shared_bot(ctx)
    await limit(ctx, bot.id, "0.240000")
    await perform(ctx, logical="parent", cost="0.120000001")
    await DelegationService(ctx.product.database).start(ctx.scope, "child", "Bounded child.")
    ctx.turn = await ctx.product.database.claim_next()
    ctx.scope = (await ctx.product.database.admission.prepare(ctx.turn.id)).scope
    await perform(ctx, logical="child", cost="0.120000001")
    service = BotUsageService(ctx.product.database)
    report = await service.report(ctx.product.actor, bot.id)
    assert report.total.cost_usd_exact == "0.240000002" and report.total.sessions == 2
    assert report.total.priced_requests == 2 and report.state == "reached"
    with pytest.raises(BotBudgetReached):
        await perform(ctx, logical="too-much")
    assert len(ctx.calls) == 2
    current = await ctx.product.database.bots.read(ctx.product.actor, bot.id)
    await ctx.product.database.bots.control(ctx.product.actor, bot.id, BotControl(
        revision=current.revision, action="restart",
    ))
    after = await service.report(ctx.product.actor, bot.id)
    assert after.total == report.total and after.state == "reached"
    assert len(after.models) == len(after.daily) == 1


async def test_unpriced_finished_request_blocks_until_recorded_receipt_recovers(inference):
    ctx = inference
    _, bot = await shared_bot(ctx)
    await limit(ctx, bot.id, "1")
    await perform(ctx, cost=None)
    service = BotUsageService(ctx.product.database)
    unpriced = await service.report(ctx.product.actor, bot.id)
    assert unpriced.total.cost_usd_exact is None
    assert unpriced.unsettled_requests == 1 and unpriced.state == "awaiting_prices"
    with pytest.raises(BotBudgetReached):
        await perform(ctx, logical="blocked")
    # Exercise the same ledger fields written by receipt recovery, without
    # pretending a synthetic receipt proves real provider recovery.
    async with ctx.product.database.sessions.begin() as db:
        await db.execute(update(ProductInferenceRequest).values(cost_usd="0.25", cost_source="gateway"))
        await db.execute(update(InferenceUsage).values(cost_usd="0.25", cost_status="actual", cost_source="gateway"))
    reconciled = await service.report(ctx.product.actor, bot.id)
    assert reconciled.state == "available" and reconciled.total.cost_usd_exact == "0.25"
    assert len(ctx.calls) == 1


async def test_inflight_can_finish_over_threshold_but_no_later_request_dispatches(inference):
    ctx = inference
    _, bot = await shared_bot(ctx)
    await limit(ctx, bot.id, "0.1")
    arrived, release = asyncio.Event(), asyncio.Event()
    count = 0

    async def slow(_request):
        nonlocal count
        count += 1
        if count == 2:
            arrived.set()
        await release.wait()
        return httpx2.Response(200, stream=WireStream(json.dumps(payload(cost="0.12")).encode()),
                               headers={"content-type": "application/json"})

    tasks = [asyncio.create_task(perform(ctx, logical=f"parallel-{i}", handler=slow)) for i in range(2)]
    try:
        await asyncio.wait_for(arrived.wait(), 15)
        active = await BotUsageService(ctx.product.database).report(ctx.product.actor, bot.id)
        assert active.in_flight_requests == 2 and active.total.cost_usd_exact is None
        # A concurrent administrator may lower the limit without discarding paid responses.
        await limit(ctx, bot.id, "0")
    finally:
        release.set()
        results = await asyncio.gather(*tasks)
    assert all(response.status_code == 200 for response in results)
    final = await BotUsageService(ctx.product.database).report(ctx.product.actor, bot.id)
    assert final.total.cost_usd_exact == "0.24" and final.state == "reached"
    with pytest.raises(BotBudgetReached):
        await perform(ctx, logical="after")
    assert len(ctx.calls) == 2
    await ctx.product.database.authorize_scope(ctx.scope)


async def test_limit_revision_audit_unlimited_and_next_month(inference):
    ctx = inference
    _, bot = await shared_bot(ctx)
    service = BotUsageService(ctx.product.database)
    saved = await limit(ctx, bot.id, "0.1")
    with pytest.raises(HTTPException) as stale:
        await service.edit(ctx.product.actor, bot.id, BotBudgetEdit(revision=saved.revision - 1, limit_usd=None))
    assert stale.value.status_code == 409
    await perform(ctx, cost="0.12")
    assert (await service.report(ctx.product.actor, bot.id)).state == "reached"
    async with ctx.product.database.sessions() as db:
        audit = await db.get(BotChange, (bot.id, saved.revision))
        assert audit.actor_id == ctx.product.actor.id and audit.action == "model_budget"
        assert json.loads(ctx.product.database.security.unseal(audit.detail))["limit_usd"] == "0.1"
    # The calendar clock selects receipt admission time, not price recovery time.
    prior = month(datetime.now(UTC)).start.replace(year=2025).isoformat()
    async with ctx.product.database.sessions.begin() as db:
        await db.execute(update(InferenceUsage).values(created_at=prior))
        await db.execute(update(ProductInferenceRequest).values(created_at=prior))
    reset = await service.report(ctx.product.actor, bot.id)
    assert reset.total.requests == 0 and reset.state == "available"
    assert (await limit(ctx, bot.id, None)).state == "unlimited"


async def test_personal_spend_and_proven_unsent_requests_do_not_consume_bot_limit(inference):
    ctx = inference
    await perform(ctx, logical="personal", cost="99")
    _, bot = await shared_bot(ctx)
    await limit(ctx, bot.id, "1")

    async def unsent(_request):
        raise httpx2.ConnectError("Synthetic known-unsent request.")

    with pytest.raises(httpx2.ConnectError):
        await perform(ctx, logical="unsent", handler=unsent)
    report = await BotUsageService(ctx.product.database).report(ctx.product.actor, bot.id)
    assert report.total.requests == 0 and report.state == "available"
    assert report.unsettled_requests == report.in_flight_requests == 0
    await perform(ctx, logical="bot", cost="0.1")
    report = await BotUsageService(ctx.product.database).report(ctx.product.actor, bot.id)
    assert report.total.cost_usd_exact == "0.1" and report.total.requests == 1

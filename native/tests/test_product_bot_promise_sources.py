"""Deferred Slack source checks on PostgreSQL; controlled SDK responses, not live proof."""

from datetime import UTC, datetime, timedelta

import pytest
from fastapi import HTTPException
from sqlalchemy import select, text
from test_bot_promises import commitment
from test_delegated_sessions import finish
from test_product_bot_slack import admit, admitted_product, linked_bot, pytestmark, slack_sdk

from moyai.bot_promise_models import BotPromiseWake

__all__ = ["admitted_product", "linked_bot", "pytestmark", "slack_sdk"]


@pytest.mark.parametrize("profile", ["healthy", "disabled", "unavailable"])
async def test_due_promise_refreshes_its_original_slack_sender_without_restoring_revoked_access(
    linked_bot, slack_sdk, profile,
):
    ctx = linked_bot
    turn = await admit(ctx)
    assert (await ctx.product.database.claim_next()).id == turn.id
    prepared = await ctx.product.database.admission.prepare(turn.id)
    bot = await ctx.product.database.bots.read(ctx.product.actor, ctx.bot.bot_id)
    _, _, _, _, promise = await commitment(ctx.product, ctx.product.actor, bot=bot, scope=prepared.scope)
    await finish(ctx.product, prepared, "The requested commitment is recorded.")
    async with ctx.product.source.begin() as db:
        await db.execute(text(
            "UPDATE moyai.users SET profile_checked_at=:stamp,profile_next_check=0 WHERE id=:source"
        ), {"source": ctx.source, "stamp": (datetime.now(UTC) - timedelta(days=2)).isoformat()})
    if profile == "disabled":
        slack_sdk.profile_overrides = {"deleted": True}
    elif profile == "unavailable":
        slack_sdk.error = "ratelimited"
    before = len(slack_sdk.calls)
    service = ctx.product.database.bot_promises.wakes
    at = datetime.fromisoformat(promise.due_at)
    if profile == "unavailable":
        with pytest.raises(HTTPException) as unavailable:
            await service.step(promise.id, at)
        assert unavailable.value.status_code == 503
        async with ctx.product.database.sessions() as db:
            assert not list(await db.scalars(select(BotPromiseWake)))
        slack_sdk.error = None
    await service.step(promise.id, at)
    assert any(method == "users.info" for method, _ in slack_sdk.calls[before:])
    async with ctx.product.database.sessions() as db:
        wake = (await db.scalars(select(BotPromiseWake))).one()
        if profile == "disabled":
            assert wake.status == "blocked" and wake.turn_id is None
        else:
            assert wake.status == "admitted" and wake.turn_id is not None
    assert slack_sdk.messages == []

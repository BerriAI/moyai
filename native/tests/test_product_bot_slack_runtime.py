"""Canonical PostgreSQL profile maintenance through the transport dispatcher."""

import os
from datetime import UTC, datetime, timedelta

import pytest
from fastapi import HTTPException
from sqlalchemy import select, text, update
from test_bot_slack_inputs import intake, message
from test_delegated_sessions import finish
from test_product_bot_slack import admitted_product, linked_bot, slack_sdk

from moyai.bot_slack_models import BotSlackInboxSchedule, BotSlackTurnSource
from moyai.bot_slack_runtime import BotSlackRuntime
from moyai.delegation import DelegationService
from moyai.models import Turn

__all__ = ["admitted_product", "linked_bot", "slack_sdk"]
pytestmark = pytest.mark.skipif(not os.getenv("MOYAI_TEST_POSTGRES"), reason="Disposable PostgreSQL required.")


async def make_stale(ctx):
    async with ctx.product.source.begin() as db:
        await db.execute(text("UPDATE moyai.users SET profile_checked_at=:stamp WHERE id=:id"), {
            "id": ctx.source, "stamp": (datetime.now(UTC) - timedelta(days=2)).isoformat(),
        })
    async with ctx.product.database.sessions.begin() as db:
        await db.execute(update(BotSlackInboxSchedule).values(next_attempt=""))
        await db.execute(update(BotSlackTurnSource).values(stage_next_attempt=""))


async def test_dispatcher_refreshes_stale_sender_and_keeps_child_authority_live(linked_bot, slack_sdk):
    ctx, database = linked_bot, linked_bot.product.database
    service = BotSlackRuntime(ctx.ctx)
    key = await intake(database, ctx.bot.bot_id, message(kind="message", channel="DIRECT01"))
    await make_stale(ctx)
    await service.inputs()
    async with database.sessions() as db:
        root, = list(await db.scalars(select(Turn)))
    assert (await database.claim_next()).id == root.id
    parent = await database.admission.prepare(root.id)
    await DelegationService(database).start(parent.scope, "child", "Check the release.")
    child = await database.claim_next()
    prepared = await database.admission.prepare(child.id)
    await finish(ctx.ctx, parent, "The child is running.")
    await make_stale(ctx)
    assert key in await service.pending(profiles=True)
    await service.refresh()
    await database.authorize_scope(prepared.scope)
    assert len([method for method, _ in slack_sdk.calls if method == "users.info"]) == 2
    slack_sdk.profile_overrides = {"deleted": True}
    await make_stale(ctx)
    await service.refresh()
    with pytest.raises((PermissionError, HTTPException)):
        await database.authorize_scope(prepared.scope)


async def test_profile_outage_during_publication_retries_without_suppressing_result(linked_bot, slack_sdk):
    from moyai.models import Delivery

    ctx, database = linked_bot, linked_bot.product.database
    service = BotSlackRuntime(ctx.ctx)
    await intake(database, ctx.bot.bot_id, message(kind="message", channel="DIRECT01"))
    await service.inputs()
    root = await database.claim_next()
    await finish(ctx.ctx, await database.admission.prepare(root.id), "The release is ready.")
    await make_stale(ctx)
    slack_sdk.error = "ratelimited"
    slack_sdk.error_headers = {"Retry-After": "120"}
    await service.outputs()
    async with database.sessions() as db:
        assert not list(await db.scalars(select(Delivery)))
        source = await db.get(BotSlackTurnSource, root.id)
        delay = (datetime.fromisoformat(source.stage_next_attempt) - datetime.now(UTC)).total_seconds()
        assert 110 < delay <= 120
    slack_sdk.error = None
    await make_stale(ctx)
    await service.outputs()
    async with database.sessions() as db:
        delivered, = list(await db.scalars(select(Delivery)))
        assert delivered.status == "sent"
    assert len(slack_sdk.messages) == 1

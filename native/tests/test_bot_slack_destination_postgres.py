"""PostgreSQL transaction boundaries using synthetic Slack, not live proof."""

import asyncio
import os

import pytest
from fastapi import HTTPException
from test_product_bot_slack import admitted_product, linked_bot, slack_sdk
from test_product_bot_slack_outbox import prepared, staged, status

from moyai.bot_contracts import BotControl
from moyai.bot_slack_contracts import BotSlackChannelSelection
from moyai.bot_slack_delivery import BotSlackDelivery

__all__ = ["admitted_product", "linked_bot", "slack_sdk"]
pytestmark = pytest.mark.skipif(not os.getenv("MOYAI_TEST_POSTGRES"), reason="Disposable PostgreSQL required.")


@pytest.mark.parametrize("phase", ["info", "join"])
async def test_channel_setup_rechecks_configuration_after_unlocked_provider_io(linked_bot, slack_sdk, phase):
    ctx = linked_bot
    service, actor, view = ctx.product.database.bot_slack, ctx.product.actor, ctx.bot
    slack_sdk.hold_channel = phase
    task = asyncio.create_task(service.select_channels(actor, view.bot_id, BotSlackChannelSelection(
        revision=view.revision, channel_ids=["CPUBLIC1"], acknowledge_channel_readers=True,
    )))
    try:
        await asyncio.wait_for(slack_sdk.channel_entered.wait(), 5)
        await asyncio.wait_for(ctx.product.database.bots.control(
            actor, view.bot_id, BotControl(revision=view.revision, action="pause"),
        ), 3)
    finally:
        slack_sdk.channel_release.set()
    with pytest.raises(HTTPException) as stale:
        await task
    assert stale.value.status_code == 409
    assert (await service.view(actor, view.bot_id)).selected_channels == []
    assert any(method == "conversations.join" for method, _ in slack_sdk.calls) == (phase == "join")


async def test_channel_revocation_commits_during_send_and_late_receipt_survives(linked_bot, slack_sdk):
    ctx = linked_bot
    view = await ctx.product.database.bot_slack.select_channels(
        ctx.product.actor, ctx.bot.bot_id, BotSlackChannelSelection(
            revision=ctx.bot.revision, channel_ids=["CPUBLIC1"], acknowledge_channel_readers=True,
        ),
    )
    ready = await prepared(ctx)
    _, _, row = await staged(ctx, ready.scope, "CPUBLIC1")
    slack_sdk.post_mode = "hold"
    task = asyncio.create_task(BotSlackDelivery(ctx.ctx).deliver(row))
    try:
        await asyncio.wait_for(slack_sdk.post_entered.wait(), 5)
        await asyncio.wait_for(ctx.product.database.bot_slack.select_channels(
            ctx.product.actor, view.bot_id, BotSlackChannelSelection(revision=view.revision, channel_ids=[]),
        ), 3)
    finally:
        slack_sdk.post_release.set()
    await task
    assert await status(ctx, row) == "sent" and len(slack_sdk.messages) == 1
    await BotSlackDelivery(ctx.ctx).deliver(row)
    assert len(slack_sdk.messages) == 1

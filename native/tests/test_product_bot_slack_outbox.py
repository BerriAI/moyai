"""Canonical product identity + disposable PostgreSQL; no live Slack claim."""

import os
from datetime import UTC, datetime, timedelta

import pytest
from fastapi import HTTPException
from sqlalchemy import select, text, update
from test_product_bot_slack import admitted_product, linked_bot, slack_sdk
from test_product_bot_slack_policy import organization_bot, policy

from moyai.bot_models import BotMembership
from moyai.bot_slack_delivery import BotSlackDelivery
from moyai.bot_slack_outbound_contracts import BotSlackMessageInput
from moyai.bot_slack_outbox import BotSlackOutbox
from moyai.contracts import NewMessage
from moyai.models import Delivery, SlackInbox, User

__all__ = ["admitted_product", "linked_bot", "organization_bot", "slack_sdk"]
pytestmark = pytest.mark.skipif(not os.getenv("MOYAI_TEST_POSTGRES"), reason="Disposable PostgreSQL required.")


async def prepared(ctx):
    turn = await ctx.product.database.bot_execution.submit(ctx.product.actor, ctx.bot.bot_id, NewMessage(
        prompt="Send the requested isolated notification.", request_key="outbound",
    ))
    assert (await ctx.product.database.claim_next()).id == turn.id
    return await ctx.product.database.admission.prepare(turn.id)


async def staged(ctx, scope, recipient="me"):
    service = BotSlackOutbox(ctx.product.database)
    receipt = await service.send(scope, "send", BotSlackMessageInput(recipient=recipient, text="Isolated update."))
    rows = await BotSlackDelivery(ctx.ctx).pending()
    assert len(rows) == 1
    return service, receipt, rows[0]


async def status(ctx, delivery):
    async with ctx.product.database.sessions() as db:
        return (await db.get(Delivery, delivery.id)).status


async def test_me_uses_verified_individual_and_bot_profile_without_fabricated_inbox(linked_bot, slack_sdk):
    ctx = linked_bot
    async with ctx.product.source.begin() as db:
        await db.execute(text("UPDATE moyai.users SET profile_checked_at=:stamp WHERE id=:id"), {
            "id": ctx.source, "stamp": (datetime.now(UTC) - timedelta(days=2)).isoformat(),
        })
    ready = await prepared(ctx)
    service, receipt, row = await staged(ctx, ready.scope)
    await BotSlackDelivery(ctx.ctx).deliver(row)
    result = await service.status(ready.scope, receipt.operation_id)
    assert result.status == "sent" and result.recipient == "UOWNER01" and result.channel == "DOWNER01"
    assert any(method == "users.lookupByEmail" for method, _ in slack_sdk.calls)
    assert any(method == "users.info" for method, _ in slack_sdk.calls)
    async with ctx.product.database.sessions() as db:
        assert not list(await db.scalars(select(SlackInbox)))


@pytest.mark.parametrize("enabled", [False, True])
async def test_organization_recipient_requires_explicit_policy_and_never_gains_web_access(
    organization_bot, slack_sdk, enabled,
):
    ctx = organization_bot
    if enabled:
        await policy(ctx)
    ready = await prepared(ctx)
    if enabled:
        _, _, row = await staged(ctx, ready.scope, "UOWNER01")
        await BotSlackDelivery(ctx.ctx).deliver(row)
        assert await status(ctx, row) == "sent"
    else:
        with pytest.raises(HTTPException) as denied:
            await staged(ctx, ready.scope, "UOWNER01")
        assert denied.value.status_code == 404
        assert slack_sdk.messages == []
    assert await ctx.product.database.bots.list(ctx.member) == []
    async with ctx.product.database.sessions() as db:
        assert not list(await db.scalars(select(BotMembership)))


@pytest.mark.parametrize("override", [
    {"deleted": True}, {"is_restricted": True}, {"is_bot": True}, {"team_id": "TOTHER01"},
    {"profile": {"email": "other@example.test"}},
])
async def test_recipient_profile_is_refreshed_before_dispatch_and_changes_suppress(
    linked_bot, slack_sdk, override,
):
    ctx = linked_bot
    ready = await prepared(ctx)
    _, _, row = await staged(ctx, ready.scope)
    slack_sdk.profile_overrides = override
    await BotSlackDelivery(ctx.ctx).deliver(row)
    assert await status(ctx, row) == "suppressed"
    assert slack_sdk.messages == []


async def test_profile_outage_preserves_pending_delivery_and_recovers_without_duplicate(linked_bot, slack_sdk):
    ctx = linked_bot
    ready = await prepared(ctx)
    _, _, row = await staged(ctx, ready.scope)
    slack_sdk.error = "ratelimited"
    with pytest.raises(HTTPException) as temporary:
        await BotSlackDelivery(ctx.ctx).deliver(row)
    assert temporary.value.status_code == 503
    assert await status(ctx, row) == "pending"
    slack_sdk.error = None
    await BotSlackDelivery(ctx.ctx).deliver(row)
    assert await status(ctx, row) == "sent"
    assert len(slack_sdk.messages) == 1


async def test_policy_round_trip_revokes_previously_staged_organization_message(organization_bot, slack_sdk):
    ctx = organization_bot
    await policy(ctx)
    ready = await prepared(ctx)
    _, _, row = await staged(ctx, ready.scope, "UOWNER01")
    await policy(ctx, "people_with_access")
    await policy(ctx)
    await BotSlackDelivery(ctx.ctx).deliver(row)
    assert await status(ctx, row) == "suppressed"
    assert slack_sdk.messages == []


@pytest.mark.parametrize("sender_policy", ["people_with_access", "organization_members"])
@pytest.mark.parametrize("phase", ["lookup", "pending", "claim"])
async def test_global_dm_switch_blocks_lookup_and_every_dispatch_gate(
    linked_bot, slack_sdk, sender_policy, phase,
):
    ctx = linked_bot
    if sender_policy == "organization_members":
        await policy(ctx)
    ready = await prepared(ctx)
    service = BotSlackOutbox(ctx.product.database)
    if phase == "lookup":
        ctx.product.adapter.settings.slack_dm_enabled = False
        with pytest.raises(HTTPException) as denied:
            await service.resolve(ready.scope, "UOWNER01")
        assert denied.value.status_code == 403
        assert await BotSlackDelivery(ctx.ctx).pending() == []
    else:
        _, _, row = await staged(ctx, ready.scope)
        transport = BotSlackDelivery(ctx.ctx)
        if phase == "claim":
            app, token = await transport.credentials(row)
            ctx.product.adapter.settings.slack_dm_enabled = False
            await transport._deliver(row, app, token)
        else:
            ctx.product.adapter.settings.slack_dm_enabled = False
            await transport.deliver(row)
        assert await status(ctx, row) == "suppressed"
    assert slack_sdk.messages == []


@pytest.mark.parametrize("person", ["requester", "recipient"])
@pytest.mark.parametrize("change", [{"enabled": False}, {"auth_version": 2}])
async def test_independent_requester_and_recipient_revocation_suppress_staged_message(
    organization_bot, slack_sdk, person, change,
):
    ctx = organization_bot
    await policy(ctx)
    ready = await prepared(ctx)
    _, _, row = await staged(ctx, ready.scope, "UOWNER01")
    user_id = ctx.product.user_id if person == "requester" else ctx.member.id
    assert ctx.product.user_id != ctx.member.id
    async with ctx.product.database.sessions.begin() as db:
        await db.execute(update(User).where(User.id == user_id).values(**change))
    await BotSlackDelivery(ctx.ctx).deliver(row)
    assert await status(ctx, row) == "suppressed"
    assert slack_sdk.messages == []

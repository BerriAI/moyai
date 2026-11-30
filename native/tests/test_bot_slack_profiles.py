"""Per-app SDK observations reuse the canonical profile writer on PostgreSQL."""

import asyncio
import os
from datetime import UTC, datetime, timedelta

import pytest
from fastapi import HTTPException
from sqlalchemy import text
from test_bot_execution import authorize
from test_bot_slack_inputs import intake, message
from test_product_bot_slack import admitted_product, linked_bot, slack_sdk

from moyai.bot_slack_contracts import BotSlackAction
from moyai.bot_slack_profiles import BotSlackProfiles

__all__ = ["admitted_product", "linked_bot", "slack_sdk"]
pytestmark = pytest.mark.skipif(not os.getenv("MOYAI_TEST_POSTGRES"), reason="Disposable PostgreSQL required.")


async def source(ctx):
    async with ctx.product.source.connect() as db:
        return dict((await db.execute(text(
            "SELECT * FROM moyai.users WHERE id=:id",
        ), {"id": ctx.source})).mappings().one())


async def refresh_input(ctx):
    return await intake(ctx.product.database, ctx.bot.bot_id, message(kind="message", channel="DIRECT01"))


async def test_refresh_uses_bot_sdk_and_canonical_writer_without_deployment_token(linked_bot, slack_sdk):
    ctx = linked_bot
    async with ctx.product.source.begin() as db:
        await db.execute(text("UPDATE moyai.users SET profile_checked_at=:stamp WHERE id=:id"), {
            "id": ctx.source, "stamp": (datetime.now(UTC) - timedelta(days=2)).isoformat(),
        })
    key = await refresh_input(ctx)
    with pytest.raises(HTTPException):
        await ctx.product.database.bot_slack_inputs.admit(key)
    await BotSlackProfiles(ctx.product.database).refresh(key)
    row = await source(ctx)
    assert row["profile_eligible"] == 1 and row["link_status"] == "linked"
    assert row["linked_user_id"] == ctx.product.user_id and row["name"] == "Verified sender"
    turn = await ctx.product.database.bot_slack_inputs.admit(key)
    before, _ = await authorize(ctx.ctx, turn)
    await BotSlackProfiles(ctx.product.database).refresh(key, force=True)
    assert (await authorize(ctx.ctx, turn))[0] == before
    assert len([method for method, _ in slack_sdk.calls if method == "users.info"]) == 2
    await BotSlackProfiles(ctx.product.database).refresh(key)
    assert len([method for method, _ in slack_sdk.calls if method == "users.info"]) == 2


@pytest.mark.parametrize("change", [
    {"deleted": True}, {"is_restricted": True}, {"is_bot": True}, {"team_id": "TOTHER01"},
    {"profile": {"email": "other@example.test"}}, {"profile": {"email": "guest@elsewhere.test"}},
])
async def test_ineligible_or_changed_profile_fences_old_and_new_authority(linked_bot, slack_sdk, change):
    ctx = linked_bot
    key = await refresh_input(ctx)
    turn = await ctx.product.database.bot_slack_inputs.admit(key)
    slack_sdk.profile_overrides = change
    await BotSlackProfiles(ctx.product.database).refresh(key, force=True)
    row = await source(ctx)
    assert row["profile_eligible"] == 0 and row["linked_user_id"] == ctx.product.user_id
    with pytest.raises((PermissionError, HTTPException)):
        await authorize(ctx.ctx, turn)


@pytest.mark.parametrize("error", ["ratelimited", "missing_scope", "invalid_auth"])
async def test_provider_failure_preserves_last_verified_observation(linked_bot, slack_sdk, error):
    ctx = linked_bot
    key = await refresh_input(ctx)
    before = await source(ctx)
    slack_sdk.error = error
    with pytest.raises(HTTPException) as unavailable:
        await BotSlackProfiles(ctx.product.database).refresh(key, force=True)
    assert unavailable.value.status_code == (503 if error == "ratelimited" else 409)
    assert await source(ctx) == before


async def test_disconnection_during_lookup_cannot_publish_profile(linked_bot, slack_sdk):
    ctx = linked_bot
    key = await refresh_input(ctx)
    before = await source(ctx)
    slack_sdk.hold_profile = True
    task = asyncio.create_task(BotSlackProfiles(ctx.product.database).refresh(key, force=True))
    await asyncio.wait_for(slack_sdk.profile_entered.wait(), 5)
    await ctx.product.database.bot_slack.disconnect(
        ctx.product.actor, ctx.bot.bot_id, BotSlackAction(revision=ctx.bot.revision),
    )
    slack_sdk.profile_release.set()
    with pytest.raises(PermissionError):
        await task
    assert await source(ctx) == before


async def test_slack_profile_refresh_does_not_enroll_a_new_individual(linked_bot, slack_sdk):
    ctx = linked_bot
    async with ctx.product.source.begin() as db:
        await db.execute(text("DELETE FROM moyai.users WHERE id=:id"), {"id": ctx.source})
    key = await refresh_input(ctx)
    with pytest.raises(HTTPException) as unavailable:
        await BotSlackProfiles(ctx.product.database).refresh(key)
    assert unavailable.value.status_code == 403
    assert not [method for method, _ in slack_sdk.calls if method == "users.info"]

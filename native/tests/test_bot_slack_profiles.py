"""Per-app SDK observations reuse the canonical profile writer on PostgreSQL."""

import asyncio
import os
from datetime import UTC, datetime, timedelta

import pytest
from fastapi import HTTPException
from sqlalchemy import select, text
from test_bot_execution import authorize
from test_bot_slack_inputs import intake, message
from test_product_bot_slack import admitted_product, linked_bot, slack_sdk

from moyai.bot_models import BotMembership
from moyai.bot_slack_contracts import BotSlackAction, BotSlackChannelSelection
from moyai.bot_slack_profiles import BotSlackProfiles
from moyai.models import Turn, User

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


async def remove_source(ctx):
    async with ctx.product.source.begin() as db:
        await db.execute(text("DELETE FROM moyai.users WHERE id=:id"), {"id": ctx.source})


async def test_first_dm_links_existing_individual_without_global_slack_installation(linked_bot, slack_sdk):
    ctx = linked_bot
    await remove_source(ctx)
    key = await refresh_input(ctx)
    await BotSlackProfiles(ctx.product.database).refresh(key)
    row = await source(ctx)
    assert row["linked_user_id"] == ctx.product.user_id and row["link_status"] == "linked"
    assert row["profile_eligible"] == 1 and row["link_method"] == "email"
    turn = await ctx.product.database.bot_slack_inputs.admit(key)
    saved, grants = await authorize(ctx.ctx, turn)
    assert turn.actor_id == ctx.product.user_id and saved.slack.user_id == "UOWNER01" and grants == []
    async with ctx.product.database.sessions() as db:
        assert await db.get(User, ctx.source) is None
        assert not list(await db.scalars(select(BotMembership)))
    assert len([method for method, _ in slack_sdk.calls if method == "users.info"]) == 1


@pytest.mark.parametrize("individual_exists", [False, True])
async def test_first_profile_never_creates_individual_or_bot_membership(linked_bot, slack_sdk, individual_exists):
    ctx = linked_bot
    await remove_source(ctx)
    if individual_exists:
        async with ctx.product.source.begin() as db:
            await db.execute(text(
                "INSERT INTO moyai.users(id,kind,email,name,created_at,updated_at) "
                "VALUES('google:other','google','other@example.test','Other','c','u')"
            ))
    async with ctx.product.source.connect() as db:
        before = list(await db.scalars(text("SELECT id FROM moyai.users WHERE kind!='slack' ORDER BY id")))
    slack_sdk.profile_overrides = {"profile": {"email": "other@example.test"}}
    key = await refresh_input(ctx)
    await BotSlackProfiles(ctx.product.database).refresh(key)
    row = await source(ctx)
    assert row["linked_user_id"] == ("google:other" if individual_exists else None)
    assert row["link_status"] == ("linked" if individual_exists else "awaiting_google")
    with pytest.raises(HTTPException):
        await ctx.product.database.bot_slack_inputs.admit(key)
    async with ctx.product.source.connect() as db:
        assert list(await db.scalars(text("SELECT id FROM moyai.users WHERE kind!='slack' ORDER BY id"))) == before
    async with ctx.product.database.sessions() as db:
        assert not list(await db.scalars(select(BotMembership)))
        assert not list(await db.scalars(select(Turn)))


@pytest.mark.parametrize("change", [
    {"deleted": True}, {"is_restricted": True}, {"is_bot": True}, {"team_id": "TOTHER01"},
    {"id": "UOTHER01"}, {"profile": {"email": "guest@elsewhere.test"}},
])
async def test_ineligible_first_profile_cannot_register_source(linked_bot, slack_sdk, change):
    ctx = linked_bot
    await remove_source(ctx)
    slack_sdk.profile_overrides = change
    with pytest.raises(HTTPException) as unavailable:
        await BotSlackProfiles(ctx.product.database).refresh(await refresh_input(ctx))
    assert unavailable.value.status_code == 403
    async with ctx.product.source.connect() as db:
        assert not await db.scalar(text("SELECT id FROM moyai.users WHERE kind='slack'"))


async def test_new_sender_disconnected_during_lookup_is_not_registered(linked_bot, slack_sdk):
    ctx = linked_bot
    await remove_source(ctx)
    slack_sdk.hold_profile = True
    task = asyncio.create_task(BotSlackProfiles(ctx.product.database).refresh(await refresh_input(ctx)))
    await asyncio.wait_for(slack_sdk.profile_entered.wait(), 5)
    await ctx.product.database.bot_slack.disconnect(
        ctx.product.actor, ctx.bot.bot_id, BotSlackAction(revision=ctx.bot.revision),
    )
    slack_sdk.profile_release.set()
    with pytest.raises(PermissionError):
        await task
    async with ctx.product.source.connect() as db:
        assert not await db.scalar(text("SELECT id FROM moyai.users WHERE kind='slack'"))


async def test_first_lookup_cannot_overwrite_concurrently_registered_source(linked_bot, slack_sdk):
    ctx = linked_bot
    await remove_source(ctx)
    slack_sdk.hold_profile = True
    key = await refresh_input(ctx)
    task = asyncio.create_task(BotSlackProfiles(ctx.product.database).refresh(key))
    await asyncio.wait_for(slack_sdk.profile_entered.wait(), 5)
    async with ctx.product.source.begin() as db:
        await db.execute(text(
            "INSERT INTO moyai.users(id,kind,email,name,created_at,updated_at,profile_conflict,link_status) "
            "VALUES(:id,'slack','previous@example.test','Existing source','c','u',1,'review')"
        ), {"id": ctx.source})
    before = await source(ctx)
    slack_sdk.profile_release.set()
    await task
    assert await source(ctx) == before
    with pytest.raises(HTTPException):
        await ctx.product.database.bot_slack_inputs.admit(key)


async def test_unaddressed_channel_message_does_not_register_or_lookup_sender(linked_bot, slack_sdk):
    ctx = linked_bot
    await remove_source(ctx)
    await ctx.product.database.bot_slack.select_channels(
        ctx.product.actor, ctx.bot.bot_id,
        BotSlackChannelSelection(revision=ctx.bot.revision, channel_ids=["CPUBLIC1"], acknowledge_channel_readers=True),
    )
    key = await intake(ctx.product.database, ctx.bot.bot_id, message(kind="message", text="Unrelated channel chat."))
    await BotSlackProfiles(ctx.product.database).refresh(key)
    assert not [method for method, _ in slack_sdk.calls if method == "users.info"]
    async with ctx.product.source.connect() as db:
        assert not await db.scalar(text("SELECT id FROM moyai.users WHERE kind='slack'"))

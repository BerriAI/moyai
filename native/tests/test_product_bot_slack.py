"""Canonical verified relationships through signed per-bot intake on PostgreSQL."""

import asyncio
import os
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest
import pytest_asyncio
import test_product_authority as authority
from fastapi import HTTPException
from pydantic_ai import Conversation, ConversationTypeAdapter, DeferredToolRequests
from pydantic_ai.messages import ToolCallPart
from sqlalchemy import delete, select, text, update
from test_bot_execution import authorize
from test_bot_slack_inputs import intake, message
from test_bot_slack_installations import installed, slack_sdk
from test_delegated_sessions import finish

from moyai.bot_models import BotSharedCoordinator
from moyai.bot_slack_delivery import BotSlackDelivery
from moyai.bot_slack_models import BotSlackSubscription, BotSlackThread, BotSlackTurnRoute
from moyai.delegation import DelegationService
from moyai.models import Delivery, ProductTurnAuthority, Turn, User

admitted_product = authority.admitted_product
__all__ = ["slack_sdk"]
pytestmark = pytest.mark.skipif(not os.getenv("MOYAI_TEST_POSTGRES"), reason="Disposable PostgreSQL required.")


@pytest_asyncio.fixture
async def linked_bot(admitted_product, runtime, slack_sdk, monkeypatch):
    product = admitted_product
    product.database.settings.public_url = "https://moyai.example.test"
    monkeypatch.setattr(product.database.bot_slack, "client", runtime.database.bot_slack.client)
    source = "slack:TLOCAL01:UOWNER01"
    async with product.source.begin() as db:
        for column in (
            "profile_eligible INTEGER NOT NULL DEFAULT 0", "profile_conflict INTEGER NOT NULL DEFAULT 0",
            "profile_checked_at TEXT NOT NULL DEFAULT ''", "link_status TEXT NOT NULL DEFAULT ''",
            "link_method TEXT NOT NULL DEFAULT ''", "profile_next_check INTEGER NOT NULL DEFAULT 0",
        ):
            await db.execute(text("ALTER TABLE moyai.users ADD COLUMN " + column))
        await db.execute(text(
            "CREATE TABLE moyai.identity_audit(id SERIAL PRIMARY KEY,actor_id TEXT,source_id TEXT,"
            "target_id TEXT,created_at TEXT,reason TEXT)"
        ))
        await db.execute(text(
            "INSERT INTO moyai.users(id,kind,email,name,linked_user_id,created_at,updated_at,"
            "profile_eligible,profile_checked_at,link_status,link_method) VALUES "
            "(:id,'slack','admin@example.test','Verified Slack sender',:owner,'c','u',1,:stamp,'linked','email')"
        ), {"id": source, "owner": product.user_id, "stamp": datetime.now(UTC).isoformat()})
    # DDL changes the fixture's row shape. Production schema already has these fields.
    await product.source.dispose()
    await product.database.engine.dispose()
    ctx = SimpleNamespace(database=product.database, security=product.database.security)
    bot = await installed(ctx, product.actor)
    return SimpleNamespace(product=product, ctx=ctx, bot=bot, source=source)


async def admit(ctx, *, event_id="EvTEST01", stamp="1795900000.000001"):
    payload = message(kind="message", channel="DIRECT01", event_id=event_id, stamp=stamp)
    return await ctx.product.database.bot_slack_inputs.admit(await intake(
        ctx.product.database, ctx.bot.bot_id, payload,
    ))


async def test_verified_slack_sender_captures_individual_without_deployment_slack_authority(linked_bot):
    ctx = linked_bot
    turn = await admit(ctx)
    saved, grants = await authorize(ctx.ctx, turn)
    assert turn.actor_id == ctx.product.user_id and saved.payer_id == ctx.product.user_id
    assert saved.slack.user_id == "UOWNER01" and saved.slack.sender_link and grants == []
    async with ctx.product.database.sessions() as db:
        native = await db.get(User, ctx.source)
        canonical = await db.get(ProductTurnAuthority, turn.id)
        assert native is None  # Per-bot ingress does not invent a deployment Slack account.
        assert canonical.actor_id == ctx.product.user_id
        assert canonical.authority_version == ctx.product.principal.authority_version
    assert (await ctx.product.database.claim_next()).id == turn.id
    prepared = await ctx.product.database.admission.prepare(turn.id)
    assert prepared.scope.bot == saved and prepared.scope.product_grant == ctx.product.principal.grant


@pytest.mark.parametrize("change", [
    "stale", "unverified", "conflict", "ambiguous", "link_missing", "link_review", "wrong_individual",
    "link_disabled", "sender_disabled", "identity_epoch", "relink_round_trip",
])
async def test_canonical_relationship_changes_fence_admitted_and_new_work(linked_bot, change):
    ctx = linked_bot
    turn = await admit(ctx)
    await authorize(ctx.ctx, turn)
    if change == "link_disabled":
        ctx.product.adapter.settings.slack_identity_linking_enabled = False
    elif change in {"sender_disabled", "identity_epoch"}:
        async with ctx.product.database.sessions.begin() as db:
            await db.execute(update(User).where(User.id == ctx.product.user_id).values(
                **({"enabled": False} if change == "sender_disabled" else {"auth_version": 2}),
            ))
    else:
        async with ctx.product.source.begin() as db:
            if change == "ambiguous":
                await db.execute(text(
                    "INSERT INTO moyai.users(id,kind,email,name,created_at,updated_at) "
                    "VALUES('google:other','google','admin@example.test','Other','c','u')"
                ))
            elif change == "relink_round_trip":
                # Even returning to the same target must invalidate old source authority.
                await db.execute(text(
                    "INSERT INTO moyai.identity_audit(actor_id,source_id,target_id,created_at) "
                    "VALUES('admin',:source,:target,:stamp)"
                ), {"source": ctx.source, "target": ctx.product.user_id, "stamp": datetime.now(UTC).isoformat()})
            else:
                change_sql, params = {
                    "stale": ("profile_checked_at=:stamp", {
                        "stamp": (datetime.now(UTC) - timedelta(days=2)).isoformat(),
                    }),
                    "unverified": ("profile_eligible=0", {}),
                    "conflict": ("profile_conflict=1", {}),
                    "link_missing": ("linked_user_id=NULL", {}),
                    "link_review": ("link_status='review'", {}),
                    "wrong_individual": ("linked_user_id='google:someone-else'", {}),
                }[change]
                await db.execute(text(f"UPDATE moyai.users SET {change_sql} WHERE id=:source"), {
                    **params, "source": ctx.source,
                })
    with pytest.raises((HTTPException, PermissionError)):
        await authorize(ctx.ctx, turn)
    if change not in {"relink_round_trip", "identity_epoch"}:
        with pytest.raises((HTTPException, PermissionError)):
            await admit(ctx, event_id="EvNEW", stamp="1795900001.000001")
        async with ctx.product.database.sessions() as db:
            assert len(list(await db.scalars(select(Turn)))) == 1


async def test_refreshing_same_healthy_slack_profile_preserves_original_authority(linked_bot):
    ctx = linked_bot
    turn = await admit(ctx)
    before, _ = await authorize(ctx.ctx, turn)
    async with ctx.product.source.begin() as db:
        await db.execute(text("UPDATE moyai.users SET profile_checked_at=:stamp,updated_at=:stamp WHERE id=:id"), {
            "id": ctx.source, "stamp": datetime.now(UTC).isoformat(),
        })
    after, _ = await authorize(ctx.ctx, turn)
    assert after == before


@pytest.mark.parametrize("legacy", [True, False])
async def test_postgres_concurrent_envelopes_keep_one_attributed_native_turn(linked_bot, legacy):
    ctx = linked_bot
    if legacy:
        async with ctx.product.database.sessions.begin() as db:
            await db.execute(delete(BotSharedCoordinator).where(BotSharedCoordinator.bot_id == ctx.bot.bot_id))
    first = await intake(ctx.product.database, ctx.bot.bot_id, message(kind="message", channel="DIRECT01"))
    second = await intake(ctx.product.database, ctx.bot.bot_id, message(
        kind="message", channel="DIRECT01", event_id="EvSECOND",
    ))
    results = await asyncio.wait_for(asyncio.gather(*(
        ctx.product.database.bot_slack_inputs.admit(key) for key in (first, second, first)
    )), timeout=15)
    assert len({turn.id for turn in results}) == 1
    async with ctx.product.database.sessions() as db:
        assert len(list(await db.scalars(select(Turn)))) == 1
        model = BotSlackThread if legacy else BotSlackSubscription
        assert len(list(await db.scalars(select(model)))) == 1
        assert len(list(await db.scalars(select(BotSlackTurnRoute)))) == (0 if legacy else 1)


@pytest.mark.parametrize("change", ["unchanged", "canonical_role", "source_profile"])
async def test_reply_publication_rechecks_canonical_and_source_authority(linked_bot, slack_sdk, change):
    ctx = linked_bot
    turn = await admit(ctx)
    assert (await ctx.product.database.claim_next()).id == turn.id
    prepared = await ctx.product.database.admission.prepare(turn.id)
    await finish(ctx.ctx, prepared, "Verified release result.")
    delivery = BotSlackDelivery(ctx.ctx)
    await delivery.stage()
    row, = await delivery.pending()
    if change == "canonical_role":
        await authority.demote(ctx.product)
    if change == "source_profile":
        async with ctx.product.source.begin() as db:
            await db.execute(text("UPDATE moyai.users SET profile_eligible=0 WHERE id=:id"), {"id": ctx.source})
    await delivery.deliver(row)
    async with ctx.product.database.sessions() as db:
        assert (await db.get(Delivery, row.id)).status == ("sent" if change == "unchanged" else "suppressed")
    assert len(slack_sdk.messages) == (1 if change == "unchanged" else 0)


@pytest.mark.parametrize("change", ["unchanged", "canonical_role", "source_profile", "link_audit"])
async def test_slack_approval_retains_original_canonical_and_source_authority(linked_bot, change):
    ctx = linked_bot
    database = ctx.product.database
    turn = await admit(ctx)
    assert (await database.claim_next()).id == turn.id
    prepared = await database.admission.prepare(turn.id)
    pending = DeferredToolRequests(approvals=[
        ToolCallPart("create_issue", {"title": "Local only"}, tool_call_id="approval-1"),
    ])
    assert await database.save_result(
        prepared.scope, output="", workspace=None, usage={}, deferred=True,
        conversation=ConversationTypeAdapter.dump_json(Conversation(deferred_tool_requests=pending)).decode(),
    )
    if change == "canonical_role":
        await authority.demote(ctx.product)
    elif change == "source_profile":
        async with ctx.product.source.begin() as db:
            await db.execute(text("UPDATE moyai.users SET profile_eligible=0 WHERE id=:id"), {"id": ctx.source})
    elif change == "link_audit":
        async with ctx.product.source.begin() as db:
            await db.execute(text(
                "INSERT INTO moyai.identity_audit(actor_id,source_id,target_id,created_at) "
                "VALUES('admin',:source,:target,:stamp)"
            ), {"source": ctx.source, "target": ctx.product.user_id, "stamp": datetime.now(UTC).isoformat()})
    key = await intake(database, ctx.bot.bot_id, message(
        kind="message", channel="DIRECT01", root="1795900000.000001",
        text=f"approve {turn.id} approval-1", event_id="EvAPPROVE", stamp="1795900001.000001",
    ))
    if change != "unchanged":
        with pytest.raises((PermissionError, HTTPException)):
            await database.bot_slack_inputs.admit(key)
        async with database.sessions() as db:
            assert len(list(await db.scalars(select(Turn)))) == 1
        return
    results = await asyncio.wait_for(asyncio.gather(*(
        database.bot_slack_inputs.admit(key) for _ in range(3)
    ), BotSlackDelivery(ctx.ctx).stage()), timeout=15)
    results = results[:3]
    assert len({item.id for item in results}) == 1
    resumed = results[0]
    assert (await database.claim_next()).id == resumed.id
    current = await database.admission.prepare(resumed.id)
    assert current.scope.bot.slack == prepared.scope.bot.slack
    assert current.scope.product_grant == prepared.scope.product_grant
    assert current.scope.bot.payer_product_grant == prepared.scope.bot.payer_product_grant
    await database.authorize_scope(current.scope)


@pytest.mark.parametrize("change", ["unchanged", "canonical_role", "source_profile"])
@pytest.mark.parametrize("child_task", [True, False])
async def test_stop_receipt_serializes_retries_and_rechecks_publication(linked_bot, slack_sdk, change, child_task):
    ctx = linked_bot
    database = ctx.product.database
    root = await admit(ctx)
    assert (await database.claim_next()).id == root.id
    parent = await database.admission.prepare(root.id)
    target = root
    if child_task:
        await DelegationService(database).start(parent.scope, "child", "Review the release.")
        target = await database.claim_next()
        await database.admission.prepare(target.id)
    key = await intake(database, ctx.bot.bot_id, message(
        kind="message", channel="DIRECT01", root="1795900000.000001",
        text=f"stop {target.id}", event_id="EvSTOP", stamp="1795900001.000001",
    ))
    results = await asyncio.wait_for(asyncio.gather(*(
        database.bot_slack_inputs.admit(key) for _ in range(3)
    )), timeout=15)
    assert results == [None] * 3
    service = BotSlackDelivery(ctx.ctx)
    row, = await service.pending()
    if change == "canonical_role":
        await authority.demote(ctx.product)
    elif change == "source_profile":
        # Delivery refreshes this previously unchecked profile. Report the
        # provider revocation too, rather than a healthy observation restoring
        # a manually changed cache field.
        slack_sdk.profile_overrides = {"deleted": True}
    await service.deliver(row)
    async with database.sessions() as db:
        assert (await db.get(Turn, root.id)).status == ("running" if child_task else "stopped")
        assert (await db.get(Turn, target.id)).status == "stopped"
        assert (await db.get(Delivery, row.id)).status == ("sent" if change == "unchanged" else "suppressed")
    assert len(slack_sdk.messages) == (1 if change == "unchanged" else 0)

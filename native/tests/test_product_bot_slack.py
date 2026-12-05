"""Canonical verified relationships through signed per-bot intake on PostgreSQL."""

import os
from datetime import UTC, datetime
from types import SimpleNamespace

import pytest
import pytest_asyncio
import test_product_authority as authority
from sqlalchemy import text
from test_bot_slack_inputs import intake, message
from test_bot_slack_installations import installed, slack_sdk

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

"""Configuration-audit semantics only; adapters and live output need separate proof."""

import json

import pytest
from sqlalchemy import delete
from test_bots import create

from moyai.bot_models import BotChange, BotSharedCoordinator, BotSharedMemory
from moyai.bot_slack_destinations import BotSlackDestinations
from moyai.bot_slack_models import BotSlackApp


@pytest.fixture
async def destination(runtime, actor):
    bot = (await create(runtime, actor)).bot
    async with runtime.database.sessions.begin() as db:
        app = BotSlackApp(
            bot_id=bot.id, app_id="AEXAMPLE", client_id="1.2",
            credentials=runtime.security.seal({"synthetic": True}), channels=json.dumps(["CEXAMPLE"]),
        )
        db.add(app)
        await db.flush()
    return app, BotSlackDestinations(runtime.database)


async def record(runtime, actor, app, revision, detail, *, action="slack_channels"):
    async with runtime.database.sessions.begin() as db:
        db.add(BotChange(
            bot_id=app.bot_id, revision=revision, actor_id=actor.id, action=action,
            detail=runtime.security.seal(detail),
        ))


async def test_old_selected_channels_are_not_shared_context_acceptance(runtime, actor, destination):
    app, policy = destination
    await record(runtime, actor, app, 2, ["CEXAMPLE"])
    async with runtime.database.sessions() as db:
        with pytest.raises(PermissionError, match="not been accepted"):
            await policy.current(db, app, "CEXAMPLE")
        assert await policy.current(db, app, "DEXAMPLE") is None


async def test_acceptance_binds_installation_generation_channel_and_policy(runtime, actor, destination):
    app, policy = destination
    detail = policy.configuration(app, ["CEXAMPLE"], accepted=True)
    await record(runtime, actor, app, 2, detail)
    async with runtime.database.sessions() as db:
        accepted = await policy.current(db, app, "CEXAMPLE")
        assert accepted.revision == 2
        await policy.authorize(db, app, "CEXAMPLE", accepted)
        with pytest.raises(PermissionError, match="changed"):
            await policy.authorize(db, app, "CEXAMPLE", None)
        app.generation += 1
        with pytest.raises(PermissionError, match="not been accepted"):
            await policy.current(db, app, "CEXAMPLE")


async def test_channel_readdition_does_not_revive_earlier_queued_output(runtime, actor, destination):
    app, policy = destination
    await record(runtime, actor, app, 2, policy.configuration(app, ["CEXAMPLE"], accepted=True))
    async with runtime.database.sessions() as db:
        earlier = await policy.current(db, app, "CEXAMPLE")
    await record(runtime, actor, app, 3, policy.configuration(app, [], accepted=False))
    async with runtime.database.sessions() as db:
        with pytest.raises(PermissionError):
            await policy.authorize(db, app, "CEXAMPLE", earlier)
    await record(runtime, actor, app, 4, policy.configuration(app, ["CEXAMPLE"], accepted=True))
    await record(runtime, actor, app, 5, {"name": "Renamed"}, action="edit")
    async with runtime.database.sessions() as db:
        assert (await policy.current(db, app, "CEXAMPLE")).revision == 4
        with pytest.raises(PermissionError, match="changed"):
            await policy.authorize(db, app, "CEXAMPLE", earlier)


async def test_legacy_isolation_remains_distinct_from_shared_context(runtime, actor, destination):
    app, policy = destination
    await record(runtime, actor, app, 2, ["CEXAMPLE"])
    async with runtime.database.sessions.begin() as db:
        await db.execute(delete(BotSharedCoordinator).where(BotSharedCoordinator.bot_id == app.bot_id))
        await db.execute(delete(BotSharedMemory).where(BotSharedMemory.bot_id == app.bot_id))
    async with runtime.database.sessions() as db:
        assert await policy.current(db, app, "CEXAMPLE") is None
    async with runtime.database.sessions.begin() as db:
        db.add(BotSharedMemory(bot_id=app.bot_id))
    async with runtime.database.sessions() as db:
        with pytest.raises(PermissionError, match="not been accepted"):
            await policy.current(db, app, "CEXAMPLE")

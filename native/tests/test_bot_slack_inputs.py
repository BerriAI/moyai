"""Signed SDK intake through real native admission; no live Slack claim."""

import json

import pytest_asyncio
from sqlalchemy import delete, update
from test_bot_slack_events import event, signed
from test_bot_slack_installations import installed, slack_sdk

from moyai.bot_models import BotSharedCoordinator
from moyai.bot_slack_contracts import BotSlackChannelSelection
from moyai.bot_slack_events import BotSlackEvents
from moyai.bot_slack_models import BotSlackApp
from moyai.models import SlackInbox, User

__all__ = ["slack_sdk"]


async def intake(database, bot_id, payload):
    assert (await BotSlackEvents(database).receive(bot_id, *signed(payload))).accepted
    async with database.sessions() as db:
        app = await db.get(BotSlackApp, bot_id)
        key = database.security.object_id(json.dumps([app.id, app.generation, payload["event_id"]]).encode())
        assert (await db.get(SlackInbox, key)).status in {"bot_pending", "bot_admitted"}
    return key


def message(*, kind="app_mention", channel="CPUBLIC1", stamp="1795900000.000001", root=None,
            user="UOWNER01", text="<@UBOT001> Help with this release.", event_id="EvTEST01", **changes):
    return event(event_id=event_id, event={
        "type": kind, "user": user, "channel": channel, "channel_type": "im" if channel.startswith("D") else "channel",
        "ts": stamp, "text": text, **({"thread_ts": root} if root else {}), **changes,
    })


@pytest_asyncio.fixture
async def bot_slack(runtime, actor, slack_sdk):
    view = await installed(runtime, actor)
    runtime.settings.slack_team_id = "TLOCAL01"
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(User).where(User.id == actor.id).values(slack_user_id="UOWNER01"))
        # Keep the historical isolated-thread contract under regression coverage.
        await db.execute(delete(BotSharedCoordinator).where(BotSharedCoordinator.bot_id == view.bot_id))
    return await runtime.database.bot_slack.select_channels(actor, view.bot_id, BotSlackChannelSelection(
        revision=view.revision, channel_ids=["CPUBLIC1"],
    ))


async def send(runtime, bot, payload):
    return await runtime.database.bot_slack_inputs.admit(await intake(runtime.database, bot.bot_id, payload))

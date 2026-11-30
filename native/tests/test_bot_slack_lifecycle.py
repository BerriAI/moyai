"""Signed provider revocations fence work without impersonating the creator."""

import json
import time

import pytest
from fastapi import HTTPException
from sqlalchemy import select
from test_bot_execution import authorize
from test_bot_slack_events import event, signed
from test_bot_slack_inputs import bot_slack, message, send, slack_sdk
from test_bot_slack_installations import pending

from moyai.bot_contracts import BotControl
from moyai.bot_slack_events import BotSlackEvents
from moyai.bot_slack_models import BotSlackApp, BotSlackAuthorization
from moyai.models import SlackInbox

__all__ = ["bot_slack", "slack_sdk"]


def revocation(kind="app_uninstalled", **changes):
    return event(
        event_id="EvREVOKE", event_time=int(time.time()),
        event={"type": kind, **({"tokens": {"bot": ["UBOT001"], "oauth": []}} if kind == "tokens_revoked" else {})},
        **changes,
    )


@pytest.mark.parametrize("kind", ["app_uninstalled", "tokens_revoked"])
async def test_provider_revocation_is_durable_idempotent_and_fences_saved_work(runtime, actor, bot_slack, kind):
    turn = await send(runtime, bot_slack, message())
    await pending(runtime, actor, bot_slack)
    before = (await authorize(runtime, turn))[0]
    ingress = BotSlackEvents(runtime.database)
    raw, headers = signed(revocation(kind))
    assert (await ingress.receive(bot_slack.bot_id, raw, headers)).accepted
    assert (await ingress.receive(bot_slack.bot_id, raw, headers)).accepted
    async with runtime.database.sessions() as db:
        app = await db.get(BotSlackApp, bot_slack.bot_id)
        assert app.installation is None and app.generation == before.slack.installation_generation + 1
        assert not list(await db.scalars(select(BotSlackAuthorization)))
        receipts = list(await db.scalars(select(SlackInbox).where(SlackInbox.status == "bot_disconnected")))
        assert len(receipts) == 1
        assert json.loads(runtime.security.unseal(receipts[0].payload))["envelope"]["event"]["type"] == kind
    with pytest.raises((PermissionError, HTTPException)):
        await authorize(runtime, turn)
    assert not (await runtime.database.bot_slack.view(actor, bot_slack.bot_id)).connected


async def test_paused_bot_still_processes_provider_uninstallation(runtime, actor, bot_slack):
    await runtime.database.bots.control(actor, bot_slack.bot_id, BotControl(
        revision=bot_slack.revision, action="pause",
    ))
    assert (await BotSlackEvents(runtime.database).receive(bot_slack.bot_id, *signed(revocation()))).accepted
    assert not (await runtime.database.bot_slack.view(actor, bot_slack.bot_id)).connected


async def test_delayed_revocation_before_new_install_and_other_user_tokens_are_ignored(runtime, actor, bot_slack):
    async with runtime.database.sessions() as db:
        app = await db.get(BotSlackApp, bot_slack.bot_id)
        installation = runtime.database.bot_slack.installed(app)
    ingress = BotSlackEvents(runtime.database)
    old = revocation()
    old["event_time"] = int(installation.installed_at) - 120
    assert not (await ingress.receive(bot_slack.bot_id, *signed(old))).accepted
    foreign = revocation("tokens_revoked")
    foreign["event"]["tokens"] = {"oauth": ["UOWNER01"], "bot": ["UOTHER01"]}
    assert not (await ingress.receive(bot_slack.bot_id, *signed(foreign))).accepted
    assert (await runtime.database.bot_slack.view(actor, bot_slack.bot_id)).connected


@pytest.mark.parametrize("change", ["signature", "workspace", "app"])
async def test_lifecycle_cannot_revoke_a_different_installation(runtime, actor, bot_slack, change):
    body = revocation()
    if change == "workspace":
        body["team_id"] = "TOTHER01"
    if change == "app":
        body["api_app_id"] = "AOTHER01"
    raw, headers = signed(body, secret="wrong" if change == "signature" else "synthetic-signing-secret")
    with pytest.raises(HTTPException):
        await BotSlackEvents(runtime.database).receive(bot_slack.bot_id, raw, headers)
    assert (await runtime.database.bot_slack.view(actor, bot_slack.bot_id)).connected

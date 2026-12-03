"""Signed synthetic hooks exercise SDK verification and durable app isolation."""

import hashlib
import hmac
import json
import time
from urllib.parse import urlencode

import httpx
import pytest
from fastapi import HTTPException
from sqlalchemy import func, select
from test_bot_slack_installations import configure, installed, slack_sdk

from moyai.api import create_app
from moyai.bot_slack_contracts import BotSlackAction
from moyai.bot_slack_events import BotSlackEvents
from moyai.models import SlackInbox, Turn

__all__ = ["slack_sdk"]


def signed(body, *, secret="synthetic-signing-secret", timestamp=None):
    raw = body if isinstance(body, bytes) else json.dumps(body).encode()
    stamp = str(int(time.time()) if timestamp is None else timestamp)
    signature = hmac.new(secret.encode(), b"v0:" + stamp.encode() + b":" + raw, hashlib.sha256).hexdigest()
    return raw, {"x-slack-request-timestamp": stamp, "x-slack-signature": "v0=" + signature}


def event(**changes):
    return {
        "type": "event_callback", "api_app_id": "ATEST001", "team_id": "TLOCAL01", "event_id": "EvTEST01",
        "event": {"type": "app_mention", "user": "UOWNER01", "channel": "CPUBLIC1",
                  "ts": "1795900000.000001", "text": "<@UBOT001> Help with this release."},
        **changes,
    }


async def test_sdk_challenge_verification_works_before_oauth_but_events_require_installation(runtime, actor, slack_sdk):
    bot = await configure(runtime, actor)
    ingress = BotSlackEvents(runtime.database)
    reply = await ingress.receive(bot.bot_id, *signed({"type": "url_verification", "challenge": "challenge-one"}))
    assert reply.challenge == "challenge-one" and not reply.accepted
    with pytest.raises(HTTPException) as refused:
        await ingress.receive(bot.bot_id, *signed(event()))
    assert refused.value.status_code == 403


@pytest.mark.parametrize("case", ["signature", "old_timestamp", "app", "workspace"])
async def test_wrong_signature_or_installation_never_enters_the_inbox(runtime, actor, slack_sdk, case):
    bot = await installed(runtime, actor)
    body = event(**({"api_app_id": "AOTHER01"} if case == "app" else {"team_id": "TOTHER01"} if case == "workspace" else {}))
    raw, headers = signed(body, secret="wrong" if case == "signature" else "synthetic-signing-secret",
                          timestamp=1 if case == "old_timestamp" else None)
    with pytest.raises(HTTPException) as refused:
        await BotSlackEvents(runtime.database).receive(bot.bot_id, raw, headers)
    assert refused.value.status_code == (401 if case in {"signature", "old_timestamp"} else 403)
    async with runtime.database.sessions() as db:
        assert await db.scalar(select(func.count()).select_from(SlackInbox)) == 0


async def test_retried_hook_is_durable_once_and_excluded_from_the_ordinary_pump(runtime, actor, slack_sdk):
    bot = await installed(runtime, actor)
    ingress = BotSlackEvents(runtime.database)
    raw, headers = signed(event())
    assert (await ingress.receive(bot.bot_id, raw, headers)).accepted
    assert (await ingress.receive(bot.bot_id, raw, headers)).accepted
    async with runtime.database.sessions() as db:
        rows = list(await db.scalars(select(SlackInbox)))
        assert len(rows) == 1 and rows[0].status == "bot_pending"
        assert "Help with this release" not in rows[0].payload
        assert not list(await db.scalars(select(SlackInbox).where(SlackInbox.status == "pending")))
        payload = json.loads(runtime.security.unseal(rows[0].payload))
        assert payload["bot_id"] == bot.bot_id and payload["envelope"] == event()
    await runtime.database.bot_slack.disconnect(actor, bot.bot_id, BotSlackAction(revision=bot.revision))
    with pytest.raises(HTTPException) as refused:
        await ingress.receive(bot.bot_id, *signed(event(event_id="EvTEST02")))
    assert refused.value.status_code == 403


@pytest.mark.parametrize(("change", "status"), [
    ("none", 200), ("signature", 401), ("app", 403), ("workspace", 403), ("approval", 409),
])
async def test_review_button_acknowledges_navigation_without_consent_or_work(runtime, actor, slack_sdk, change, status):
    bot = await installed(runtime, actor)
    payload = {
        "type": "block_actions", "api_app_id": "ATEST001", "team": {"id": "TLOCAL01"},
        "user": {"id": "UOWNER01"}, "actions": [{"type": "button", "action_id": "moyai_review_bot_access"}],
    }
    if change == "app":
        payload["api_app_id"] = "AOTHER01"
    elif change == "workspace":
        payload["team"]["id"] = "TOTHER01"
    elif change == "approval":
        payload["actions"][0]["action_id"] = "moyai_native_approve"
    raw, headers = signed(
        urlencode({"payload": json.dumps(payload)}).encode(),
        secret="wrong" if change == "signature" else "synthetic-signing-secret",
    )
    headers["content-type"] = "application/x-www-form-urlencoded; charset=utf-8"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=create_app(runtime, run_dispatcher=False)), base_url="http://test",
    ) as client:
        response = await client.post(f"/hooks/bots/{bot.bot_id}/slack", content=raw, headers=headers)
    assert response.status_code == status
    if status == 200:
        assert response.json()["accepted"] is False
    async with runtime.database.sessions() as db:
        assert await db.scalar(select(func.count()).select_from(SlackInbox)) == 0
        assert await db.scalar(select(func.count()).select_from(Turn)) == 0


async def test_hook_body_is_bounded_while_streaming_before_parsing_or_installation_lookup(runtime):
    consumed = []

    async def chunks():
        for index in range(3):
            consumed.append(index)
            yield b"x" * (160 * 1024)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=create_app(runtime, run_dispatcher=False)), base_url="http://testserver",
    ) as client:
        response = await client.post("/hooks/bots/missing/slack", content=chunks())
    assert response.status_code == 413
    assert consumed == [0, 1]
    async with runtime.database.sessions() as db:
        assert not list(await db.scalars(select(SlackInbox)))

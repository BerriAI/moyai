"""A bot's Teams app, through the real adapter, admission and PostgreSQL."""

import base64
import io
import json
import os
import zipfile
from datetime import timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
import pytest_asyncio
from agentchat.channels.teams import Teams
from aiohttp import ClientResponseError
from fastapi import HTTPException
from microsoft_agents.activity import ResourceResponse
from microsoft_agents.hosting.aiohttp import CloudAdapter
from microsoft_agents.hosting.core import ClaimsIdentity, JwtTokenValidator, OutboundHostValidator
from sqlalchemy import select, text, update
from test_bot_inbox import waiting
from test_product_credential_execution import admitted_product, credentials

from moyai.bot_contracts import BotControl, BotCreate, BotDelete
from moyai.bot_deletion import BotDeletionService
from moyai.bot_teams import PART_BYTES, BotTeamsApp, BotTeamsConfigure, BotTeamsMessage, parts
from moyai.models import Turn

__all__ = ["admitted_product", "credentials"]
pytestmark = pytest.mark.skipif(not os.getenv("MOYAI_TEST_POSTGRES"), reason="Disposable PostgreSQL required.")

APP = "11111111-1111-1111-1111-111111111111"
TENANT = "22222222-2222-2222-2222-222222222222"
ALICE = "33333333-3333-3333-3333-333333333333"


def activity(content="Summarize the release", *, identity="first", kind="personal", sender=ALICE, mentioned=True):
    mention = {"type": "mention", "text": "<at>Bot</at>", "mentioned": {"id": f"28:{APP}"}}
    return json.dumps({
        "id": identity, "type": "message", "channelId": "msteams", "text": content, "entities": [mention] * mentioned,
        "serviceUrl": "https://smba.trafficmanager.net/amer/",
        "from": {"id": "29:alice", "name": "Alice", "aadObjectId": sender},
        "recipient": {"id": f"28:{APP}", "name": "Bot"},
        "conversation": {"id": "conversation", "conversationType": kind, "tenantId": TENANT},
    }).encode()


@pytest_asyncio.fixture
async def teams(admitted_product, monkeypatch):
    """One bot with a Teams app, whose owner signs in to Moyai with the Microsoft account ALICE."""
    product = admitted_product
    database = product.database
    product.adapter.settings = product.adapter.settings.model_copy(update={
        "entra_tenant_id": TENANT, "entra_client_id": "client", "entra_client_secret": "synthetic",
    })
    monkeypatch.setattr(database.settings, "public_url", "https://moyai.example.test")
    async with product.source.begin() as db:
        await db.execute(text(
            "CREATE TABLE moyai.entra_identities(issuer TEXT,object_id TEXT,user_id TEXT,PRIMARY KEY(issuer,object_id))",
        ))
        await db.execute(text("INSERT INTO moyai.entra_identities VALUES (:issuer,:subject,:user)"), {
            "issuer": product.adapter.settings.entra_issuer, "subject": ALICE, "user": product.user_id,
        })
    async with database.sessions.begin() as db:  # Enabling a sign-in method renews the owner's authority.
        principal = await product.adapter.current_for_admission(db, product.user_id)
        product.actor = await product.adapter.project_native_user(db, principal)
    monkeypatch.setattr(JwtTokenValidator, "validate_token", AsyncMock(return_value=ClaimsIdentity({"aud": APP}, "JWT")))
    sent, replies, failures = [], [], []

    async def send(*args):
        failure = failures.pop(0) if failures else None
        if failure:
            raise failure
        sent.append(args[-1].text)
        replies.append(args[-1])
        return ResourceResponse.model_construct(id=f"reply-{len(sent)}")

    connector = SimpleNamespace(
        conversations=SimpleNamespace(send_to_conversation=send, reply_to_activity=send), close=AsyncMock(),
    )
    channel = Teams(app_id=APP, app_password="synthetic", tenant_id=TENANT, adapter=CloudAdapter(
        channel_service_client_factory=SimpleNamespace(
            create_connector_client=AsyncMock(return_value=connector),
            create_user_token_client=AsyncMock(return_value=SimpleNamespace(close=AsyncMock())),
        ),
        host_validator=OutboundHostValidator(enabled=True),
    ))
    bot = (await database.bots.create(product.actor, BotCreate(request_key="teams", name="Release helper"))).bot
    view = await database.bot_teams.configure(product.actor, bot.id, BotTeamsConfigure(
        revision=bot.revision, app_id=APP, client_secret="synthetic",
    ))
    assert view.app_id == APP and view.tenant_id == TENANT
    assert view.messaging_url == f"https://moyai.example.test/hooks/bots/{bot.id}/teams"
    monkeypatch.setattr(database.bot_teams, "adapter", lambda app: channel)
    yield SimpleNamespace(
        product=product, database=database, service=database.bot_teams, bot_id=bot.id, sent=sent, replies=replies,
        failures=failures,
    )
    await channel.close()


async def receive(teams, body, authorization="Bearer token"):
    return (await teams.service.receive(teams.bot_id, authorization, body)).accepted


async def rows(teams, model=BotTeamsMessage):
    async with teams.database.sessions() as db:
        return list(await db.scalars(select(model).order_by(model.bot_id)))


async def run(teams, **result):
    """The runner's part: claim the queued turn and save its result."""
    turn = await teams.database.claim_next()
    prepared = await teams.database.admission.prepare(turn.id)
    if result:
        assert await teams.database.save_result(prepared.scope, conversation="{}", workspace=None, usage={}, **result)
    else:
        prepared.scope.bot_questions = True
        await waiting(teams.product, prepared)
    await teams.database.settle(turn.id)
    return turn


async def test_a_personal_message_runs_the_bot_once_and_is_answered_once(teams):
    assert await receive(teams, activity())
    assert await receive(teams, activity())  # Teams delivers the same activity again.
    await teams.service.pump()
    await teams.service.pump()
    turn = await run(teams, output="Shipped on Tuesday.")
    assert await teams.database.claim_next() is None
    async with teams.database.sessions() as db:
        saved = await db.get(Turn, turn.id)
    assert saved.actor_id == teams.product.user_id
    assert teams.database.security.unseal(saved.prompt).decode() == "Summarize the release"
    await teams.service.pump()
    await teams.service.pump()
    assert teams.sent == ["Shipped on Tuesday."]
    assert [(row.status, row.turn_id) for row in await rows(teams)] == [("sent", turn.id)]


async def test_a_text_reply_in_teams_answers_the_bots_question(teams):
    await receive(teams, activity())
    await teams.service.pump()
    turn = await run(teams)
    await teams.service.pump()
    assert teams.sent == ["Blue or green?\n- Blue\n- Green"]
    await receive(teams, activity("Blue", identity="second"))
    await teams.service.pump()
    async with teams.database.sessions() as db:
        assert (await db.get(Turn, turn.id)).status == "resumed"  # Answered, not a new request.
    await run(teams, output="Blue it is.")
    await teams.service.pump()
    assert teams.sent[1:] == ["Blue it is."]


async def test_a_mention_in_a_channel_starts_its_own_work_and_is_answered_in_its_thread(teams):
    await receive(teams, activity())
    await teams.service.pump()
    asked = await run(teams)  # The bot asks its question in the personal chat.
    await teams.service.pump()
    assert not await receive(teams, activity("Blue", identity="unaddressed", kind="channel", mentioned=False))
    assert await receive(teams, activity("<at>Bot</at> Blue", identity="second", kind="channel"))
    await teams.service.pump()
    turn = await run(teams, output="| Day |\n| --- |\n| Tuesday |")
    async with teams.database.sessions() as db:
        assert (await db.get(Turn, asked.id)).status == "waiting"  # Text from another chat is not its answer.
        assert teams.database.security.unseal((await db.get(Turn, turn.id)).prompt).decode() == "Blue"
    await teams.service.pump()
    assert teams.sent[1:] == ["| Day |\n| --- |\n| Tuesday |"]
    assert (teams.replies[1].reply_to_id, teams.replies[1].text_format) == ("second", "extendedmarkdown")


@pytest.mark.parametrize(("body", "authorization", "status"), [
    (activity(), None, 401),
    (activity(), "Bearer", 401),
    (b"{", "Bearer token", 400),
])
async def test_an_unauthenticated_or_malformed_request_is_refused(teams, body, authorization, status):
    with pytest.raises(HTTPException) as refused:
        await receive(teams, body, authorization)
    assert refused.value.status_code == status and await rows(teams) == []


@pytest.mark.parametrize("kind", ["personal", "groupChat"])
async def test_only_a_person_the_bot_is_shared_with_starts_work(teams, kind):
    stranger, colleague = "44444444-4444-4444-4444-444444444444", "55555555-5555-5555-5555-555555555555"
    async with teams.product.source.begin() as db:
        await db.execute(text(
            "INSERT INTO moyai.users VALUES ('google:colleague','google','other@example.test','Colleague',NULL,'c','u')",
        ))
        await db.execute(text("INSERT INTO moyai.entra_identities VALUES (:issuer,:subject,'google:colleague')"), {
            "issuer": teams.product.adapter.settings.entra_issuer, "subject": colleague,
        })
    assert await receive(teams, activity(sender=stranger, kind=kind))
    assert await receive(teams, activity(sender=colleague, identity="second", kind=kind))
    await teams.service.pump()
    assert await teams.database.claim_next() is None
    assert len(teams.sent) == 2 and "link Microsoft in your Moyai settings" in teams.sent[0]
    assert teams.sent[1] == "You don't have access to this bot. Ask its creator to share it with you in Moyai."


def test_a_long_answer_is_split_at_line_breaks_within_the_teams_limit():
    answer = ("| release | shipped |" * 5 + "\n") * 400
    split = parts(answer)
    assert len(split) > 1 and "".join(split) == answer
    assert all(len(part.encode()) <= PART_BYTES and part.endswith("\n") for part in split)
    assert parts(" ") == [" "]


async def test_a_throttled_reply_is_sent_later_and_an_unconfirmed_one_is_never_repeated(teams):
    await receive(teams, activity())
    await teams.service.pump()
    await run(teams, output="é" * 13_000)  # 26,000 bytes: two Teams messages.
    teams.failures.append(ClientResponseError(
        SimpleNamespace(real_url="https://smba.trafficmanager.net"), (), status=429, headers={"Retry-After": "0"},
    ))
    await teams.service.pump()
    await teams.service.pump()
    assert teams.sent == [] and [row.status for row in await rows(teams)] == ["ready"]
    async with teams.database.sessions.begin() as db:  # The wait Microsoft asked for has passed.
        await db.execute(update(BotTeamsMessage).values(next_attempt=""))
    teams.failures[:] = [None, TimeoutError()]
    await teams.service.pump()
    await teams.service.pump()
    assert [len(part) for part in teams.sent] == [12_000]
    assert [(row.status, row.sent_parts) for row in await rows(teams)] == [("sending", 1)]


async def test_a_message_that_cannot_be_admitted_is_retried_for_an_hour_then_dropped(teams, monkeypatch):
    monkeypatch.setattr(teams.database.bot_execution, "submit", AsyncMock(side_effect=OSError()))
    await receive(teams, activity())
    await teams.service.pump()
    assert [(row.status, bool(row.next_attempt)) for row in await rows(teams)] == [("received", True)]
    async with teams.database.sessions.begin() as db:
        await db.execute(update(BotTeamsMessage).values(next_attempt="", created_at="2026-01-01T00:00:00+00:00"))
    monkeypatch.setattr("moyai.bot_teams.KEPT", timedelta(days=36500))
    await teams.service.pump()
    assert [row.status for row in await rows(teams)] == ["failed"] and teams.sent == []


@pytest.mark.parametrize("refusal", ["paused", "forbidden"])
async def test_an_answer_the_bot_or_microsoft_no_longer_allows_is_not_sent(teams, refusal):
    await receive(teams, activity())
    await teams.service.pump()
    await run(teams, output="Shipped on Tuesday.")
    if refusal == "paused":
        bot = await teams.database.bots.read(teams.product.actor, teams.bot_id)
        await teams.database.bots.control(teams.product.actor, teams.bot_id, BotControl(revision=bot.revision, action="pause"))
    else:
        teams.failures.append(ClientResponseError(
            SimpleNamespace(real_url="https://smba.trafficmanager.net"), (), status=403, headers={},
        ))
    await teams.service.pump()
    await teams.service.pump()
    assert teams.sent == [] and [row.status for row in await rows(teams)] == ["failed"]


async def test_the_app_package_installs_the_bot_and_deleting_the_bot_erases_teams(teams, credentials):
    package = await teams.service.package(teams.product.actor, teams.bot_id)
    with zipfile.ZipFile(io.BytesIO(base64.b64decode(package.archive))) as archive:
        manifest = json.loads(archive.read("manifest.json"))
        assert sorted(archive.namelist()) == ["color.png", "manifest.json", "outline.png"]
    assert manifest["manifestVersion"] == "1.31" and manifest["name"] == {"short": "Release helper", "full": "Release helper"}
    assert manifest["id"] == APP and manifest["bots"] == [{
        "botId": APP, "scopes": ["personal", "team", "groupChat"], "supportsFiles": False, "isNotificationOnly": False,
    }]
    await receive(teams, activity())
    bot = await teams.database.bots.read(teams.product.actor, teams.bot_id)
    credentials.runtime.product_secrets, credentials.runtime.product_automations = credentials.vault, None
    await BotDeletionService(credentials.runtime).request(teams.product.actor, teams.bot_id, BotDelete(
        revision=bot.revision, request_key="delete-teams", confirm_name=bot.name,
    ))
    assert await rows(teams) == [] and await rows(teams, BotTeamsApp) == []
    with pytest.raises(HTTPException) as missing:
        await receive(teams, activity(identity="late"))
    assert missing.value.status_code == 404

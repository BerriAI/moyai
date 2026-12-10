"""A bot's Teams app, through the real adapter, admission and PostgreSQL."""

import io
import json
import os
import struct
import zipfile
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
import pytest_asyncio
from agentchat.channels.teams import Teams
from aiohttp import ClientResponseError
from fastapi import FastAPI, HTTPException
from httpx import ASGITransport, AsyncClient
from microsoft_agents.activity import ResourceResponse
from microsoft_agents.hosting.aiohttp import CloudAdapter
from microsoft_agents.hosting.core import ClaimsIdentity, JwtTokenValidator, OutboundHostValidator
from sqlalchemy import select, text, update
from test_bot_inbox import waiting
from test_product_credential_execution import admitted_product, credentials

from moyai.bot_contracts import BotControl, BotCreate, BotDelete
from moyai.bot_deletion import BotDeletionService
from moyai.bot_teams import (
    PART_BYTES,
    BotTeamsApp,
    BotTeamsConfigure,
    BotTeamsDisconnect,
    BotTeamsMessage,
    parts,
    routes,
)
from moyai.models import Turn

__all__ = ["admitted_product", "credentials"]
pytestmark = pytest.mark.skipif(not os.getenv("MOYAI_TEST_POSTGRES"), reason="Disposable PostgreSQL required.")

APP = "11111111-1111-1111-1111-111111111111"
TENANT = "22222222-2222-2222-2222-222222222222"
ALICE = "33333333-3333-3333-3333-333333333333"
SERVICE_URL = "https://smba.trafficmanager.net/amer/"


def activity(content="Summarize the release", *, identity="first", kind="personal", sender=ALICE, mentioned=True, name="Alice"):
    mention = {"type": "mention", "text": "<at>Bot</at>", "mentioned": {"id": f"28:{APP}"}}
    return json.dumps({
        "id": identity, "type": "message", "channelId": "msteams", "text": content, "entities": [mention] * mentioned,
        "serviceUrl": SERVICE_URL,
        "from": {"id": "29:alice", "name": name, **({"aadObjectId": sender} if sender else {})},
        "recipient": {"id": f"28:{APP}", "name": "Bot"},
        "conversation": {"id": "conversation", "conversationType": kind, "tenantId": TENANT},
    }).encode()


def recorded_channel(monkeypatch):
    """The real Teams adapter, with Microsoft's signature check and its Bot Connector replaced: replies are kept."""
    monkeypatch.setattr(JwtTokenValidator, "validate_token", AsyncMock(return_value=ClaimsIdentity({
        "aud": APP, "iss": "https://api.botframework.com", "serviceurl": SERVICE_URL,
    }, "JWT")))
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
    return Teams(app_id=APP, app_password="synthetic", tenant_id=TENANT, adapter=CloudAdapter(
        channel_service_client_factory=SimpleNamespace(
            create_connector_client=AsyncMock(return_value=connector),
            create_user_token_client=AsyncMock(return_value=SimpleNamespace(close=AsyncMock())),
        ),
        host_validator=OutboundHostValidator(enabled=True),
    )), sent, replies, failures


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
    channel, sent, replies, failures = recorded_channel(monkeypatch)
    bot = (await database.bots.create(product.actor, BotCreate(request_key="teams", name="Release helper"))).bot
    view = await database.bot_teams.configure(product.actor, bot.id, BotTeamsConfigure(
        revision=bot.revision, app_id=APP, client_secret="synthetic", tenant_id=APP,
    ))
    assert view.app_id == APP and view.tenant_id == view.app_tenant_id == TENANT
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


async def pause(teams):
    bot = await teams.database.bots.read(teams.product.actor, teams.bot_id)
    await teams.database.bots.control(teams.product.actor, teams.bot_id, BotControl(revision=bot.revision, action="pause"))


def refused(status, **headers):
    """Microsoft's answer to a reply, as the connector client raises it."""
    return ClientResponseError(SimpleNamespace(real_url=SERVICE_URL), (), status=status, headers=headers)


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
    teams.failures.append(refused(429, **{"Retry-After": "120"}))
    await teams.service.pump()
    await teams.service.pump()
    assert teams.sent == [] and [row.status for row in await rows(teams)] == ["ready"]
    assert (await rows(teams))[0].next_attempt > (datetime.now(UTC) + timedelta(seconds=100)).isoformat()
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
        await pause(teams)
    else:
        teams.failures.append(refused(403))
    await teams.service.pump()
    await teams.service.pump()
    assert teams.sent == [] and [row.status for row in await rows(teams)] == ["failed"]


async def test_access_is_checked_again_before_a_throttled_reply_is_sent(teams):
    await receive(teams, activity())
    await teams.service.pump()
    await run(teams, output="Shipped on Tuesday.")
    teams.failures.append(refused(429))
    await teams.service.pump()
    assert [row.status for row in await rows(teams)] == ["ready"]
    await pause(teams)
    async with teams.database.sessions.begin() as db:  # The wait Microsoft asked for has passed.
        await db.execute(update(BotTeamsMessage).values(next_attempt=""))
    await teams.service.pump()
    assert teams.sent == [] and [row.status for row in await rows(teams)] == ["failed"]


async def test_disconnecting_teams_ends_work_that_has_not_started(teams):
    assert await receive(teams, activity())
    [queued] = await rows(teams)
    bot = await teams.database.bots.read(teams.product.actor, teams.bot_id)
    await teams.service.configure(teams.product.actor, teams.bot_id, BotTeamsDisconnect(revision=bot.revision))
    await teams.service.admit(queued)  # A pass that had read the message before the disconnect.
    await teams.service.pump()
    assert await teams.database.claim_next() is None
    assert teams.sent == [] and [row.status for row in await rows(teams)] == ["failed"]


async def test_a_message_authenticated_before_the_application_was_replaced_is_not_saved(teams, monkeypatch):
    channel = teams.service.adapter(None)

    async def accept(*request):
        message = await channel.accept(*request)
        bot = await teams.database.bots.read(teams.product.actor, teams.bot_id)
        await teams.service.configure(teams.product.actor, teams.bot_id, BotTeamsConfigure(
            revision=bot.revision, app_id=APP, client_secret="replaced",
        ))
        return message

    monkeypatch.setattr(teams.service, "adapter", lambda app: SimpleNamespace(accept=accept))
    with pytest.raises(HTTPException) as replaced:
        await receive(teams, activity())
    assert replaced.value.status_code == 404 and await rows(teams) == []


async def test_the_bot_is_in_the_tenant_its_people_sign_in_with_and_keeps_it_when_the_setting_goes(teams):
    async with teams.database.sessions() as db:
        app = await db.get(BotTeamsApp, teams.bot_id)
    assert type(teams.service).adapter(teams.service, app)._tenant_id == TENANT  # Not the one given with it.
    teams.product.adapter.settings = teams.product.adapter.settings.model_copy(update={"entra_tenant_id": ""})
    teams.service.adapters.clear()
    assert type(teams.service).adapter(teams.service, app)._tenant_id == TENANT


async def test_teams_is_not_connected_at_an_address_microsoft_cannot_reach(teams, monkeypatch):
    monkeypatch.setattr(teams.database.settings, "public_url", "http://moyai.example.test")
    with pytest.raises(HTTPException) as unreachable:
        await teams.service.configure(teams.product.actor, teams.bot_id, BotTeamsConfigure(revision=1, app_id=APP, client_secret="s"))
    assert (unreachable.value.status_code, unreachable.value.detail) == (
        409, "Teams needs this deployment's public HTTPS URL, and Microsoft sign-in unless LiteLLM Gateway signs everyone in.",
    )


async def test_the_routes_bound_the_request_and_serve_the_package_as_a_download(teams):
    app = FastAPI()
    app.include_router(routes(SimpleNamespace(database=teams.database), lambda: teams.product.actor))
    async with AsyncClient(transport=ASGITransport(app), base_url="https://moyai.example.test") as client:
        oversized = await client.post(f"/hooks/bots/{teams.bot_id}/teams", content=b" " * 262_145)
        package = await client.get(f"/api/bots/{teams.bot_id}/teams/package")
    assert oversized.status_code == 413
    assert package.headers["content-disposition"] == 'attachment; filename="teams-app.zip"'
    assert package.headers["content-type"] == "application/zip" and zipfile.is_zipfile(io.BytesIO(package.content))


async def test_the_app_package_installs_the_bot_and_deleting_the_bot_erases_teams(teams, credentials):
    package = await teams.service.package(teams.product.actor, teams.bot_id)
    with zipfile.ZipFile(io.BytesIO(package)) as archive:
        manifest = json.loads(archive.read("manifest.json"))
        assert sorted(archive.namelist()) == ["color.png", "manifest.json", "outline.png"]
        icons = [struct.unpack(">II", archive.read(name)[16:24]) for name in ("color.png", "outline.png")]
    assert icons == [(192, 192), (32, 32)]  # The pixel sizes Teams requires.
    assert manifest["manifestVersion"] == "1.31" and manifest["name"] == {"short": "Release helper", "full": "Release helper"}
    assert manifest["supportsChannelFeatures"] == "tier1"  # Teams refuses to install the package without it.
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

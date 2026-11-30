"""Exact OAuth giver selection through the existing provider credential resolver."""

import json

import pytest
from fastapi import HTTPException
from sqlalchemy import update
from test_bot_execution import active_bot, share
from test_bots import create, person
from test_google_personal_oauth import ACCESS, connect, google_oauth
from test_personal_oauth import oauth

from moyai.bot_contracts import BotConnectionAdd
from moyai.models import Connection
from moyai.personal_oauth import connection_id, credentials

__all__ = ["google_oauth", "oauth"]


@pytest.mark.parametrize("provider", ["gmail", "google_calendar"])
async def test_bot_uses_granted_oauth_owner_and_rechecks_revocation(runtime, actor, google_oauth, provider):
    client, backend = google_oauth
    await connect(client, backend, provider, proactive=False)
    source_id = connection_id(actor.id, provider)
    async with runtime.database.sessions() as db:
        revision = (await db.get(Connection, source_id)).revision
    bot = (await create(runtime, actor)).bot
    member = await person(runtime)
    await runtime.database.bot_resources.add(actor, bot.id, BotConnectionAdd(
        revision=1, connection_id=source_id, connection_revision=revision, acknowledge_access=True,
    ))
    await share(runtime, actor, await runtime.database.bots.read(actor, bot.id), member)
    _, prepared = await active_bot(runtime, member, bot.id)
    grant = prepared.scope.grants[0]
    assert grant.id == source_id and grant.policy["oauth"]
    assert "access_token" not in json.dumps(grant.policy)
    async with runtime.database.sessions.begin() as db:
        assert await runtime.database.bot_execution.connection_giver(db, prepared.scope, grant) == actor.id
    assert (await credentials(runtime.database, prepared.scope, grant))["access_token"] == ACCESS
    assert len(backend.requests) == 2  # initial consent only, no sender-account lookup
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(Connection).where(Connection.id == source_id).values(enabled=False))
    with pytest.raises((HTTPException, PermissionError)):
        await credentials(runtime.database, prepared.scope, grant)

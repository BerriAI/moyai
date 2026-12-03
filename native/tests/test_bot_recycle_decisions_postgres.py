"""Competing native Stop/Recycle transactions keep explicit Stop protection."""

import asyncio
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from sqlalchemy import text, update
from sqlalchemy.exc import DBAPIError
from test_bot_execution import active_bot, share
from test_bot_restart import restart
from test_bots import create, person
from test_dispatch_capacity import postgres_database

from moyai.bot_execution_models import BotRuntimeState, BotSession
from moyai.models import Session, User

__all__ = ["postgres_database"]


@pytest.mark.parametrize("member_stops", [False, True])
async def test_competing_stop_and_recycle_cannot_reenable_old_child_decisions(postgres_database, member_stops):
    database, actor = postgres_database
    runtime = SimpleNamespace(database=database, admission=database.admission, security=database.security)
    bot = (await create(runtime, actor)).bot
    stopper = actor
    if member_stops:
        stopper = await person(runtime)
        await share(runtime, actor, bot, stopper)
    root, _ = await active_bot(runtime, actor, bot.id)
    await asyncio.wait_for(asyncio.gather(
        database.stop(stopper, root.session_id),
        restart(runtime, actor, bot.id),
    ), 20)
    async with database.sessions() as db:
        session = await db.get(Session, root.session_id)
        owner = await db.get(BotSession, root.session_id)
        state = await db.get(BotRuntimeState, bot.id)
        assert session and owner and state
        assert session.status == "stopped" and owner.closed_reason == "session_stopped"
        assert state.session_id is None
        assert not await database.bot_execution.recycled_coordinator(db, session, bot.id)


async def test_configuration_identity_read_lock_still_fences_revocation(postgres_database):
    database, actor = postgres_database
    runtime = SimpleNamespace(database=database)
    bot = (await create(runtime, actor)).bot
    async with database.sessions.begin() as db:
        await database.bots.require(db, actor, bot.id, "configure", lock=True)
        with pytest.raises(DBAPIError) as blocked:
            async with database.sessions.begin() as revoker:
                await revoker.execute(text("SET LOCAL lock_timeout='150ms'"))
                await revoker.execute(update(User).where(User.id == actor.id).values(auth_version=2))
        assert getattr(blocked.value.orig, "sqlstate", None) == "55P03"
    async with database.sessions.begin() as db:
        await db.execute(update(User).where(User.id == actor.id).values(auth_version=2))
    with pytest.raises(HTTPException) as denied:
        await database.bots.read(actor, bot.id)
    assert denied.value.status_code == 401

"""Exercise the actual authorization fence while PostgreSQL changes lifecycle state."""

from __future__ import annotations

import asyncio
import os
from types import SimpleNamespace
from unittest.mock import AsyncMock
from urllib.parse import urlsplit, urlunsplit
from uuid import uuid4

import asyncpg
import pytest
import pytest_asyncio
from pydantic_ai import Conversation, ConversationTypeAdapter
from sqlalchemy import select

from moyai.contracts import NewMessage, NewSession
from moyai.database import Database
from moyai.models import User
from moyai.security import Security
from moyai.settings import Settings

REFERENCE = {"provider": "modal", "id": "sb-transition-race"}


@pytest_asyncio.fixture
async def race(tmp_path, monkeypatch):
    address = os.getenv("MOYAI_TEST_POSTGRES")
    if not address:
        pytest.skip("Set a disposable local PostgreSQL URL.")
    parsed = urlsplit(address)
    assert parsed.hostname in {"127.0.0.1", "localhost", "::1"}
    name = "moyai_keepalive_" + uuid4().hex
    admin = await asyncpg.connect(address)
    await admin.execute(f'CREATE DATABASE "{name}" ENCODING \'UTF8\' TEMPLATE template0')
    url = urlunsplit(parsed._replace(path="/" + name))
    settings = Settings(
        _env_file=None, data_dir=tmp_path, database_url=url, default_model="test",
        workspace_password="local-test-password", computer_idle_timeout=60,
        encryption_key="isolated-keepalive-postgres-test-key-only",
    )
    database = Database(settings, Security(settings.master_key))
    blocker = None
    try:
        await database.start()
        async with database.sessions() as db:
            actor = await db.scalar(select(User).where(User.username == "admin"))
        session = await database.create_session(actor, NewSession())
        turn = await database.admission.submit(actor, session.id, NewMessage(prompt="Save my work.", request_key="race"))
        await database.claim_next()
        prepared = await database.admission.prepare(turn.id)
        await database.save_workspace_reference(prepared.scope, REFERENCE)
        process = SimpleNamespace(wait=SimpleNamespace(aio=AsyncMock(return_value=0)))
        sandbox = SimpleNamespace(
            poll=SimpleNamespace(aio=AsyncMock(return_value=None)),
            exec=SimpleNamespace(aio=AsyncMock(return_value=process)),
        )
        attach = AsyncMock(return_value=sandbox)
        monkeypatch.setattr("moyai.computer_keepalive.modal.Sandbox.from_id.aio", attach)
        monkeypatch.setattr("moyai.runtime.current", lambda: SimpleNamespace(database=database, settings=settings))
        blocker = await asyncpg.connect(url)
        yield SimpleNamespace(
            database=database, actor=actor, session=session, turn=turn, prepared=prepared,
            admin=admin, blocker=blocker, name=name, sandbox=sandbox, attach=attach,
        )
    finally:
        if blocker is not None:
            await blocker.close()
        await database.close()
        await admin.execute(f'DROP DATABASE "{name}" WITH (FORCE)')
        await admin.close()


async def wait_for_lock(race, task: asyncio.Task, table: str) -> None:
    async with asyncio.timeout(5):
        while not await race.admin.fetchval(
            "SELECT EXISTS(SELECT 1 FROM pg_stat_activity "
            "WHERE datname=$1 AND wait_event_type='Lock' AND query LIKE $2)",
            race.name, f"UPDATE {table} %",
        ):
            if task.done():
                await task
                raise AssertionError("The operation bypassed the expected row lock.")
            await asyncio.sleep(.01)


async def accept_answer(race, *, deferred: bool = False, checkpoint: bool = True) -> None:
    assert await race.database.save_result(
        race.prepared.scope,
        conversation=ConversationTypeAdapter.dump_json(Conversation(
            conversation_id=race.prepared.scope.conversation_id,
        )).decode(),
        output="" if deferred else "Saved.", workspace=REFERENCE, usage={},
        deferred=deferred, checkpoint_workspace=checkpoint,
    )

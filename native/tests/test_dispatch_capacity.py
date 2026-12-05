"""Durable batching and commit/rollback notification regressions."""

from __future__ import annotations

import asyncio
import os
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import asyncpg
import pytest
import pytest_asyncio
from sqlalchemy import select

from moyai.contracts import NewMessage, NewSession
from moyai.database import Database
from moyai.dispatch_wakeups import DispatchWakeups, channel
from moyai.models import Turn, User
from moyai.security import Security
from moyai.settings import Settings
from moyai.worker import dispatcher


async def submissions(database, actor, count):
    turns = []
    for index in range(count):
        session = await database.create_session(actor, NewSession())
        turns.append(await database.admission.submit(
            actor, session.id, NewMessage(prompt=f"Task {index}", request_key=str(uuid4())),
        ))
    return turns


@pytest_asyncio.fixture
async def postgres_database(tmp_path):
    url = os.getenv("MOYAI_TEST_POSTGRES")
    if not url:
        pytest.skip("Disposable local PostgreSQL required.")
    schema = f"moyai_dispatch_{uuid4().hex}"
    admin = await asyncpg.connect(url)
    await admin.execute(f'CREATE SCHEMA "{schema}"')
    settings = Settings(
        _env_file=None, database_url=url, database_schema=schema, data_dir=tmp_path,
        encryption_key="dispatch-fixture-key-at-least-32-bytes", default_model="test",
    )
    database = Database(settings, Security(settings.master_key))
    try:
        await database.start()
        async with database.sessions.begin() as db:
            actor = User(username="dispatch", display_name="Dispatch", password="unused")
            db.add(actor)
            await db.flush()
        yield database, actor
    finally:
        await database.close()
        await admin.execute(f'DROP SCHEMA "{schema}" CASCADE')
        await admin.close()


async def test_postgres_submission_notifies_only_after_outer_commit_and_never_after_rollback(postgres_database):
    database, actor = postgres_database
    session = await database.create_session(actor, NewSession())
    async with DispatchWakeups(database.settings) as listener:
        await asyncio.wait_for(listener.ready.wait(), 5)
        listener.event.clear()
        async with database.sessions.begin() as db:
            committed = await database.admission.submit(
                actor, session.id, NewMessage(prompt="Committed", request_key="commit"), db=db,
            )
            with pytest.raises(TimeoutError):
                await asyncio.wait_for(listener.event.wait(), .05)
        await asyncio.wait_for(listener.event.wait(), 2)
        listener.event.clear()
        async with database.sessions() as db:
            await db.begin()
            rolled_back = await database.admission.submit(
                actor, session.id, NewMessage(prompt="Discarded", request_key="rollback"), db=db,
            )
            await db.rollback()
        with pytest.raises(TimeoutError):
            await asyncio.wait_for(listener.event.wait(), .1)
        async with database.sessions() as db:
            assert await db.get(Turn, committed.id) is not None
            assert await db.get(Turn, rolled_back.id) is None


async def test_committed_api_write_wakes_coordinator_without_waiting_for_fallback(
    postgres_database, monkeypatch,
):
    import moyai.dispatch_wakeups as notifications

    monkeypatch.setattr(notifications, "FALLBACK_SECONDS", 30)
    database, actor = postgres_database
    completed = asyncio.Event()
    client = SimpleNamespace(start_workflow=AsyncMock(side_effect=lambda *a, **k: completed.set()))
    runtime = SimpleNamespace(
        database=database, settings=database.settings, product_automations=None,
        connect=AsyncMock(return_value=client),
    )
    listener = DispatchWakeups(database.settings)
    task = asyncio.create_task(dispatcher(runtime, wakeups=listener))
    try:
        await asyncio.wait_for(listener.ready.wait(), 5)
        await submissions(database, actor, 1)
        await asyncio.wait_for(completed.wait(), 3)
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
    client.start_workflow.assert_awaited_once()


def test_notification_channel_is_scoped_to_native_schema_and_queue():
    first = Settings(_env_file=None, database_schema="moyai_one", temporal_queue="first")
    assert channel(first) == channel(first.model_copy())
    assert channel(first) != channel(first.model_copy(update={"temporal_queue": "second"}))
    assert channel(first) != channel(first.model_copy(update={"database_schema": "moyai_two"}))


async def test_postgres_busy_session_does_not_block_other_admissions(postgres_database):
    database, actor = postgres_database
    turns = await submissions(database, actor, 3)
    async with database.sessions.begin() as held:
        from moyai.models import Session

        await held.scalar(select(Session).where(Session.id == turns[0].session_id).with_for_update())
        claimed = await asyncio.wait_for(database.claim_batch(3), 1)
        assert {turn.id for turn in claimed} == {turn.id for turn in turns[1:]}
    assert (await database.claim_next()).id == turns[0].id


async def test_listener_reconnects_after_database_disconnect(postgres_database):
    database, actor = postgres_database
    admin = await asyncpg.connect(database.settings.postgres_url)
    try:
        async with DispatchWakeups(database.settings) as listener:
            await asyncio.wait_for(listener.ready.wait(), 5)
            query = "SELECT pid FROM pg_stat_activity WHERE application_name=$1"
            previous = await admin.fetchval(query, channel(database.settings))
            assert previous is not None
            await admin.fetchval("SELECT pg_terminate_backend($1)", previous)
            async with asyncio.timeout(5):
                while True:
                    current = await admin.fetchval(query, channel(database.settings))
                    if current is not None and current != previous and listener.ready.is_set():
                        break
                    await asyncio.sleep(.01)
            listener.event.clear()
            await submissions(database, actor, 1)
            await asyncio.wait_for(listener.event.wait(), 2)
    finally:
        await admin.close()

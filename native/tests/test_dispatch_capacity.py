"""Durable batching and commit/rollback notification regressions."""

from __future__ import annotations

import os
from uuid import uuid4

import asyncpg
import pytest
import pytest_asyncio

from moyai.contracts import NewMessage, NewSession
from moyai.database import Database
from moyai.dispatch_wakeups import channel
from moyai.models import User
from moyai.security import Security
from moyai.settings import Settings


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


def test_notification_channel_is_scoped_to_native_schema_and_queue():
    first = Settings(_env_file=None, database_schema="moyai_one", temporal_queue="first")
    assert channel(first) == channel(first.model_copy())
    assert channel(first) != channel(first.model_copy(update={"temporal_queue": "second"}))
    assert channel(first) != channel(first.model_copy(update={"database_schema": "moyai_two"}))

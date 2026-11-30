"""Deletion through the application interface; actual-app proof is separate."""

import asyncio
import hashlib
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from pydantic_ai_harness.memory import MemoryOperation
from sqlalchemy import select, update
from test_bot_execution import share
from test_bots import create, person
from test_dispatch_capacity import postgres_database

from moyai.bot_contracts import BotControl, BotDelete
from moyai.bot_deletion import BotDeletionService
from moyai.bot_memory import BotMemoryStore
from moyai.bot_models import Bot, BotChange
from moyai.bot_slack_models import BotSlackApp
from moyai.contracts import NewMessage
from moyai.delegation import DelegationService
from moyai.models import Session, Turn, User
from moyai.stores import NativeStores

__all__ = ["postgres_database"]


def deletion(bot):
    return BotDelete(revision=bot.revision, request_key="delete-bot-request", confirm_name=bot.name)


async def test_delete_is_irreversible_scoped_and_retryable(runtime, actor):
    first, other = (await create(runtime, actor)).bot, (await create(runtime, actor, "other")).bot
    service = BotDeletionService(runtime)
    prefix = "bots/" + hashlib.sha256(first.id.encode()).hexdigest() + "/"
    foreign = "bots/" + hashlib.sha256(other.id.encode()).hexdigest() + "/web/old/main/MEMORY.md"
    for path in (prefix + "web/old/main/MEMORY.md", prefix + "slack/new/main/MEMORY.md", foreign):
        await runtime.stores.memory.write(path, "Saved note", expected_version=None)
    await runtime.database.bot_execution.open(actor, first.id)
    body = deletion(first)
    assert (await service.request(actor, first.id, body)).state == "deleting"
    assert (await service.request(actor, first.id, body)).state == "deleting"
    with pytest.raises(HTTPException):
        await runtime.database.bot_execution.open(actor, first.id)
    assert await service.finish(first.id)
    assert await service.finish(first.id)
    assert (await service.request(actor, first.id, body)).state == "deleted"
    assert await runtime.stores.memory.list_paths(prefix, limit=100) == []
    assert (await runtime.stores.memory.read(foreign, max_chars=100)).content == "Saved note"
    assert [row.id for row in await runtime.database.bots.list(actor)] == [other.id]
    with pytest.raises(HTTPException):
        await create(runtime, actor)
    with pytest.raises(HTTPException):
        await runtime.database.bots.control(actor, first.id, BotControl(revision=3, action="unarchive"))
    async with runtime.database.sessions() as db:
        bot = await db.get(Bot, first.id)
        assert bot.name == "Deleted bot" and runtime.security.unseal(bot.instructions) == b""
        assert len(list(await db.scalars(select(BotChange).where(BotChange.action == "delete_requested")))) == 1


async def test_delete_requires_current_name_revision_and_creator_or_admin(runtime, actor):
    bot = (await create(runtime, actor)).bot
    member = await person(runtime)
    await share(runtime, actor, bot, member)
    bot = await runtime.database.bots.read(actor, bot.id)
    service = BotDeletionService(runtime)
    for who, body, status in (
        (member, deletion(bot), 403),
        (actor, deletion(bot).model_copy(update={"revision": 1}), 409),
        (actor, deletion(bot).model_copy(update={"confirm_name": "Wrong name"}), 409),
    ):
        with pytest.raises(HTTPException) as error:
            await service.request(who, bot.id, body)
        assert error.value.status_code == status
    admin = await person(runtime, "other-admin", role="admin")
    with pytest.raises(HTTPException):  # manage permission does not reveal chat/settings
        await runtime.database.bots.settings(admin, bot.id)
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(User).where(User.id == admin.id).values(role="member"))
    with pytest.raises(HTTPException) as downgraded:
        await service.request(admin, bot.id, deletion(bot))
    assert downgraded.value.status_code == 403
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(User).where(User.id == admin.id).values(role="admin"))
    assert (await service.request(admin, bot.id, deletion(bot))).state == "deleting"
    with pytest.raises(HTTPException):
        await runtime.database.bots.read(member, bot.id)


async def test_delete_stops_root_children_and_queue_before_cleanup(runtime, actor):
    bot = (await create(runtime, actor)).bot
    root = await runtime.database.bot_execution.submit(actor, bot.id, NewMessage(prompt="Task", request_key="root"))
    await runtime.database.claim_next()
    scope = (await runtime.database.admission.prepare(root.id)).scope
    child = await DelegationService(runtime.database).start(scope, "child", "Bounded assignment")
    queued = await runtime.database.bot_execution.submit(actor, bot.id, NewMessage(prompt="Next", request_key="next"))
    service = BotDeletionService(runtime)
    await service.request(actor, bot.id, deletion(bot))
    assert not await service.finish(bot.id)
    async with runtime.database.sessions() as db:
        for turn_id in (root.id, queued.id):
            assert (await db.get(Turn, turn_id)).status == "stopped"
        assert (await db.get(Session, child["session_id"])).deleted
    with pytest.raises((HTTPException, PermissionError)):
        await runtime.database.authorize_scope(scope)
    await runtime.database.stopped(root.id)
    assert await service.finish(bot.id)


async def test_deleted_bot_clears_local_slack_credentials_without_claiming_uninstall(runtime, actor):
    from moyai.bot_slack_events import BotSlackEvents

    bot = (await create(runtime, actor)).bot
    async with runtime.database.sessions.begin() as db:
        db.add(BotSlackApp(
            bot_id=bot.id, app_id="A-BOT", client_id="C-BOT",
            credentials=runtime.security.seal("private"), installation=runtime.security.seal("private"),
            channels='["C1"]',
        ))
    await BotDeletionService(runtime).request(actor, bot.id, deletion(bot))
    async with runtime.database.sessions() as db:
        app = await db.get(BotSlackApp, bot.id)
        assert app.credentials == "" and app.installation is None and app.channels == "[]"
        assert app.generation == 2
    with pytest.raises(HTTPException) as unavailable:
        await BotSlackEvents(runtime.database).receive(bot.id, b"{}", {})
    assert unavailable.value.status_code == 404


async def test_cleanup_outage_remains_pending_and_retries_after_restart(runtime, actor, monkeypatch):
    bot = (await create(runtime, actor)).bot
    service = BotDeletionService(runtime)
    await service.request(actor, bot.id, deletion(bot))
    listing = runtime.stores.memory.list_paths

    async def unavailable(*args, **kwargs):
        raise OSError("storage unavailable")

    monkeypatch.setattr(runtime.stores.memory, "list_paths", unavailable)
    await service.reconcile()
    assert (await runtime.database.bots.read(actor, bot.id)).state == "deleting"
    monkeypatch.setattr(runtime.stores.memory, "list_paths", listing)
    await BotDeletionService(runtime).reconcile()
    assert (await runtime.database.bots.read(actor, bot.id)).state == "deleted"


async def test_pg_deletion_waits_for_admitted_memory_writer_and_blocks_recreation(postgres_database, monkeypatch):
    database, actor = postgres_database
    stores = NativeStores(database.settings)
    await stores.start(provision=True)
    runtime = SimpleNamespace(database=database, stores=stores, product_secrets=None, product_automations=None)
    try:
        bot = (await create(runtime, actor)).bot
        root = await database.bot_execution.submit(actor, bot.id, NewMessage(prompt="Task", request_key="root"))
        await database.claim_next()
        scope = (await database.admission.prepare(root.id)).scope
        memory = BotMemoryStore(database, stores.memory, scope)
        entered, release = asyncio.Event(), asyncio.Event()
        original = stores.memory.write

        async def slow_write(*args, **kwargs):
            entered.set()
            await release.wait()
            return await original(*args, **kwargs)

        monkeypatch.setattr(stores.memory, "write", slow_write)
        write = asyncio.create_task(memory.write(
            memory.prefix + "MEMORY.md", "Before deletion", expected_version=None,
            operation=MemoryOperation("old-write", "original"),
        ))
        await asyncio.wait_for(entered.wait(), 5)
        service = BotDeletionService(runtime)
        remove = asyncio.create_task(service.request(actor, bot.id, deletion(bot)))
        await asyncio.sleep(.1)
        assert not remove.done()
        release.set()
        await asyncio.wait_for(asyncio.gather(write, remove), 10)
        await database.stopped(root.id)
        assert await service.finish(bot.id)
        with pytest.raises((HTTPException, PermissionError)):
            await memory.write(memory.prefix + "MEMORY.md", "Recreated", expected_version=None)
        assert await stores.memory.read(memory.prefix + "MEMORY.md", max_chars=100) is None
    finally:
        await stores.close()

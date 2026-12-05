"""Deletion through the application interface; actual-app proof is separate."""

import asyncio
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from pydantic_ai_harness.memory import MemoryOperation
from test_bots import create
from test_dispatch_capacity import postgres_database

from moyai.bot_contracts import BotDelete
from moyai.bot_deletion import BotDeletionService
from moyai.bot_memory import BotMemoryStore
from moyai.contracts import NewMessage
from moyai.stores import NativeStores

__all__ = ["postgres_database"]


def deletion(bot):
    return BotDelete(revision=bot.revision, request_key="delete-bot-request", confirm_name=bot.name)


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

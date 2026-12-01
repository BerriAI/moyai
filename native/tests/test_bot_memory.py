"""Real Harness storage, with isolated authorization changes at the adapter seam."""

from dataclasses import replace
from types import SimpleNamespace

import pytest
from pydantic_ai import RunContext, RunUsage
from pydantic_ai.models.test import TestModel
from pydantic_ai_harness.memory import MemoryOperation
from test_bot_authority import scope

from moyai.bot_memory import BOT_FILES_GUIDANCE, BOT_MEMORY_GUIDANCE, BotMemoryStore
from moyai.product_memory_store import memory_capability


@pytest.fixture
def authorization(runtime, monkeypatch):
    state = SimpleNamespace(allowed=True, calls=[])

    async def check(value, **kwargs):
        state.calls.append(value)
        if not state.allowed:
            raise PermissionError("Access revoked.")
        return value.grants

    monkeypatch.setattr(runtime.database, "authorize_scope", check)
    return state


async def test_sdk_memory_persists_for_the_bot_across_senders_and_recycling(runtime, authorization):
    original = scope()
    store = BotMemoryStore(runtime.database, runtime.stores.memory, original)
    path = store.prefix + "MEMORY.md"
    result = await store.write(path, "Release freeze is Friday.", expected_version=None, operation=MemoryOperation("write", "first"))
    other = BotMemoryStore(runtime.database, runtime.stores.memory, replace(original, actor_id="sender-two", session_id="recycled"))
    assert (await other.read(path, max_chars=100)).content == "Release freeze is Friday."
    assert (await other.search(other.prefix, "Friday", limit=3, max_files=10, max_chars=200, max_file_chars=100)).matches
    assert await other.list_paths(other.prefix, limit=10) == [path]
    assert (await store.get_operation(MemoryOperation("write", "first"))).version == result.version
    assert len(authorization.calls) == 9


async def test_other_bots_audiences_and_grant_generations_cannot_read_or_replay_memory(runtime, authorization):
    original = scope()
    store = BotMemoryStore(runtime.database, runtime.stores.memory, original)
    operation = MemoryOperation("same-operation", "same-fingerprint")
    await store.write(store.prefix + "MEMORY.md", "Only bot one.", expected_version=None, operation=operation)
    for authority in (
        replace(original.bot, bot_id="bot-two"),
        replace(original.bot, audience="slack:workspace:channel"),
        replace(original.bot, resources=[]),
    ):
        other = BotMemoryStore(runtime.database, runtime.stores.memory, replace(original, bot=authority))
        assert await other.read(other.prefix + "MEMORY.md", max_chars=100) is None
        assert await other.get_operation(operation) is None
        with pytest.raises(PermissionError, match="another bot"):
            await other.read(store.prefix + "MEMORY.md", max_chars=100)
        result = await other.write(other.prefix + "MEMORY.md", "Separate note.", expected_version=None, operation=operation)
        assert result.existed is False and not result.replayed


async def test_revocation_blocks_writes_and_drops_content_revoked_during_read(runtime, authorization, monkeypatch):
    store = BotMemoryStore(runtime.database, runtime.stores.memory, scope())
    path = store.prefix + "MEMORY.md"
    authorization.allowed = False
    with pytest.raises(PermissionError):
        await store.write(path, "Not admitted.", expected_version=None)
    assert await runtime.stores.memory.read(path, max_chars=100) is None
    authorization.allowed = True
    await store.write(path, "Existing note.", expected_version=None)
    read = runtime.stores.memory.read

    async def revoked_during_read(*args, **kwargs):
        result = await read(*args, **kwargs)
        authorization.allowed = False
        return result

    monkeypatch.setattr(runtime.stores.memory, "read", revoked_during_read)
    with pytest.raises(PermissionError):
        await store.read(path, max_chars=100)


async def test_product_memory_uses_sdk_bot_store_without_loading_the_senders_library(runtime, authorization):
    service = SimpleNamespace(database=runtime.database)
    capability = memory_capability(service, native_store=runtime.stores.memory)
    registered = capability.get_toolset()
    value = scope()
    ctx = RunContext(deps=value, model=TestModel(), usage=RunUsage(), run_id=value.root_run_id)
    resolved = await capability.for_run(ctx)
    store, namespace = resolved.resolve_scope(ctx)
    assert isinstance(store, BotMemoryStore)
    assert namespace + "/" == store.prefix
    assert resolved.guidance == BOT_MEMORY_GUIDANCE + "\n\n" + BOT_FILES_GUIDANCE
    assert resolved.get_toolset() is registered
    await store.write(store.prefix + "MEMORY.md", "Bot-only fact.", expected_version=None)
    main, _paths, _truncated, _error = await resolved._load_snapshot(ctx)
    assert main.content == "Bot-only fact."

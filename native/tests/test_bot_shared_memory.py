"""Bot-owned knowledge survives resource changes without retaining provider access."""

from dataclasses import replace

import pytest
from pydantic_ai import RunContext, RunUsage
from pydantic_ai.models.test import TestModel
from pydantic_ai_harness.memory import MemoryConflictError, MemoryOperation
from sqlalchemy import delete, select
from test_bot_execution import active_bot, authorize
from test_bot_resources import access, connection
from test_bots import create
from test_delegated_sessions import finish

from moyai.bot_contracts import BotConnectionRevoke, BotControl
from moyai.bot_execution_models import BotTurnAuthority
from moyai.bot_memory import BOT_FILES_GUIDANCE, BOT_SHARED_MEMORY_GUIDANCE, BotMemoryStore
from moyai.bot_memory_library import BotMemoryLibrary
from moyai.bot_models import BotSharedMemory
from moyai.delegation import DelegationService
from moyai.product_memory_store import memory_capability


async def test_grant_changes_preserve_memory_and_receipts_but_revoke_old_provider_authority(runtime, actor):
    bot = (await create(runtime, actor)).bot
    source = await connection(runtime, actor)
    grant = await runtime.database.bot_resources.add(actor, bot.id, access(source))
    turn, first = await active_bot(runtime, actor, bot.id)
    store = BotMemoryStore(runtime.database, runtime.stores.memory, first.scope)
    operation = MemoryOperation("saved-note", "friday")
    saved = await store.write(store.prefix + "MEMORY.md", "Review is Friday.", expected_version=None, operation=operation)
    await finish(runtime, first, "Saved.")
    await runtime.database.bot_resources.revoke(actor, bot.id, grant.id, BotConnectionRevoke(revision=grant.revision))
    with pytest.raises(PermissionError):
        await authorize(runtime, turn)
    with pytest.raises(PermissionError):
        await store.read(store.prefix + "MEMORY.md", max_chars=100)
    _, second = await active_bot(runtime, actor, bot.id, key="after-revoke")
    fresh = BotMemoryStore(runtime.database, runtime.stores.memory, second.scope)
    assert second.scope.grants == []
    assert first.scope.conversation_id == second.scope.conversation_id
    assert first.scope.memory_namespace == second.scope.memory_namespace
    assert (await fresh.read(fresh.prefix + "MEMORY.md", max_chars=100)).content == "Review is Friday."
    assert (await fresh.get_operation(operation)).version == saved.version
    with pytest.raises(MemoryConflictError):
        await fresh.write(fresh.prefix + "MEMORY.md", "Overwrite unseen.", expected_version=None)
    library = BotMemoryLibrary(runtime.database, runtime.stores)
    listing = await library.listing(actor, bot.id)
    assert listing.memory_scope == "bot" and listing.paths == ["MEMORY.md"]


async def test_child_and_restarted_coordinator_reuse_memory_while_other_bots_and_legacy_scopes_do_not(runtime, actor):
    bot = (await create(runtime, actor)).bot
    _, first = await active_bot(runtime, actor, bot.id)
    store = BotMemoryStore(runtime.database, runtime.stores.memory, first.scope)
    await store.write(store.prefix + "MEMORY.md", "Review is Friday.", expected_version=None)
    legacy = replace(first.scope, bot=replace(first.scope.bot, memory_scope="audience"))
    await runtime.stores.memory.write(legacy.memory_namespace + "/main/legacy.md", "Old private note.", expected_version=None)
    await DelegationService(runtime.database).start(first.scope, "child", "Read the saved release note.")
    child_turn = await runtime.database.claim_next()
    child = await runtime.admission.prepare(child_turn.id)
    child_memory = BotMemoryStore(runtime.database, runtime.stores.memory, child.scope)
    assert child.scope.bot.memory_scope == "bot"
    assert await child_memory.list_paths(child_memory.prefix, limit=10) == [store.prefix + "MEMORY.md"]
    assert (await child_memory.read(store.prefix + "MEMORY.md", max_chars=100)).content == "Review is Friday."
    await finish(runtime, child, "Read.")
    await finish(runtime, first, "Done.")
    current = await runtime.database.bots.read(actor, bot.id)
    await runtime.database.bots.control(actor, bot.id, BotControl(revision=current.revision, action="restart"))
    _, restarted = await active_bot(runtime, actor, bot.id, key="restart")
    assert restarted.scope.session_id != first.scope.session_id
    assert restarted.scope.memory_namespace == first.scope.memory_namespace
    await finish(runtime, restarted, "Done.")
    other = (await create(runtime, actor, key="other")).bot
    _, unrelated = await active_bot(runtime, actor, other.id, key="other")
    other_memory = BotMemoryStore(runtime.database, runtime.stores.memory, unrelated.scope)
    assert await other_memory.list_paths(other_memory.prefix, limit=10) == []
    with pytest.raises(PermissionError):
        await other_memory.read(store.prefix + "MEMORY.md", max_chars=100)


@pytest.mark.parametrize("legacy", [True, False])
async def test_policy_is_frozen_in_authority_and_cannot_be_forged_or_silently_changed(runtime, actor, legacy):
    bot = (await create(runtime, actor)).bot
    if legacy:
        async with runtime.database.sessions.begin() as db:
            await db.execute(delete(BotSharedMemory).where(BotSharedMemory.bot_id == bot.id))
    turn, prepared = await active_bot(runtime, actor, bot.id)
    assert prepared.scope.bot.memory_scope == ("audience" if legacy else "bot")
    if legacy:
        # Existing sealed receipts did not contain the new field at all.
        async with runtime.database.sessions.begin() as db:
            binding = await db.get(BotTurnAuthority, turn.id)
            body = runtime.security.unseal(binding.authority)
            import json
            saved = json.loads(body)
            del saved["memory_scope"]
            binding.authority = runtime.security.seal(saved)
        assert (await authorize(runtime, turn))[0].memory_scope == "audience"
    forged = replace(prepared.scope, bot=replace(
        prepared.scope.bot, memory_scope="bot" if legacy else "audience",
    ))
    with pytest.raises(PermissionError, match="cannot be replaced"):
        await runtime.database.authorize_scope(forged)
    async with runtime.database.sessions.begin() as db:
        if legacy:
            db.add(BotSharedMemory(bot_id=bot.id))
        else:
            await db.execute(delete(BotSharedMemory).where(BotSharedMemory.bot_id == bot.id))
    with pytest.raises(PermissionError, match="memory scope changed"):
        await runtime.database.authorize_scope(prepared.scope)


async def test_creation_retry_keeps_one_policy_and_shared_guidance_matches_runtime_scope(runtime, actor):
    settings = await create(runtime, actor)
    assert (await create(runtime, actor)).bot.id == settings.bot.id
    async with runtime.database.sessions() as db:
        assert len(list(await db.scalars(select(BotSharedMemory)))) == 1
    _, prepared = await active_bot(runtime, actor, settings.bot.id)
    capability = memory_capability(runtime, native_store=runtime.stores.memory)
    ctx = RunContext(deps=prepared.scope, model=TestModel(), usage=RunUsage(), run_id=prepared.scope.root_run_id)
    assert (await capability.for_run(ctx)).guidance == BOT_SHARED_MEMORY_GUIDANCE + "\n\n" + BOT_FILES_GUIDANCE

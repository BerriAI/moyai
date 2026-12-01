"""Versioned file controls over the real native Harness store."""

from dataclasses import replace

import pytest
from fastapi import HTTPException
from sqlalchemy import delete, select
from test_bot_execution import active_bot
from test_bot_resources import access, connection
from test_bots import create, person

from moyai.bot_contracts import (
    BotConnectionRevoke,
    BotControl,
    BotMemberEdit,
    BotMemberRemove,
    BotMemoryDelete,
    BotPermissions,
)
from moyai.bot_memory import BotMemoryStore
from moyai.bot_memory_library import CONTENT_LIMIT, FILE_LIMIT, BotMemoryLibrary
from moyai.bot_models import BotChange, BotSharedMemory


async def setup(runtime, actor, *, legacy=False):
    bot = (await create(runtime, actor)).bot
    if legacy:
        async with runtime.database.sessions.begin() as db:
            await db.execute(delete(BotSharedMemory).where(BotSharedMemory.bot_id == bot.id))
    _, prepared = await active_bot(runtime, actor, bot.id)
    store = BotMemoryStore(runtime.database, runtime.stores.memory, prepared.scope)
    await store.write(store.prefix + "MEMORY.md", "Release notes belong to the bot.", expected_version=None)
    return bot, prepared, BotMemoryLibrary(runtime.database, runtime.stores)


async def deletion(library, actor, bot_id, *, path="MEMORY.md", key="delete"):
    listing = await library.listing(actor, bot_id)
    file = await library.read(actor, bot_id, path, listing.scope_id)
    return BotMemoryDelete(scope_id=file.scope_id, path=file.path, version=file.version, request_key=key)


async def test_legacy_library_keeps_bot_personal_and_slack_scopes_separate(runtime, actor):
    bot, prepared, library = await setup(runtime, actor, legacy=True)
    personal = replace(prepared.scope, bot=None)
    slack = replace(prepared.scope, bot=replace(prepared.scope.bot, audience="slack:private-channel"))
    for scope in (personal, slack):
        await runtime.stores.memory.write(scope.memory_namespace + "/main/private.md", "Private", expected_version=None)
    other = (await create(runtime, actor, key="other")).bot
    listing = await library.listing(actor, bot.id)
    assert listing.memory_scope == "audience"
    assert listing.paths == ["MEMORY.md"] and listing.can_delete and not listing.truncated
    file = await library.read(actor, bot.id, "MEMORY.md", listing.scope_id)
    assert file.content == "Release notes belong to the bot." and not file.truncated
    assert (await library.listing(actor, other.id)).paths == []
    with pytest.raises(HTTPException) as wrong_scope:
        await library.read(actor, other.id, "MEMORY.md", listing.scope_id)
    assert wrong_scope.value.status_code == 409


@pytest.mark.parametrize("permissions", [
    BotPermissions(), BotPermissions(can_share=True), BotPermissions(can_configure=True),
    BotPermissions(can_use=True), BotPermissions(can_use=True, can_configure=True),
])
async def test_reading_requires_use_and_deleting_requires_use_and_configure(runtime, actor, permissions):
    bot, _, library = await setup(runtime, actor)
    member = await person(runtime)
    body = await deletion(library, actor, bot.id)
    has_membership = any(permissions.model_dump().values())
    if has_membership:
        await runtime.database.bots.set_member(actor, bot.id, BotMemberEdit(
            revision=bot.revision, username=member.username, permissions=permissions, acknowledge_history=True,
        ))
    if permissions.can_use:
        assert (await library.listing(member, bot.id)).can_delete == permissions.can_configure
        assert (await library.read(member, bot.id, body.path, body.scope_id)).content
    else:
        for action in (library.listing(member, bot.id), library.read(member, bot.id, body.path, body.scope_id)):
            with pytest.raises(HTTPException) as denied:
                await action
            assert denied.value.status_code == (403 if has_membership else 404)
    if permissions.can_use and permissions.can_configure:
        assert (await library.delete(member, bot.id, body)).deleted
    else:
        with pytest.raises(HTTPException) as denied:
            await library.delete(member, bot.id, body)
        assert denied.value.status_code == (403 if has_membership else 404)


async def test_stale_delete_cannot_remove_changed_file_and_retry_does_not_remove_recreated_file(runtime, actor):
    bot, prepared, library = await setup(runtime, actor)
    body = await deletion(library, actor, bot.id)
    path = prepared.scope.memory_namespace + "/main/MEMORY.md"
    await runtime.stores.memory.write(path, "Changed", expected_version=body.version)
    with pytest.raises(HTTPException) as conflict:
        await library.delete(actor, bot.id, body)
    assert conflict.value.status_code == 409
    body = await deletion(library, actor, bot.id)
    assert not (await library.delete(actor, bot.id, body)).replayed
    assert (await library.listing(actor, bot.id)).paths == []
    await runtime.stores.memory.write(path, "Saved again from later work", expected_version=None)
    assert (await library.delete(actor, bot.id, body)).replayed
    assert (await library.read(actor, bot.id, body.path, body.scope_id)).content == "Saved again from later work"
    with pytest.raises(HTTPException) as key_reuse:
        await library.delete(actor, bot.id, await deletion(library, actor, bot.id))
    assert key_reuse.value.status_code == 409
    async with runtime.database.sessions() as db:
        events = list(await db.scalars(select(BotChange).where(BotChange.action == "memory_delete")))
    assert events and all(event.actor_id == actor.id for event in events)
    assert all("MEMORY.md" not in event.detail for event in events)


async def test_receipt_recovers_when_native_audit_transaction_fails(runtime, actor, monkeypatch):
    bot, prepared, library = await setup(runtime, actor)
    body = await deletion(library, actor, bot.id)
    original = runtime.database.bots._change
    def unavailable(*args, **kwargs):
        raise RuntimeError("Native audit transaction failed")
    monkeypatch.setattr(runtime.database.bots, "_change", unavailable)
    with pytest.raises(RuntimeError):
        await library.delete(actor, bot.id, body)
    assert await runtime.stores.memory.read(prepared.scope.memory_namespace + "/main/MEMORY.md", max_chars=1) is None
    monkeypatch.setattr(runtime.database.bots, "_change", original)
    assert (await library.delete(actor, bot.id, body)).replayed


@pytest.mark.parametrize("legacy", [True, False])
async def test_memory_after_pause_and_account_changes_respects_the_bots_original_policy(runtime, actor, legacy):
    bot, prepared, library = await setup(runtime, actor, legacy=legacy)
    before = await library.listing(actor, bot.id)
    await runtime.database.bots.control(actor, bot.id, BotControl(revision=1, action="pause"))
    assert await library.listing(actor, bot.id) == before
    await runtime.database.bots.control(actor, bot.id, BotControl(revision=2, action="resume"))
    source = await connection(runtime, actor)
    grant = await runtime.database.bot_resources.add(actor, bot.id, access(source).model_copy(update={"revision": 3}))
    granted = await library.listing(actor, bot.id)
    if legacy:
        assert granted.scope_id != before.scope_id and granted.paths == []
        with pytest.raises(HTTPException) as old:
            await library.read(actor, bot.id, "MEMORY.md", before.scope_id)
        assert old.value.status_code == 409
    else:
        assert granted.memory_scope == "bot"
        assert granted == before
        assert (await library.read(actor, bot.id, "MEMORY.md", before.scope_id)).content
    # Stable saved knowledge does not keep a revoked execution alive.
    with pytest.raises(PermissionError):
        await BotMemoryStore(runtime.database, runtime.stores.memory, prepared.scope).read(
            prepared.scope.memory_namespace + "/main/MEMORY.md", max_chars=100,
        )
    await runtime.database.bot_resources.revoke(actor, bot.id, grant.id, BotConnectionRevoke(revision=grant.revision))
    assert (await library.listing(actor, bot.id)).scope_id == before.scope_id


async def test_access_revoked_during_read_clears_the_result(runtime, actor, monkeypatch):
    bot, _, library = await setup(runtime, actor)
    member = await person(runtime)
    await runtime.database.bots.set_member(actor, bot.id, BotMemberEdit(
        revision=1, username=member.username, permissions=BotPermissions(can_use=True), acknowledge_history=True,
    ))
    listing = await library.listing(member, bot.id)
    original = runtime.stores.memory.read
    async def revoke_after_read(*args, **kwargs):
        result = await original(*args, **kwargs)
        await runtime.database.bots.remove_member(actor, bot.id, BotMemberRemove(revision=2, user_id=member.id))
        return result
    monkeypatch.setattr(runtime.stores.memory, "read", revoke_after_read)
    with pytest.raises(HTTPException) as revoked:
        await library.read(member, bot.id, "MEMORY.md", listing.scope_id)
    assert revoked.value.status_code == 404


@pytest.mark.parametrize("path", ["../private", "/private", "notes/../../private", "notes\\private", "\x00private"])
async def test_paths_cannot_escape_the_captured_namespace(runtime, actor, path):
    bot, _, library = await setup(runtime, actor)
    listing = await library.listing(actor, bot.id)
    for action in (
        library.read(actor, bot.id, path, listing.scope_id),
        library.listing(actor, bot.id, path),
        library.delete(actor, bot.id, BotMemoryDelete(scope_id=listing.scope_id, path=path, version="1", request_key="bad")),
    ):
        with pytest.raises(HTTPException) as denied:
            await action
        assert denied.value.status_code == 422


async def test_library_bounds_large_files_and_allows_prefixes_beyond_first_page(runtime, actor):
    bot, prepared, library = await setup(runtime, actor)
    prefix = prepared.scope.memory_namespace + "/main/"
    for index in range(FILE_LIMIT):
        await runtime.stores.memory.write(prefix + f"notes/{index:03}.md", "Note", expected_version=None)
    await runtime.stores.memory.write(prefix + "z/large.md", "x" * (CONTENT_LIMIT + 1), expected_version=None)
    listing = await library.listing(actor, bot.id)
    assert len(listing.paths) == FILE_LIMIT and listing.truncated
    assert (await library.listing(actor, bot.id, "z/")).paths == ["z/large.md"]
    file = await library.read(actor, bot.id, "z/large.md", listing.scope_id)
    assert len(file.content) == CONTENT_LIMIT and file.truncated

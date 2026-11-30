"""Web coordinator restart uses native Stop; independent bot work keeps authority."""

import asyncio
import json

import pytest
from fastapi import HTTPException
from sqlalchemy import select
from test_application_boundaries import sign_in
from test_bot_child_inputs import child_session
from test_bot_execution import active_bot, authorize
from test_bot_resources import access, connection
from test_bots import create, person
from test_delegated_sessions import finish

from moyai.bot_contracts import BotControl, BotMemberEdit, BotPermissions
from moyai.bot_execution_models import BotInputReceipt, BotRuntimeState, BotSession
from moyai.bot_memory import BotMemoryStore
from moyai.bot_models import Bot, BotChange
from moyai.contracts import NewMessage
from moyai.models import Session, Turn


async def restart(runtime, actor, bot_id):
    bot = await runtime.database.bots.read(actor, bot_id)
    return await runtime.database.bots.control(actor, bot_id, BotControl(revision=bot.revision, action="restart"))


async def test_restart_stops_active_and_queued_work_and_preserves_saved_memory_and_accounts(runtime, actor):
    bot = (await create(runtime, actor)).bot
    source = await connection(runtime, actor)
    await runtime.database.bot_resources.add(actor, bot.id, access(source))
    turn, prepared = await active_bot(runtime, actor, bot.id)
    store = BotMemoryStore(runtime.database, runtime.stores.memory, prepared.scope)
    await store.write(store.prefix + "MEMORY.md", "Use the release checklist.", expected_version=None)
    queued = await runtime.database.bot_execution.submit(actor, bot.id, NewMessage(prompt="Later", request_key="queued"))
    changed = await restart(runtime, actor, bot.id)
    assert changed.state == "active" and changed.revision == 3
    async with runtime.database.sessions() as db:
        assert (await db.get(BotRuntimeState, bot.id)).session_id is None
        assert (await db.get(Turn, turn.id)).status == "stopped"
        assert (await db.get(Turn, queued.id)).status == "stopped"
        assert (await db.get(Session, turn.session_id)).active_turn == turn.id
        assert (await db.get(Bot, bot.id)).authority_revision == 2  # connection addition, not restart
        audit = await db.get(BotChange, (bot.id, changed.revision))
        assert audit.actor_id == actor.id and audit.action == "restart"
        assert json.loads(runtime.security.unseal(audit.detail))["action"] == "restart"
    assert [row.id for row in await runtime.database.pending_stops()] == [turn.id]
    with pytest.raises(PermissionError):
        await authorize(runtime, turn)
    with pytest.raises(PermissionError):
        await store.write(store.prefix + "late.md", "Too late", expected_version=None)
    # Native cleanup may finish later, without interfering with the replacement.
    await runtime.database.stopped(turn.id)
    fresh, next_prepared = await active_bot(runtime, actor, bot.id, key="fresh")
    assert fresh.session_id != turn.session_id
    assert next_prepared.conversation is None
    assert next_prepared.scope.memory_namespace == prepared.scope.memory_namespace
    assert next_prepared.scope.grants == prepared.scope.grants
    assert next_prepared.scope.payer_id == actor.id
    new_store = BotMemoryStore(runtime.database, runtime.stores.memory, next_prepared.scope)
    assert (await new_store.read(new_store.prefix + "MEMORY.md", max_chars=200)).content == "Use the release checklist."


async def test_restart_preserves_readable_history_and_rejects_stale_chat_destinations(runtime, actor):
    bot = (await create(runtime, actor)).bot
    turn, prepared = await active_bot(runtime, actor, bot.id)
    await finish(runtime, prepared, "Earlier answer stays readable.")
    await restart(runtime, actor, bot.id)
    current = await runtime.database.bot_execution.open(actor, bot.id)
    async with sign_in(runtime) as client:
        view = (await client.get(f"/api/sessions/{turn.session_id}?include_messages=true")).json()
        assert view["bot"]["can_send"] is False
        assert any(item["content"] == "Earlier answer stays readable." for item in view["messages"])
        response = await client.post(f"/api/bots/{bot.id}/sessions/{turn.session_id}/messages", json={
            "prompt": "From the old tab", "request_key": "stale",
        })
        assert response.status_code == 409 and "restarted" in response.json()["detail"]
        history = (await client.get(f"/api/bots/{bot.id}/history")).json()
        assert [(row["session_id"], row["current"]) for row in history["items"]] == [
            (current.id, True), (turn.session_id, False),
        ]
        response = await client.post(f"/api/bots/{bot.id}/sessions/{current.id}/messages", json={
            "prompt": "From the current tab", "request_key": "current",
        })
        assert response.status_code == 202 and response.json()["session_id"] == current.id
        # Replaying an admitted request returns its original receipt, never new work.
        response = await client.post(f"/api/bots/{bot.id}/sessions/{turn.session_id}/messages", json={
            "prompt": "Task", "request_key": "active",
        })
        assert response.status_code == 202 and response.json()["id"] == turn.id
    async with runtime.database.sessions() as db:
        assert len(list(await db.scalars(select(BotInputReceipt)))) == 2


async def test_restart_does_not_revoke_existing_child_or_slack_sessions(runtime, actor):
    bot = (await create(runtime, actor)).bot
    parent, _, child_id, child, _ = await child_session(runtime, actor, bot.id)
    # A source-specific conversation is not part of the web coordinator lifecycle.
    async with runtime.database.sessions.begin() as db:
        slack = Session(owner_id=actor.id, title="Source thread", surface="bot", model="test", visibility="private")
        db.add(slack)
        await db.flush()
        db.add(BotSession(session_id=slack.id, bot_id=bot.id, role="slack", audience="slack:channel", generation=1))
    await restart(runtime, actor, bot.id)
    async with runtime.database.sessions() as db:
        assert await runtime.database.bot_execution.authorize(db, await db.get(Turn, child.scope.turn_id))
    follow = await runtime.database.bot_execution.submit(actor, bot.id, NewMessage(
        prompt="Continue the child task", request_key="child-follow",
    ), session_id=child_id)
    assert follow.session_id == child_id
    async with runtime.database.sessions() as db:
        assert (await db.get(Turn, parent.id)).status == "stopped"
        assert (await db.get(Session, slack.id)).status == "idle"
        assert (await db.get(BotRuntimeState, bot.id)).generation == 1
        assert (await runtime.database.bot_execution.conversation(db, actor, child_id)).can_send


@pytest.mark.parametrize("permission", ["use", "configure", "share"])
async def test_restart_and_history_keep_independent_permissions(runtime, actor, permission):
    bot = (await create(runtime, actor)).bot
    await runtime.database.bot_execution.open(actor, bot.id)
    member = await person(runtime)
    await runtime.database.bots.set_member(actor, bot.id, BotMemberEdit(
        revision=1, username=member.username, permissions=BotPermissions.model_validate({f"can_{permission}": True}),
        acknowledge_history=True,
    ))
    if permission == "configure":
        assert (await restart(runtime, member, bot.id)).revision == 3
    else:
        with pytest.raises(HTTPException) as denied:
            await restart(runtime, member, bot.id)
        assert denied.value.status_code == 403
    if permission == "use":
        assert (await runtime.database.bot_execution.history(member, bot.id, before=None, limit=50)).items
    else:
        with pytest.raises(HTTPException) as denied:
            await runtime.database.bot_execution.history(member, bot.id, before=None, limit=50)
        assert denied.value.status_code == 403


async def test_concurrent_restart_and_stale_retries_cannot_replace_the_next_chat(runtime, actor):
    bot = (await create(runtime, actor)).bot
    old = await runtime.database.bot_execution.open(actor, bot.id)
    body = BotControl(revision=1, action="restart")
    results = await asyncio.gather(*(
        runtime.database.bots.control(actor, bot.id, body) for _ in range(2)
    ), return_exceptions=True)
    assert sum(isinstance(value, HTTPException) and value.status_code == 409 for value in results) == 1
    current = await runtime.database.bot_execution.open(actor, bot.id)
    assert current.id != old.id
    with pytest.raises(HTTPException) as stale:
        await runtime.database.bots.control(actor, bot.id, body)
    assert stale.value.status_code == 409
    assert (await runtime.database.bot_execution.open(actor, bot.id)).id == current.id


async def test_history_cursor_is_bot_bound_and_stable_when_a_new_chat_is_created(runtime, actor):
    bot = (await create(runtime, actor)).bot
    old = await runtime.database.bot_execution.open(actor, bot.id)
    await restart(runtime, actor, bot.id)
    middle = await runtime.database.bot_execution.open(actor, bot.id)
    page = await runtime.database.bot_execution.history(actor, bot.id, before=None, limit=1)
    assert page.next_cursor == middle.id
    await restart(runtime, actor, bot.id)
    await runtime.database.bot_execution.open(actor, bot.id)
    older = await runtime.database.bot_execution.history(actor, bot.id, before=page.next_cursor, limit=1)
    assert [row.session_id for row in older.items] == [old.id] and older.next_cursor is None
    foreign = (await create(runtime, actor, "another")).bot
    foreign_chat = await runtime.database.bot_execution.open(actor, foreign.id)
    with pytest.raises(HTTPException) as denied:
        await runtime.database.bot_execution.history(actor, bot.id, before=foreign_chat.id, limit=50)
    assert denied.value.status_code == 404


@pytest.mark.parametrize("action", [None, "pause", "archive"])
async def test_restart_requires_an_existing_active_web_chat_and_rolls_back_errors(runtime, actor, action):
    bot = (await create(runtime, actor)).bot
    if action:
        await runtime.database.bot_execution.open(actor, bot.id)
        bot = await runtime.database.bots.control(actor, bot.id, BotControl(revision=1, action=action))
    with pytest.raises(HTTPException) as denied:
        await restart(runtime, actor, bot.id)
    assert denied.value.status_code == 409
    assert (await runtime.database.bots.read(actor, bot.id)).revision == bot.revision

"""The bot inventory is scoped metadata over existing native work, not a queue."""

import pytest
from fastapi import HTTPException
from sqlalchemy import event
from test_application_boundaries import sign_in
from test_bot_child_inputs import child_session
from test_bot_execution import share
from test_bot_restart import restart
from test_bots import create, person

from moyai.bot_contracts import BotMemberEdit, BotMemberRemove, BotPermissions
from moyai.bot_execution_models import BotSession
from moyai.bot_work import list_work
from moyai.contracts import NewMessage
from moyai.models import Session, Turn


async def inventory(runtime, actor, bot_id, *, view="all", before=None, limit=50):
    return await list_work(runtime.database, actor, bot_id, view=view, before=before, limit=limit)


async def test_inventory_shows_current_chat_and_children_and_queue_before_dispatch(runtime, actor):
    bot = (await create(runtime, actor)).bot
    parent, _, child_id, _, _ = await child_session(runtime, actor, bot.id)
    rows = (await inventory(runtime, actor, bot.id)).items
    assert {row.session_id: (row.role, row.status) for row in rows} == {
        parent.session_id: ("coordinator", "running"), child_id: ("child", "idle"),
    }
    assert [row.session_id for row in (await inventory(runtime, actor, bot.id, view="active")).items] == [parent.session_id]
    queued = await runtime.database.bot_execution.submit(actor, bot.id, NewMessage(
        prompt="Follow up.", request_key="follow",
    ), session_id=child_id)
    assert {row.session_id: row.status for row in (await inventory(runtime, actor, bot.id, view="active")).items} == {
        parent.session_id: "running", child_id: "queued",
    }
    await runtime.database.bot_execution.submit(actor, bot.id, NewMessage(
        prompt="Another follow-up.", request_key="later",
    ), session_id=child_id)
    async with runtime.database.sessions.begin() as db:
        child = await db.get(Session, child_id)
        child.status, child.active_turn = "waiting", queued.id
        (await db.get(Turn, queued.id)).status = "waiting"
    assert [row.session_id for row in (await inventory(runtime, actor, bot.id, view="waiting")).items] == [child_id]
    assert [row.session_id for row in (await inventory(runtime, actor, bot.id, view="active")).items] == [parent.session_id]
    await restart(runtime, actor, bot.id)
    replacement = await runtime.database.bot_execution.open(actor, bot.id)
    assert {row.session_id for row in (await inventory(runtime, actor, bot.id)).items} == {child_id, replacement.id}


@pytest.mark.parametrize("hidden", ["slack", "foreign", "deleted"])
async def test_inventory_never_exposes_hidden_session_metadata_or_cursors(runtime, actor, hidden):
    bot = (await create(runtime, actor)).bot
    _, _, child_id, _, _ = await child_session(runtime, actor, bot.id)
    other = (await create(runtime, actor, "other")).bot
    async with runtime.database.sessions.begin() as db:
        if hidden == "deleted":
            (await db.get(Session, child_id)).deleted = True
        else:
            link = await db.get(BotSession, child_id)
            if hidden == "slack":
                link.audience = "slack:private-dm"
            else:
                link.bot_id = other.id
        (await db.get(Session, child_id)).title = "PRIVATE SOURCE TITLE"
    page = await inventory(runtime, actor, bot.id)
    assert child_id not in {row.session_id for row in page.items}
    assert "PRIVATE SOURCE TITLE" not in page.model_dump_json()
    with pytest.raises(HTTPException) as denied:
        await inventory(runtime, actor, bot.id, before=child_id)
    assert denied.value.status_code == 404


@pytest.mark.parametrize("permission", ["use", "configure", "share"])
async def test_inventory_permissions_are_independent_and_revocable(runtime, actor, permission):
    bot = (await create(runtime, actor)).bot
    await runtime.database.bot_execution.open(actor, bot.id)
    member = await person(runtime)
    await runtime.database.bots.set_member(actor, bot.id, BotMemberEdit(
        revision=1, username=member.username, permissions=BotPermissions.model_validate({f"can_{permission}": True}),
        acknowledge_history=True,
    ))
    if permission == "use":
        assert len((await inventory(runtime, member, bot.id)).items) == 1
    else:
        with pytest.raises(HTTPException) as denied:
            await inventory(runtime, member, bot.id)
        assert denied.value.status_code == 403
    await runtime.database.bots.remove_member(actor, bot.id, BotMemberRemove(revision=2, user_id=member.id))
    with pytest.raises(HTTPException) as denied:
        await inventory(runtime, member, bot.id)
    assert denied.value.status_code == 404


async def test_work_pagination_is_stable_when_sessions_update_and_new_work_arrives(runtime, actor):
    bot = (await create(runtime, actor)).bot
    parent, _, child_id, _, _ = await child_session(runtime, actor, bot.id)
    first = await inventory(runtime, actor, bot.id, limit=1)
    assert first.next_cursor == child_id
    # Updating work does not reorder creation cursors.
    async with runtime.database.sessions.begin() as db:
        (await db.get(Session, parent.session_id)).updated_at = "2099-01-01T00:00:00Z"
    await restart(runtime, actor, bot.id)
    replacement = await runtime.database.bot_execution.open(actor, bot.id)
    assert (await inventory(runtime, actor, bot.id, before=child_id, limit=1)).items == []
    first = await inventory(runtime, actor, bot.id, limit=1)
    assert first.items[0].session_id == replacement.id
    second = await inventory(runtime, actor, bot.id, before=first.next_cursor, limit=1)
    assert second.items[0].session_id == child_id and second.next_cursor is None


async def test_work_http_contract_is_bounded_and_does_not_load_checkpoints(runtime, actor):
    bot = (await create(runtime, actor)).bot
    _, _, child_id, _, _ = await child_session(runtime, actor, bot.id)
    statements = []
    def capture(_conn, _cursor, statement, _parameters, _context, _executemany):
        statements.append(statement)
    event.listen(runtime.database.engine.sync_engine, "before_cursor_execute", capture)
    try:
        async with sign_in(runtime) as client:
            statements.clear()
            response = await client.get(f"/api/bots/{bot.id}/work?limit=1")
            assert response.status_code == 200
            assert response.json() == (await inventory(runtime, actor, bot.id, limit=1)).model_dump(mode="json")
            assert response.json()["next_cursor"] == child_id
            assert not any("moyai_sessions.conversation" in query or "moyai_sessions.snapshot" in query for query in statements)
            for query in ("limit=0", "limit=101", "view=unknown", "before="):
                assert (await client.get(f"/api/bots/{bot.id}/work?{query}")).status_code == 422
    finally:
        event.remove(runtime.database.engine.sync_engine, "before_cursor_execute", capture)


async def test_work_read_does_not_grant_answer_permission_to_other_shared_members(runtime, actor):
    bot = (await create(runtime, actor)).bot
    member = await person(runtime)
    await share(runtime, actor, bot, member)
    _, _, child_id, initial, _ = await child_session(runtime, actor, bot.id)
    assert child_id in {row.session_id for row in (await inventory(runtime, member, bot.id)).items}
    from moyai.product_requester import can_answer
    async with runtime.database.sessions() as db:
        turn = await db.get(Turn, initial.scope.turn_id)
    assert await can_answer(runtime, actor, turn)
    assert not await can_answer(runtime, member, turn)

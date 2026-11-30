"""Cross-bot work remains a bounded projection of current use authority."""

import pytest
from fastapi import HTTPException
from sqlalchemy import event
from test_application_boundaries import sign_in
from test_bot_child_inputs import child_session
from test_bots import create, person

from moyai.bot_contracts import BotMemberEdit, BotMemberRemove, BotPermissions
from moyai.bot_execution_models import BotSession
from moyai.bot_models import Bot
from moyai.bot_work import list_overview
from moyai.models import Session


async def overview(runtime, actor, **changes):
    return await list_overview(runtime.database, actor, **{
        "scope": "all", "view": "all", "search": "", "before": None, "limit": 50, **changes,
    })


async def test_overview_combines_bots_without_loading_histories(runtime, actor):
    first, second = (await create(runtime, actor)).bot, (await create(runtime, actor, "second")).bot
    _, _, waiting, _, _ = await child_session(runtime, actor, first.id)
    await runtime.database.bot_execution.open(actor, second.id)
    async with runtime.database.sessions.begin() as db:
        (await db.get(Session, waiting)).status = "waiting"
        (await db.get(Session, waiting)).title = "Check 100% of all releases"
        (await db.get(Bot, second.id)).name = "Other helper"
    statements = []

    def capture(_conn, _cursor, statement, _parameters, _context, _executemany):
        statements.append(statement)

    event.listen(runtime.database.engine.sync_engine, "before_cursor_execute", capture)
    try:
        result = await overview(runtime, actor)
    finally:
        event.remove(runtime.database.engine.sync_engine, "before_cursor_execute", capture)
    assert {item.bot_id for item in result.items} == {first.id, second.id}
    assert len(result.items) == 3
    assert not any("moyai_sessions.conversation" in sql or "moyai_sessions.snapshot" in sql for sql in statements)
    assert len([sql for sql in statements if "JOIN moyai_bot_sessions" in sql]) == 1
    assert [item.session_id for item in (await overview(runtime, actor, view="waiting")).items] == [waiting]
    assert [item.session_id for item in (await overview(runtime, actor, search="100%")).items] == [waiting]
    assert (await overview(runtime, actor, search="all")).items[0].session_id == waiting
    assert (await overview(runtime, actor, search="100_")).items == []
    assert len((await overview(runtime, actor, search="other HELPER")).items) == 1


@pytest.mark.parametrize("permission", ["use", "configure", "share"])
async def test_overview_requires_use_and_clears_revoked_membership(runtime, actor, permission):
    bot = (await create(runtime, actor)).bot
    session = await runtime.database.bot_execution.open(actor, bot.id)
    member = await person(runtime)
    await runtime.database.bots.set_member(actor, bot.id, BotMemberEdit(
        revision=1, username=member.username, acknowledge_history=True,
        permissions=BotPermissions.model_validate({f"can_{permission}": True}),
    ))
    rows = (await overview(runtime, member, scope="shared")).items
    assert len(rows) == (1 if permission == "use" else 0)
    assert (await overview(runtime, member, scope="mine")).items == []
    assert len((await overview(runtime, actor, scope="mine")).items) == 1
    assert (await overview(runtime, actor, scope="shared")).items == []
    await runtime.database.bots.remove_member(actor, bot.id, BotMemberRemove(revision=2, user_id=member.id))
    assert (await overview(runtime, member)).items == []
    with pytest.raises(HTTPException) as denied:
        await overview(runtime, member, before=session.id)
    assert denied.value.status_code == 404


@pytest.mark.parametrize("hidden", ["slack", "session_deleted", "archived", "deleting", "deleted", "foreign"])
async def test_overview_excludes_hidden_sources_and_cursors(runtime, actor, hidden):
    owner = await person(runtime) if hidden == "foreign" else actor
    bot = (await create(runtime, owner)).bot
    session = await runtime.database.bot_execution.open(owner, bot.id)
    async with runtime.database.sessions.begin() as db:
        (await db.get(Session, session.id)).title = "PRIVATE SOURCE"
        if hidden == "slack":
            (await db.get(BotSession, session.id)).audience = "slack:private-dm"
        elif hidden == "session_deleted":
            (await db.get(Session, session.id)).deleted = True
        elif hidden in {"archived", "deleting", "deleted"}:
            (await db.get(Bot, bot.id)).state = hidden
    assert (await overview(runtime, actor)).items == []
    with pytest.raises(HTTPException) as denied:
        await overview(runtime, actor, before=session.id)
    assert denied.value.status_code == 404


async def test_overview_cursor_keeps_creation_order_across_bot_activity(runtime, actor):
    sessions = []
    for name in ("first", "second", "third"):
        bot = (await create(runtime, actor, name)).bot
        sessions.append(await runtime.database.bot_execution.open(actor, bot.id))
    first = await overview(runtime, actor, limit=1)
    assert first.items[0].session_id == sessions[-1].id
    async with runtime.database.sessions.begin() as db:
        (await db.get(Session, sessions[0].id)).updated_at = "2099-01-01T00:00:00Z"
    newest = (await create(runtime, actor, "newest")).bot
    await runtime.database.bot_execution.open(actor, newest.id)
    rest = await overview(runtime, actor, before=first.next_cursor, limit=1)
    assert rest.items[0].session_id == sessions[1].id
    last = await overview(runtime, actor, before=rest.next_cursor, limit=1)
    assert last.items[0].session_id == sessions[0].id and last.next_cursor is None


async def test_overview_http_contract_has_bounded_parameters(runtime, actor):
    bot = (await create(runtime, actor)).bot
    await runtime.database.bot_execution.open(actor, bot.id)
    async with sign_in(runtime) as client:
        response = await client.get("/api/bot-work?limit=1")
        assert response.status_code == 200
        assert response.json() == (await overview(runtime, actor, limit=1)).model_dump(mode="json")
        for query in ("limit=0", "limit=101", "scope=unknown", "view=unknown", "before=", "search=" + "a" * 201):
            assert (await client.get("/api/bot-work?" + query)).status_code == 422

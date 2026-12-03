"""Native HTTP/SQL projections for staged decisions; supplementary E2E evidence."""

from contextlib import asynccontextmanager

import httpx
import pytest
from fastapi import HTTPException
from sqlalchemy import delete, event
from test_bot_clarifications import question
from test_bot_inbox import listing
from test_bots import create, person

from moyai.api import COOKIE, create_app
from moyai.bot_contracts import BotControl
from moyai.bot_inbox import BotInboxService
from moyai.bot_inbox_contracts import BotInboxEdit
from moyai.bot_models import BotMembership
from moyai.bot_question_reads import BotQuestionReads, QuestionView
from moyai.bot_work import list_overview, list_work
from moyai.contracts import NewMessage
from moyai.models import Session, Turn


@asynccontextmanager
async def sign_in(runtime, actor):
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=create_app(runtime, run_dispatcher=False)),
        base_url="http://local",
    ) as client:
        cookie, csrf = runtime.security.issue_session(actor.id, actor.auth_version)
        client.cookies.set(COOKIE, cookie)
        client.headers["x-moyai-csrf"] = csrf
        yield client


async def page(runtime, actor, turn, *, view: QuestionView = "open", before=None, limit=30):
    return await BotQuestionReads(runtime.database).listing(
        actor, turn.session_id, view=view, before=before, limit=limit,
    )


async def active_other(runtime, member, bot):
    other = await runtime.database.bot_execution.submit(
        member, bot.id, NewMessage(prompt="Another request.", request_key="other"),
    )
    await runtime.database.claim_next()
    await runtime.admission.prepare(other.id)
    return other


async def test_shared_question_is_visible_in_needs_you_and_work_while_another_turn_runs(runtime, actor):
    member = await person(runtime)
    bot, original, _, _ = await question(runtime, actor, member=member)
    other = await active_other(runtime, member, bot)
    result = await page(runtime, actor, original)
    item, = result.items
    assert result.has_questions and item.state == "pending" and item.can_cancel
    assert item.pending is not None and item.pending.questions[0].id == "color"
    inbox, = (await listing(runtime, actor, bot.id)).items
    assert inbox.id == f"question:{original.id}" and inbox.question_state == "pending"
    assert (await listing(runtime, member, bot.id)).items == []
    for work in (
        await list_work(runtime.database, actor, bot.id, view="waiting", before=None, limit=50),
        await list_overview(runtime.database, member, scope="all", view="waiting", search="", before=None, limit=50),
    ):
        row, = work.items
        assert row.status == "running" and row.pending_questions == 1
    async with runtime.database.sessions() as db:
        assert (await db.get(Session, original.session_id)).active_turn == other.id


async def test_another_member_never_loads_the_question_checkpoint(runtime, actor):
    member = await person(runtime)
    bot, original, _, _ = await question(runtime, actor, member=member)
    statements = []

    def capture(_conn, _cursor, statement, _parameters, _context, _executemany):
        statements.append(statement)

    event.listen(runtime.database.engine.sync_engine, "before_cursor_execute", capture)
    try:
        result = await page(runtime, member, original)
        assert result.items == []
        assert (await listing(runtime, member)).items == []
        with pytest.raises(HTTPException) as denied:
            await BotInboxService(runtime).edit(
                member, bot.id,
                f"question:{original.id}", BotInboxEdit(revision=0, state="dismissed"),
            )
        assert denied.value.status_code == 404
        with pytest.raises(HTTPException) as denied:
            await BotQuestionReads(runtime.database).cancel(member, original.session_id, original.id)
        assert denied.value.status_code == 403
        assert not any("moyai_turns.conversation" in sql for sql in statements)
    finally:
        event.remove(runtime.database.engine.sync_engine, "before_cursor_execute", capture)


async def test_http_answer_form_and_exact_cancellation_do_not_target_the_active_sender(runtime, actor):
    member = await person(runtime)
    bot, original, _, _ = await question(runtime, actor, member=member)
    other = await active_other(runtime, member, bot)
    path = f"/api/sessions/{original.session_id}/questions"
    async with sign_in(runtime, member) as client:
        result = await client.get(path)
        assert result.status_code == 200 and result.json()["items"] == []
        assert (await client.delete(f"{path}/{original.id}")).status_code == 403
    async with sign_in(runtime, actor) as client:
        for query in ("limit=0", "limit=51", "view=unknown", "before=invalid"):
            assert (await client.get(f"{path}?{query}")).status_code == 422
        result = await client.get(path)
        assert result.status_code == 200 and result.headers["cache-control"] == "no-store"
        assert result.json()["items"][0]["pending"]["questions"][0]["id"] == "color"
        assert (await client.delete(f"{path}/{original.id}")).json() == {
            "turn_id": original.id, "cancelled": True,
        }
        assert (await client.delete(f"{path}/{original.id}")).status_code == 409
        assert (await client.get(path)).json()["items"] == []
        closed = (await client.get(path + "?view=closed")).json()["items"][0]
        assert closed["state"] == "cancelled" and closed["pending"] is None and not closed["can_cancel"]
        denied = await client.post(f"/api/sessions/{original.session_id}/answers", json={
            "turn_id": original.id, "request_key": "late-answer",
            "answers": {"color": {"answers": [{"header": "Color", "selected": ["Blue"]}]}},
        })
        assert denied.status_code == 409
    async with runtime.database.sessions() as db:
        assert (await db.get(Session, original.session_id)).active_turn == other.id
        assert (await db.get(Turn, other.id)).status == "running"


async def test_existing_answer_endpoint_consumes_the_projected_question_and_shows_closed_receipt(runtime, actor):
    _, original, _, _ = await question(runtime, actor)
    async with sign_in(runtime, actor) as client:
        body = {
            "turn_id": original.id, "request_key": "answer",
            "answers": {"color": {"answers": [{"header": "Color", "selected": ["Green"]}]}},
        }
        first = await client.post(f"/api/sessions/{original.session_id}/answers", json=body)
        assert first.status_code == 202, first.text
        second = await client.post(f"/api/sessions/{original.session_id}/answers", json=body)
        assert second.status_code == 202 and second.json()["id"] == first.json()["id"]
        assert not (await page(runtime, actor, original)).items
        item, = (await page(runtime, actor, original, view="closed")).items
        assert item.state == "answered" and item.pending is None and not item.can_cancel
        inbox, = (await listing(runtime, actor, view="closed")).items
        assert inbox.question_state == "answered"


async def test_restart_retains_question_and_closed_reason_in_old_chat_and_inbox(runtime, actor):
    bot, original, _, _ = await question(runtime, actor)
    await runtime.database.bots.control(actor, bot.id, BotControl(revision=bot.revision, action="restart"))
    item, = (await page(runtime, actor, original, view="closed")).items
    assert item.state == "cancelled" and item.reason and "restarted" in item.reason
    inbox, = (await listing(runtime, actor, bot.id, view="closed")).items
    assert inbox.session_id == original.session_id and inbox.question_reason and "restarted" in inbox.question_reason
    assert (await listing(runtime, actor, bot.id)).items == []


async def test_changed_bot_authority_shows_stale_evidence_without_answer_controls(runtime, actor):
    bot, original, _, _ = await question(runtime, actor)
    await runtime.database.bots.control(actor, bot.id, BotControl(revision=bot.revision, action="pause"))
    item, = (await page(runtime, actor, original)).items
    assert item.state == "stale" and item.pending is None and not item.can_cancel
    assert item.reason and "original access" in item.reason
    assert (await listing(runtime, actor, bot.id)).items[0].question_state == "stale"


async def test_revocation_during_projection_fences_question_release(runtime, actor, monkeypatch):
    member = await person(runtime)
    bot, original, _, _ = await question(runtime, actor, member=member, requester=member)
    project = BotQuestionReads.project

    async def revoke(self, db, user, row, turn, **kwargs):
        value = await project(self, db, user, row, turn, **kwargs)
        await db.execute(delete(BotMembership).where(
            BotMembership.bot_id == bot.id, BotMembership.user_id == member.id,
        ))
        return value

    monkeypatch.setattr(BotQuestionReads, "project", revoke)
    with pytest.raises(HTTPException) as error:
        await page(runtime, member, original)
    assert error.value.status_code in {403, 404}


async def test_question_pages_are_bounded_and_cursors_cannot_cross_viewers_or_sessions(runtime, actor):
    member = await person(runtime)
    bot, first, _, _ = await question(runtime, actor, member=member)
    _, second, _, _ = await question(runtime, actor, bot=bot, request_key="second")
    newest = await page(runtime, actor, first, limit=1)
    assert [item.turn_id for item in newest.items] == [second.id] and newest.next_before
    older = await page(runtime, actor, first, before=newest.next_before, limit=1)
    assert [item.turn_id for item in older.items] == [first.id] and older.next_before is None
    other_bot, other, _, _ = await question(runtime, actor, bot=(await create(runtime, actor, "two")).bot)
    assert other_bot.id != bot.id
    for viewer, turn in ((member, first), (actor, other)):
        with pytest.raises(HTTPException) as denied:
            await page(runtime, viewer, turn, before=newest.next_before)
        assert denied.value.status_code == 422
    with pytest.raises(HTTPException) as denied:
        await page(runtime, actor, first, before=newest.next_before[:-3] + "bad")
    assert denied.value.status_code == 422


async def test_dismissal_is_presentation_only_and_does_not_cancel_a_saved_question(runtime, actor):
    bot, original, _, _ = await question(runtime, actor)
    await BotInboxService(runtime).edit(actor, bot.id, f"question:{original.id}", BotInboxEdit(
        revision=0, state="dismissed",
    ))
    assert (await listing(runtime, actor, bot.id)).items == []
    item, = (await listing(runtime, actor, bot.id, view="dismissed")).items
    assert item.question_state == "pending"
    question_item, = (await page(runtime, actor, original)).items
    assert question_item.state == "pending" and question_item.can_cancel and question_item.pending is not None
    await BotQuestionReads(runtime.database).cancel(actor, original.session_id, original.id)
    closed, = (await listing(runtime, actor, bot.id, view="closed")).items
    assert closed.question_state == "cancelled" and closed.state == "dismissed"


async def test_revocation_during_inbox_projection_rechecks_membership_before_release(runtime, actor, monkeypatch):
    member = await person(runtime)
    bot, _, _, _ = await question(runtime, actor, member=member, requester=member)
    project = BotQuestionReads.project

    async def revoke(self, db, user, row, turn, **kwargs):
        item = await project(self, db, user, row, turn, **kwargs)
        await db.execute(delete(BotMembership).where(
            BotMembership.bot_id == bot.id, BotMembership.user_id == member.id,
        ))
        return item

    monkeypatch.setattr(BotQuestionReads, "project", revoke)
    assert (await listing(runtime, member)).items == []

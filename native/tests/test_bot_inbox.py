"""Inbox presentation never answers requests or grants execution authority."""

import asyncio
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from pydantic import ValidationError
from pydantic_ai import Conversation, ConversationTypeAdapter, DeferredToolRequests, RunContext, RunUsage
from pydantic_ai.exceptions import ToolFailed
from pydantic_ai.messages import ModelResponse, ToolCallPart
from pydantic_ai.models.test import TestModel
from sqlalchemy import delete, event, select
from test_application_boundaries import sign_in
from test_bot_child_inputs import child_session
from test_bot_deletion import deletion
from test_bot_execution import active_bot, share
from test_bot_restart import restart
from test_bots import create, person
from test_dispatch_capacity import postgres_database

from moyai.bot_contracts import BotControl, BotMemberEdit, BotMemberRemove, BotPermissions
from moyai.bot_deletion import BotDeletionService
from moyai.bot_execution_models import BotSession
from moyai.bot_inbox import BotInboxService, create_notice
from moyai.bot_inbox_contracts import BotInboxEdit, BotNoticeInput
from moyai.bot_inbox_tools import BotInboxTools
from moyai.bot_models import Bot, BotInboxNotice, BotInboxPreference
from moyai.contracts import NewMessage, NewSession
from moyai.links import LinkInput, save_link
from moyai.models import Session, SessionLink, Turn
from moyai.questions import text_results

__all__ = ["postgres_database"]


async def listing(runtime, actor, bot_id=None, *, view="open", before=None, limit=50):
    return await BotInboxService(runtime).listing(actor, bot_id=bot_id, view=view, before=before, limit=limit)


async def notice(runtime, prepared, kind="report", call_id="report", url=None):
    return await create_notice(
        runtime.database, prepared.scope, prepared.scope.root_run_id, call_id,
        BotNoticeInput(kind=kind, title="Release result", summary="Checked the release.", url=url),
    )


async def waiting(runtime, prepared, *, permission=False, optional=False):
    call = ToolCallPart("ask_user_question", {"questions": [{
        "header": "Color", "question": "Blue or green?", "options": [{"label": "Blue"}, {"label": "Green"}],
    }]}, tool_call_id="color")
    approval = ToolCallPart("write_file", {"path": "release.txt"}, tool_call_id="write")
    pending = DeferredToolRequests(calls=[call], approvals=[approval] if permission else [],
                                   metadata={"color": {"moyai_question_required": False}} if optional else {})
    conversation = Conversation(
        conversation_id=prepared.scope.conversation_id,
        messages=[ModelResponse(parts=[call, *([approval] if permission else [])])],
        deferred_tool_requests=pending,
    )
    assert await runtime.database.save_result(
        prepared.scope, conversation=ConversationTypeAdapter.dump_json(conversation).decode(),
        output="", workspace=None, usage={}, deferred=True,
    )
    return pending


async def test_report_tool_is_encrypted_attributed_idempotent_and_visible_to_bot_users(runtime, actor):
    bot = (await create(runtime, actor)).bot
    member = await person(runtime)
    await share(runtime, actor, bot, member)
    turn, prepared = await active_bot(runtime, actor, bot.id)
    controls = BotInboxTools(runtime.database)
    ctx = RunContext(deps=prepared.scope, model=TestModel(), usage=RunUsage(),
                     run_id=prepared.scope.root_run_id, tool_call_id="report")
    body = BotNoticeInput(kind="report", title="Release result", summary="Checked the release.")
    assert await controls.available(ctx.deps, ctx.run_id)
    tool = controls.tools.tools["bot_notify"].function
    first = await tool(ctx, body)
    assert await tool(ctx, body) == first
    with pytest.raises(ToolFailed, match="cannot change"):
        await tool(ctx, body.model_copy(update={"summary": "Different result."}))
    for viewer in (actor, member):
        item, = (await listing(runtime, viewer, bot.id)).items
        assert item.id == first.id and item.kind == "report" and item.summary == body.summary
        assert item.session_id == turn.session_id and item.turn_id == turn.id
    async with runtime.database.sessions() as db:
        row, = list(await db.scalars(select(BotInboxNotice)))
        assert row.actor_id == actor.id and row.bot_id == bot.id
        assert "Checked the release." not in row.content


@pytest.mark.parametrize("change", ["ordinary", "slack", "nested", "missing_run", "revoked", "stopped"])
async def test_notice_discovery_and_execution_have_the_same_authority_guards(runtime, actor, change):
    bot = (await create(runtime, actor)).bot
    _, prepared = await active_bot(runtime, actor, bot.id)
    scope, run_id = prepared.scope, prepared.scope.root_run_id
    if change == "ordinary":
        scope = replace(scope, bot=None)
    elif change == "slack":
        scope = replace(scope, bot=replace(scope.bot, audience="slack:C1"))
    elif change == "nested":
        run_id = "nested-run"
    elif change == "missing_run":
        run_id = None
    else:
        async with runtime.database.sessions.begin() as db:
            if change == "revoked":
                (await db.get(Bot, bot.id)).authority_revision += 1
            else:
                (await db.get(Turn, scope.turn_id)).status = "stopped"
    controls = BotInboxTools(runtime.database)
    assert not await controls.available(scope, run_id)
    with pytest.raises((HTTPException, PermissionError)):
        await create_notice(runtime.database, scope, run_id, "denied", BotNoticeInput(
            kind="fyi", title="Must not save", summary="Inaccessible",
        ))
    async with runtime.database.sessions() as db:
        assert not list(await db.scalars(select(BotInboxNotice)))


async def test_current_child_can_publish_a_notice(runtime, actor):
    bot = (await create(runtime, actor)).bot
    parent, _, child_id, _, _ = await child_session(runtime, actor, bot.id)
    from moyai.contracts import NewMessage
    turn = await runtime.database.bot_execution.submit(actor, bot.id, NewMessage(
        prompt="Report the result.", request_key="child-report",
    ), session_id=child_id)
    assert (await runtime.database.claim_next()).id == turn.id
    child = await runtime.admission.prepare(turn.id)
    result = await notice(runtime, child, kind="fyi")
    assert result.session_id == child_id != parent.session_id
    assert (await listing(runtime, actor, bot.id)).items[0].kind == "fyi"


@pytest.mark.parametrize("kind", ["review_pr", "merge_pr"])
async def test_pr_notice_requires_canonical_attachment_and_disappears_with_source(runtime, actor, kind):
    bot = (await create(runtime, actor)).bot
    turn, prepared = await active_bot(runtime, actor, bot.id)
    url = "https://github.com/example/release/pull/12"
    with pytest.raises(ValueError, match="Attach"):
        await notice(runtime, prepared, kind=kind, url=url)
    link = await save_link(runtime.database, actor, turn.session_id, LinkInput(kind="pull_request", url=url))
    assert (await listing(runtime, actor)).items[0].id == "link:" + link.id
    saved = await notice(runtime, prepared, kind=kind, url=url)
    item, = (await listing(runtime, actor)).items
    assert item.id == saved.id and item.kind == kind and item.url == url
    async with runtime.database.sessions.begin() as db:
        await db.execute(delete(SessionLink).where(SessionLink.id == link.id))
    assert (await listing(runtime, actor, view="all")).items == []
    with pytest.raises(HTTPException) as denied:
        await BotInboxService(runtime).edit(actor, bot.id, saved.id, BotInboxEdit(revision=0, state="dismissed"))
    assert denied.value.status_code == 404


@pytest.mark.parametrize("permission", [False, True])
async def test_waiting_requests_only_appear_for_the_original_requester(runtime, actor, permission):
    bot = (await create(runtime, actor)).bot
    member = await person(runtime)
    await share(runtime, actor, bot, member)
    turn, prepared = await active_bot(runtime, member, bot.id)
    await waiting(runtime, prepared, permission=permission)
    assert (await listing(runtime, actor)).items == []
    item, = (await listing(runtime, member)).items
    assert item.id == "request:" + turn.id
    assert item.kind == ("permission" if permission else "decision")
    assert item.summary == ("Review the exact requested actions in the conversation." if permission else "Blue or green?")
    with pytest.raises(HTTPException) as denied:
        await BotInboxService(runtime).edit(actor, bot.id, item.id, BotInboxEdit(revision=0, state="dismissed"))
    assert denied.value.status_code == 404


@pytest.mark.parametrize("permission,action", [(True, None), (False, "restart"), (False, "pause")])
async def test_targeted_text_answers_only_the_requesters_ordinary_bot_question(runtime, actor, permission, action):
    bot = (await create(runtime, actor)).bot
    member = await person(runtime)
    await share(runtime, actor, bot, member)
    turn, prepared = await active_bot(runtime, actor, bot.id)
    await waiting(runtime, prepared, permission=permission)
    submit = runtime.database.bot_execution.submit
    body = NewMessage(prompt="Green", request_key="text-answer", reply_to=turn.id)
    separate = await submit(actor, bot.id, NewMessage(prompt="A different task", request_key="new-task"))
    assert separate.status == "queued" and not separate.deferred_results
    if permission:
        with pytest.raises(HTTPException) as mixed:
            await submit(actor, bot.id, body)
        assert mixed.value.status_code == 409
        assert (await listing(runtime, actor, bot.id)).items[0].turn_id == turn.id
    else:
        resumed = await submit(actor, bot.id, body)
        assert resumed.deferred_results and resumed.actor_id == actor.id
        bot = await runtime.database.bots.read(actor, bot.id)
        await runtime.database.bots.control(actor, bot.id, BotControl(revision=bot.revision, action=action))
        for target in (None, turn.session_id):
            assert (await submit(actor, bot.id, body, session_id=target)).id == resumed.id
    foreign = await runtime.database.create_session(actor, NewSession())
    for sender, target, change, status in (
        (member, turn.session_id, {}, {403}),
        (actor, foreign.id, {}, {404, 409}),
        (actor, turn.session_id, {"prompt": "Blue"}, {409}),
        (actor, turn.session_id, {"request_key": "fresh-answer"}, {409}),
    ):
        with pytest.raises(HTTPException) as denied:
            await submit(sender, bot.id, body.model_copy(update=change), session_id=target)
        assert denied.value.status_code in status


async def test_snooze_dismiss_and_reopen_never_settle_a_question_and_answer_removes_it(runtime, actor):
    bot = (await create(runtime, actor)).bot
    turn, prepared = await active_bot(runtime, actor, bot.id)
    pending = await waiting(runtime, prepared)
    service = BotInboxService(runtime)
    identity = "request:" + turn.id
    for revision, state in enumerate(("snoozed", "dismissed", "open")):
        changed = await service.edit(actor, bot.id, identity, BotInboxEdit(
            revision=revision, state=state,
            snoozed_until=datetime.now(UTC) + timedelta(days=1) if state == "snoozed" else None,
        ))
        assert changed.revision == revision + 1
        assert (await listing(runtime, actor, view=state)).items[0].id == identity
        async with runtime.database.sessions() as db:
            assert (await db.get(Turn, turn.id)).status == "waiting"
            assert (await db.get(Session, turn.session_id)).active_turn == turn.id
    await runtime.database.resume(actor, turn.session_id, turn.id, "answer", text_results(pending, "Blue"))
    assert (await listing(runtime, actor, view="all")).items == []
    with pytest.raises(HTTPException) as denied:
        await service.edit(actor, bot.id, identity, BotInboxEdit(revision=3, state="dismissed"))
    assert denied.value.status_code == 404


async def test_presentation_is_per_viewer_and_expired_snoozes_reopen_with_revision(runtime, actor):
    bot = (await create(runtime, actor)).bot
    member = await person(runtime)
    await share(runtime, actor, bot, member)
    _, prepared = await active_bot(runtime, actor, bot.id)
    saved = await notice(runtime, prepared)
    await BotInboxService(runtime).edit(actor, bot.id, saved.id, BotInboxEdit(
        revision=0, state="snoozed", snoozed_until=datetime.now(UTC) + timedelta(hours=3),
    ))
    assert (await listing(runtime, actor)).items == []
    assert (await listing(runtime, member)).items[0].revision == 0
    async with runtime.database.sessions.begin() as db:
        (await db.get(BotInboxPreference, (actor.id, saved.id))).snoozed_until = "2000-01-01T00:00:00+00:00"
    item, = (await listing(runtime, actor)).items
    assert item.state == "open" and item.revision == 1 and item.snoozed_until is None
    with pytest.raises(HTTPException) as conflict:
        await BotInboxService(runtime).edit(actor, bot.id, item.id, BotInboxEdit(revision=0, state="dismissed"))
    assert conflict.value.status_code == 409


@pytest.mark.parametrize("change", ["slack", "deleted", "archived", "restarted"])
async def test_hidden_sources_and_their_cursors_are_removed(runtime, actor, change):
    bot = (await create(runtime, actor)).bot
    turn, prepared = await active_bot(runtime, actor, bot.id)
    saved = await notice(runtime, prepared)
    if change == "restarted":
        await restart(runtime, actor, bot.id)
    else:
        async with runtime.database.sessions.begin() as db:
            if change == "slack":
                (await db.get(BotSession, turn.session_id)).audience = "slack:private"
            elif change == "deleted":
                (await db.get(Session, turn.session_id)).deleted = True
            else:
                (await db.get(Bot, bot.id)).state = "archived"
    assert (await listing(runtime, actor, view="all")).items == []
    with pytest.raises(HTTPException) as denied:
        await listing(runtime, actor, before=saved.id)
    assert denied.value.status_code == 404


@pytest.mark.parametrize("permission", ["use", "configure", "share"])
async def test_membership_permissions_and_revocation_apply_to_read_and_edit(runtime, actor, permission):
    bot = (await create(runtime, actor)).bot
    member = await person(runtime)
    await runtime.database.bots.set_member(actor, bot.id, BotMemberEdit(
        revision=1, username=member.username, permissions=BotPermissions.model_validate({f"can_{permission}": True}),
        acknowledge_history=True,
    ))
    _, prepared = await active_bot(runtime, actor, bot.id)
    saved = await notice(runtime, prepared)
    assert bool((await listing(runtime, member)).items) == (permission == "use")
    await runtime.database.bots.remove_member(actor, bot.id, BotMemberRemove(revision=2, user_id=member.id))
    assert (await listing(runtime, member)).items == []
    with pytest.raises(HTTPException):
        await BotInboxService(runtime).edit(member, bot.id, saved.id, BotInboxEdit(revision=0, state="dismissed"))


async def test_pagination_is_stable_and_filters_do_not_invalidate_accessible_cursors(runtime, actor):
    bot = (await create(runtime, actor)).bot
    _, prepared = await active_bot(runtime, actor, bot.id)
    a, b, c = [await notice(runtime, prepared, call_id=key) for key in ("a", "b", "c")]
    first = await listing(runtime, actor, limit=1)
    assert first.next_cursor == c.id
    await BotInboxService(runtime).edit(actor, bot.id, c.id, BotInboxEdit(revision=0, state="dismissed"))
    second = await listing(runtime, actor, before=first.next_cursor, limit=1)
    assert second.next_cursor == b.id
    assert [i.id for i in (await listing(runtime, actor, before=second.next_cursor)).items] == [a.id]
    assert (await listing(runtime, actor, view="dismissed")).items[0].id == c.id


async def test_final_recheck_discards_answered_or_revoked_requests(runtime, actor, monkeypatch):
    bot = (await create(runtime, actor)).bot
    _, prepared = await active_bot(runtime, actor, bot.id)
    await waiting(runtime, prepared)
    async def revoke(*args):
        async with runtime.database.sessions.begin() as db:
            (await db.get(Bot, bot.id)).state = "archived"
        return True
    monkeypatch.setattr("moyai.bot_inbox.can_answer", revoke)
    assert (await listing(runtime, actor)).items == []


@pytest.mark.parametrize("parked", [False, True])
async def test_http_contract_bounds_cache_and_checkpoint_reads(runtime, actor, parked):
    bot = (await create(runtime, actor)).bot
    turn, prepared = await active_bot(runtime, actor, bot.id)
    if parked:
        prepared.scope.bot_questions = True
        await waiting(runtime, prepared)
        await runtime.database.settle(turn.id)
    else:
        await notice(runtime, prepared)
    statements = []
    def capture(_conn, _cursor, statement, _parameters, _context, _executemany):
        statements.append(statement)
    event.listen(runtime.database.engine.sync_engine, "before_cursor_execute", capture)
    try:
        async with sign_in(runtime) as client:
            if parked:
                detail = await client.get(f"/api/sessions/{turn.session_id}?include_activity=false")
                assert [q["turn_id"] for q in detail.json()["bot_questions"]] == [turn.id]
            for path in ("/api/bot-inbox", f"/api/bots/{bot.id}/inbox"):
                response = await client.get(path)
                assert response.status_code == 200, response.text
                assert response.headers["cache-control"] == "no-store"
                assert response.json() == (await listing(runtime, actor)).model_dump(mode="json")
                for query in ("limit=0", "limit=101", "view=unknown", "before="):
                    assert (await client.get(path + "?" + query)).status_code == 422
            assert not any("moyai_turns.conversation" in sql or "moyai_sessions.conversation" in sql
                           or "moyai_sessions.snapshot" in sql for sql in statements)
            item = response.json()["items"][0]
            path = f"/api/bots/{bot.id}/inbox/{item['id']}"
            result = await client.put(path, json={"revision": 0, "state": "dismissed"})
            assert result.status_code == 200 and result.json()["revision"] == 1
            assert (await client.put(path, json={"revision": 0, "state": "open"})).status_code == 409
    finally:
        event.remove(runtime.database.engine.sync_engine, "before_cursor_execute", capture)


async def test_deletion_clears_inbox_content_and_preferences(runtime, actor):
    bot = (await create(runtime, actor)).bot
    turn, prepared = await active_bot(runtime, actor, bot.id)
    saved = await notice(runtime, prepared)
    await BotInboxService(runtime).edit(actor, bot.id, saved.id, BotInboxEdit(revision=0, state="dismissed"))
    service = BotDeletionService(runtime)
    await service.request(actor, bot.id, deletion(bot))
    await runtime.database.stopped(turn.id)
    assert await service.finish(bot.id)
    async with runtime.database.sessions() as db:
        for model in (BotInboxNotice, BotInboxPreference):
            assert not list(await db.scalars(select(model)))


@pytest.mark.parametrize("delta", [-1, 366])
async def test_snooze_rejects_past_and_excessively_distant_dates(runtime, actor, delta):
    with pytest.raises(HTTPException) as denied:
        await BotInboxService(runtime).edit(actor, "unused", "unused", BotInboxEdit(
            revision=0, state="snoozed", snoozed_until=datetime.now(UTC) + timedelta(days=delta),
        ))
    assert denied.value.status_code == 422


@pytest.mark.parametrize("body", [
    {"kind": "report", "title": "", "summary": "x"},
    {"kind": "report", "title": "x", "summary": "x", "url": "https://example.com"},
    {"kind": "merge_pr", "title": "x", "summary": "x"},
    {"kind": "review_pr", "title": "x", "summary": "x", "url": "javascript:alert(1)"},
])
def test_notice_contract_rejects_ambiguous_or_unsafe_content(body):
    with pytest.raises(ValidationError):
        BotNoticeInput.model_validate(body)


async def test_postgres_simultaneous_first_preferences_have_one_cas_winner(postgres_database):
    database, actor = postgres_database
    runtime = SimpleNamespace(database=database, product=None)
    bot = (await create(runtime, actor)).bot
    session = await database.bot_execution.open(actor, bot.id)
    link = await save_link(database, actor, session.id, LinkInput(
        kind="pull_request", url="https://github.com/example/release/pull/1",
    ))
    service = BotInboxService(runtime)
    results = await asyncio.gather(*(
        service.edit(actor, bot.id, "link:" + link.id, BotInboxEdit(revision=0, state=state))
        for state in ("dismissed", "open")
    ), return_exceptions=True)
    assert sum(not isinstance(value, Exception) for value in results) == 1
    assert [value.status_code for value in results if isinstance(value, HTTPException)] == [409]
    assert (await listing(runtime, actor, view="all")).items[0].revision == 1

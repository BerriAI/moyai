"""A chat keeps taking work while a requester decides; permissions and history stay attached to their source."""

import asyncio
from dataclasses import replace

import pytest
from fastapi import HTTPException, Request
from pydantic_ai import Conversation, ConversationTypeAdapter
from pydantic_ai.messages import ModelResponse, TextPart
from test_bot_execution import active_bot, share
from test_bot_inbox import listing, waiting
from test_bot_resources import access, connection
from test_bot_restart import restart
from test_bots import create, person

from moyai.bot_contracts import BotConnectionRevoke
from moyai.contracts import NewMessage
from moyai.questions import text_results
from moyai.session_reads import SessionReads


async def view(runtime, actor, session_id):
    return await SessionReads(runtime).detail(session_id, Request({"type": "http"}), actor, include_activity=False)


@pytest.mark.parametrize("structured", [False, True])
async def test_two_requesters_work_and_answer_in_the_same_chat(runtime, actor, structured):
    database = runtime.database
    other = await person(runtime)
    bot = (await create(runtime, actor)).bot
    await share(runtime, actor, bot, other)
    question, prepared = await active_bot(runtime, actor, bot.id)
    prepared.scope.bot_questions = True
    pending = await waiting(runtime, prepared)
    submit, sid = database.bot_execution.submit, question.session_id
    work = await submit(other, bot.id, NewMessage(prompt="Publish the test marker.", request_key="B"))
    assert await database.claim_next() is None  # The question's own checkpoint hasn't settled yet.
    await database.settle(question.id)
    await database.settle(question.id)
    assert (await database.claim_next()).id == work.id
    b = await runtime.admission.prepare(work.id)
    assert [q.turn_id for q in (await view(runtime, actor, sid)).bot_questions] == [question.id]
    assert not (await view(runtime, other, sid)).bot_questions
    assert [q.turn_id for q in (await listing(runtime, actor, bot.id)).items] == [question.id]
    assert not (await listing(runtime, other, bot.id)).items
    reply = NewMessage(prompt="Blue", request_key="A", reply_to=question.id)
    with pytest.raises(HTTPException) as denied:
        await submit(other, bot.id, reply)
    assert denied.value.status_code == 403

    async def respond():
        if structured:
            return await database.resume(actor, sid, question.id, "A", text_results(pending, "Blue"))
        return await submit(actor, bot.id, reply)

    first, retry = await asyncio.gather(respond(), respond())
    assert first.id == retry.id and first.actor_id == actor.id and first.deferred_results is None
    assert (await database.session(actor, sid)).active_turn == work.id
    assert not (await view(runtime, actor, sid)).bot_questions
    marker = "B finished soldering the blueboard"
    history = Conversation(messages=[ModelResponse(parts=[TextPart(marker)])], conversation_id=b.scope.conversation_id)
    assert await database.save_result(b.scope, conversation=ConversationTypeAdapter.dump_json(history).decode(),
                                      output=marker, workspace=None, usage={})
    await database.settle(work.id)
    assert (await database.claim_next()).id == first.id
    a = await runtime.admission.prepare(first.id)
    assert a.conversation is not None and marker in a.conversation
    assert "Blue" in a.prompt and question.id in a.prompt
    assert a.scope.actor_id == actor.id
    assert a.scope.bot == replace(prepared.scope.bot, input_id=a.scope.bot.input_id)


@pytest.mark.parametrize("ineligible", ["legacy", "approval", "optional"])
async def test_pre_upgrade_waits_approvals_and_optional_timeouts_keep_their_slot(runtime, actor, ineligible):
    bot = (await create(runtime, actor)).bot
    question, prepared = await active_bot(runtime, actor, bot.id)
    prepared.scope.bot_questions = ineligible != "legacy"
    await waiting(runtime, prepared, permission=ineligible == "approval", optional=ineligible == "optional")
    await runtime.database.settle(question.id)
    detail = await view(runtime, actor, question.session_id)
    assert detail.session.active_turn == question.id and detail.pending and not detail.bot_questions


async def test_restart_cannot_reopen_a_parked_question(runtime, actor):
    bot = (await create(runtime, actor)).bot
    question, prepared = await active_bot(runtime, actor, bot.id)
    prepared.scope.bot_questions = True
    await waiting(runtime, prepared)
    await runtime.database.settle(question.id)
    await restart(runtime, actor, bot.id)
    assert not (await view(runtime, actor, question.session_id)).bot_questions
    with pytest.raises(HTTPException) as denied:
        await runtime.database.bot_execution.submit(actor, bot.id, NewMessage(
            prompt="Old answer", request_key="too-late", reply_to=question.id,
        ))
    assert denied.value.status_code == 409


async def test_answer_rechecks_the_original_account_grant(runtime, actor):
    db = runtime.database
    bot = (await create(runtime, actor)).bot
    grant = await db.bot_resources.add(actor, bot.id, access(await connection(runtime, actor)))
    question, prepared = await active_bot(runtime, actor, bot.id)
    prepared.scope.bot_questions = True
    await waiting(runtime, prepared)
    await db.settle(question.id)
    assert (await view(runtime, actor, question.session_id)).bot_questions
    await db.bot_resources.revoke(actor, bot.id, grant.id, BotConnectionRevoke(revision=grant.revision))
    assert not (await view(runtime, actor, question.session_id)).bot_questions
    assert not (await listing(runtime, actor, bot.id)).items
    with pytest.raises((HTTPException, PermissionError)):
        await db.bot_execution.submit(actor, bot.id, NewMessage(prompt="Blue", reply_to=question.id, request_key="stale"))
    assert await db.claim_next() is None


async def test_inbox_can_answer_an_older_question_outside_the_chat_preview(runtime, actor):
    db = runtime.database
    bot = (await create(runtime, actor)).bot
    ids = []
    for name in ("first", "second", "third", "fourth"):
        question, prepared = await active_bot(runtime, actor, bot.id, name)
        prepared.scope.bot_questions = True
        await waiting(runtime, prepared)
        await db.settle(question.id)
        ids.append(question.id)
    sid = question.session_id
    detail = await view(runtime, actor, sid)
    assert detail.more_bot_questions and [item.turn_id for item in detail.bot_questions] == ids[1:]
    newest = await listing(runtime, actor, bot.id, limit=3)
    older = await listing(runtime, actor, bot.id, before=newest.next_cursor, limit=3)
    assert len(older.items) == 1 and older.items[0].turn_id == ids[0] and older.items[0].pending_question
    await db.bot_execution.submit(actor, bot.id, NewMessage(prompt="Green", reply_to=ids[0], request_key="specific"))
    updated = await view(runtime, actor, sid)
    assert not updated.more_bot_questions and [item.turn_id for item in updated.bot_questions] == ids[1:]

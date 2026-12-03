"""Coordinator decision transactions; supplementary proof, not live-provider E2E."""

import asyncio
from dataclasses import replace

import pytest
from fastapi import HTTPException
from pydantic import TypeAdapter
from pydantic_ai import Conversation, ConversationTypeAdapter, DeferredToolRequests
from pydantic_ai.messages import ModelRequest, ModelResponse, TextPart, ToolCallPart, UserPromptPart
from sqlalchemy import select, update
from test_bot_execution import share
from test_bots import create, person
from test_delegated_sessions import finish

from moyai.bot_clarifications import ANSWERED, CANCELLED, HELD, PENDING, BotClarifications, Clarification
from moyai.bot_contracts import BotControl
from moyai.bot_execution_models import BotInputReceipt
from moyai.contracts import NewMessage, PreparedTurn
from moyai.models import Event, Message, Session, Turn, User
from moyai.questions import expire_optional_questions, text_results


async def question(
    runtime, actor, *, member=None, requester=None, bot=None, request_key="first",
    enabled=True, extra=None, checkpoint=False, optional=False,
):
    bot = bot or (await create(runtime, actor)).bot
    if member is not None:
        await share(runtime, actor, bot, member)
    turn = await runtime.database.bot_execution.submit(
        requester or actor, bot.id, NewMessage(prompt="Choose a color.", request_key=request_key),
    )
    await runtime.database.claim_next()
    prepared = await runtime.admission.prepare(turn.id)
    prepared.scope.bot_coordinator_events = True
    prepared.scope.bot_clarifications = enabled
    call = ToolCallPart("ask_user_question", {"questions": [{
        "header": "Color", "question": "Blue or green?",
        "options": [{"label": "Blue"}, {"label": "Green"}],
    }]}, tool_call_id="color")
    pending = DeferredToolRequests(
        calls=[call, *([extra] if extra and extra.tool_name != "write_file" else [])],
        approvals=[extra] if extra and extra.tool_name == "write_file" else [],
        metadata={"color": {"moyai_question_required": False}} if optional else {},
    )
    conversation = Conversation(
        conversation_id=prepared.scope.conversation_id,
        messages=[ModelRequest(parts=[UserPromptPart("Choose a color.")]), ModelResponse(parts=[call])],
        deferred_tool_requests=pending,
    )
    conversation.usage.requests = 7
    assert await runtime.database.save_result(
        prepared.scope, conversation=ConversationTypeAdapter.dump_json(conversation).decode(),
        output="", workspace={"provider": "modal", "id": "sb-isolated-test"} if checkpoint else None,
        usage={}, deferred=True, checkpoint_workspace=checkpoint,
    )
    return bot, turn, prepared, pending


async def marker(runtime, turn) -> Event:
    async with runtime.database.sessions() as db:
        row = await BotClarifications(runtime.database).item(db, turn.id)
        assert row is not None
        return row


async def test_question_releases_session_and_answer_uses_current_history_and_original_authority(runtime, actor):
    member = await person(runtime)
    bot, original, prepared, pending = await question(runtime, actor, member=member)
    assert (await marker(runtime, original)).kind == PENDING
    async with runtime.database.sessions() as db:
        session = await db.get(Session, original.session_id)
        assert session.active_turn is None and session.status == "idle"
        history = ConversationTypeAdapter.validate_json(runtime.security.unseal(session.conversation))
        assert history.deferred_tool_requests is None and history.usage.requests == 7
        assert history.conversation_id == prepared.scope.conversation_id
        assert "pending_human_answer" in str(history.messages[-1])
        saved = await db.get(Turn, original.id)
        assert saved.status == "waiting"
        assert ConversationTypeAdapter.validate_json(runtime.security.unseal(saved.conversation)).deferred_tool_requests
    checkin = await runtime.database.bot_execution.submit(
        member, bot.id, NewMessage(prompt="An unrelated request.", request_key="other"),
    )
    assert (await runtime.database.claim_next()).id == checkin.id
    other = await runtime.admission.prepare(checkin.id)
    # Answer while a different requester is running. Admission queues normally;
    # it must not steal that turn's session claim.
    answer = await runtime.database.resume(
        actor, original.session_id, original.id, "answer", text_results(pending, "Blue"),
    )
    async with runtime.database.sessions() as db:
        assert (await db.get(Session, original.session_id)).active_turn == checkin.id
        assert (await db.get(Turn, checkin.id)).status == "running"
        assert (await db.get(Turn, original.id)).status == "resumed"
    await runtime.database.save_result(
        other.scope, output="CURRENT_SHARED_HISTORY", usage={}, workspace=None,
        conversation=ConversationTypeAdapter.dump_json(Conversation(
            messages=[ModelResponse(parts=[TextPart("CURRENT_SHARED_HISTORY")])],
            conversation_id=other.scope.conversation_id,
        )).decode(),
    )
    await runtime.database.settle(checkin.id)
    assert (await runtime.database.claim_next()).id == answer.id
    context = await runtime.admission.prepare(answer.id)
    assert context.deferred_results is None
    assert "CURRENT_SHARED_HISTORY" in context.conversation
    assert "Blue" in context.prompt and original.id in context.prompt
    assert context.scope.actor_id == actor.id != member.id
    assert replace(context.scope.bot, input_id=prepared.scope.bot.input_id) == prepared.scope.bot
    assert answer.connector_budget_root == original.id
    async with runtime.database.sessions() as db:
        receipt = await db.get(BotInputReceipt, context.scope.bot.input_id)
        assert receipt.source == "answer" and receipt.parent_turn_id == original.id


async def test_duplicate_answers_apply_once_and_changed_or_stale_answers_fail(runtime, actor):
    _, original, _, pending = await question(runtime, actor)
    results = text_results(pending, "Blue")
    turns = await asyncio.gather(*(runtime.database.resume(
        actor, original.session_id, original.id, "answer", results,
    ) for _ in range(4)))
    assert len({turn.id for turn in turns}) == 1
    assert (await marker(runtime, original)).kind == ANSWERED
    for key, answer in (("answer", "Green"), ("stale", "Blue")):
        with pytest.raises(HTTPException) as error:
            await runtime.database.resume(
                actor, original.session_id, original.id, key, text_results(pending, answer),
            )
        assert error.value.status_code == 409
    async with runtime.database.sessions() as db:
        assert len(list(await db.scalars(select(BotInputReceipt).where(BotInputReceipt.source == "answer")))) == 1


async def test_question_cancellation_does_not_stop_another_requester(runtime, actor):
    member = await person(runtime)
    bot, original, _, pending = await question(runtime, actor, member=member)
    checkin = await runtime.database.bot_execution.submit(
        member, bot.id, NewMessage(prompt="A separate task.", request_key="other"),
    )
    await runtime.database.claim_next()
    await runtime.admission.prepare(checkin.id)
    async with runtime.database._admission_session(None) as db:
        await BotClarifications(runtime.database).cancel(db, actor, await db.get(Turn, original.id))
    assert (await marker(runtime, original)).kind == CANCELLED
    with pytest.raises(HTTPException) as stale:
        await runtime.database.resume(actor, original.session_id, original.id, "late", text_results(pending, "Blue"))
    assert stale.value.status_code == 409
    async with runtime.database.sessions() as db:
        assert (await db.get(Turn, checkin.id)).status == "running"
        assert (await db.get(Session, original.session_id)).active_turn == checkin.id


@pytest.mark.parametrize("change", ["another_person", "sender_revoked", "bot_paused", "restart", "stop"])
async def test_changed_authority_or_lifecycle_refuses_answers(runtime, actor, change):
    member = await person(runtime)
    bot, original, _, pending = await question(runtime, actor, member=member)
    if change == "sender_revoked":
        async with runtime.database.sessions.begin() as db:
            await db.execute(update(User).where(User.id == actor.id).values(auth_version=User.auth_version + 1))
    elif change in {"bot_paused", "restart"}:
        current = await runtime.database.bots.read(actor, bot.id)
        await runtime.database.bots.control(actor, bot.id, BotControl(
            revision=current.revision, action="pause" if change == "bot_paused" else "restart",
        ))
    elif change == "stop":
        await runtime.database.stop(actor, original.session_id)
    with pytest.raises((PermissionError, HTTPException)):
        await runtime.database.resume(
            member if change == "another_person" else actor,
            original.session_id, original.id, "answer", text_results(pending, "Blue"),
        )
    async with runtime.database.sessions() as db:
        assert not list(await db.scalars(select(BotInputReceipt).where(BotInputReceipt.source == "answer")))
    if change in {"restart", "stop"}:
        row = await marker(runtime, original)
        assert row.kind == CANCELLED
        assert Clarification.model_validate_json(runtime.security.unseal(row.content)).closed_reason == (
            "coordinator_recycled" if change == "restart" else "session_stopped"
        )


@pytest.mark.parametrize("enabled,extra", [
    (False, None),
    (True, ToolCallPart("write_file", {}, tool_call_id="approval")),
    (True, ToolCallPart("credentials_request", {}, tool_call_id="secure")),
])
async def test_legacy_and_mixed_deferred_requests_keep_the_existing_lifetime(runtime, actor, enabled, extra):
    _, original, _, _ = await question(runtime, actor, enabled=enabled, extra=extra)
    async with runtime.database.sessions() as db:
        assert await BotClarifications(runtime.database).item(db, original.id) is None
        session = await db.get(Session, original.session_id)
        assert session.active_turn == original.id and session.status == "waiting"


@pytest.mark.parametrize("stop", [False, True])
async def test_checkpoint_must_settle_before_question_releases_the_session(runtime, actor, stop):
    _, original, _, _ = await question(runtime, actor, checkpoint=True)
    assert (await marker(runtime, original)).kind == HELD
    async with runtime.database.sessions() as db:
        session = await db.get(Session, original.session_id)
        assert session.active_turn == original.id and session.status == "saving"
        saved = await db.get(Turn, original.id)
        prepared = TypeAdapter(PreparedTurn).validate_json(runtime.security.unseal(saved.preparation))
        assert prepared.checkpoint_waiting
    if stop:
        await runtime.database.stop(actor, original.session_id)
    # Exercise the real timeout/failure settlement seam, without cloud capture.
    await runtime.database.answers.settle(original.id, warning="Controlled checkpoint failure.")
    async with runtime.database.sessions() as db:
        session = await db.get(Session, original.session_id)
        assert session.active_turn is None
        assert session.status == ("stopped" if stop else "idle")
        assert (await db.get(Turn, original.id)).status == ("stopped" if stop else "waiting")
    assert (await marker(runtime, original)).kind == (CANCELLED if stop else PENDING)


async def test_new_answer_cannot_smuggle_an_approval_or_replace_the_question(runtime, actor):
    _, original, _, pending = await question(runtime, actor)
    for results in (
        {"approvals": {"write": True}, "calls": {"color": {"Color": ["Blue"]}}},
        {"calls": {"wrong-id": {"Color": ["Blue"]}}},
        {"calls": {}},
    ):
        with pytest.raises(HTTPException) as error:
            await runtime.database.resume(actor, original.session_id, original.id, "bad", results)
        assert error.value.status_code == 422
    answer = await runtime.database.resume(
        actor, original.session_id, original.id, "valid", text_results(pending, "Blue"),
    )
    assert not answer.deferred_results
    await runtime.database.claim_next()
    await finish(runtime, await runtime.admission.prepare(answer.id), "Used Blue.")


async def test_optional_deadline_is_a_new_attributed_input_without_claiming_a_human_answer(runtime, actor):
    from test_questions import expire_deadline

    _, original, _, _ = await question(runtime, actor, optional=True)
    await expire_optional_questions(runtime.database)
    assert (await marker(runtime, original)).kind == PENDING
    await expire_deadline(runtime, original)
    await asyncio.gather(*(expire_optional_questions(runtime.database) for _ in range(3)))
    row = await marker(runtime, original)
    value = Clarification.model_validate_json(runtime.security.unseal(row.content))
    assert row.kind == ANSWERED and value.answer_turn_id
    assert value.resolution == "expired"
    async with runtime.database.sessions() as db:
        answer = await db.get(Turn, value.answer_turn_id)
        messages = list(await db.scalars(select(Message).where(Message.turn_id == answer.id)))
        assert len(messages) == 1 and messages[0].role == "system" and messages[0].author_id is None
        assert "expired without a human answer" in runtime.security.unseal(answer.prompt).decode()
        assert not answer.deferred_results
    await runtime.database.claim_next()
    context = await runtime.admission.prepare(answer.id)
    assert context.scope.actor_id == actor.id and answer.connector_budget_root == original.id


async def test_superseding_answer_cannot_reuse_another_pending_question(runtime, actor):
    bot, first, _, pending = await question(runtime, actor)
    second = await runtime.database.bot_execution.submit(
        actor, bot.id, NewMessage(prompt="Separate question.", request_key="second"),
    )
    await runtime.database.claim_next()
    prepared = await runtime.admission.prepare(second.id)
    prepared.scope.bot_coordinator_events = prepared.scope.bot_clarifications = True
    await runtime.database.save_result(
        prepared.scope, output="", usage={}, workspace=None, deferred=True,
        conversation=ConversationTypeAdapter.dump_json(Conversation(
            deferred_tool_requests=pending,
        )).decode(),
    )
    answered = await runtime.database.resume(
        actor, first.session_id, first.id, "answer-one", text_results(pending, "Blue"),
    )
    assert answered.deferred_results is None
    assert (await marker(runtime, second)).kind == PENDING
    with pytest.raises(HTTPException):
        await runtime.database.resume(
            actor, second.session_id, second.id, "answer-one", text_results(pending, "Blue"),
        )
    assert (await marker(runtime, second)).kind == PENDING


async def test_progress_slot_follows_a_clarification_answer_until_its_turn_finishes(runtime, actor):
    from test_bot_coordinator_events import assignment, events
    from test_bot_progress_coalescing import send_progress, slot

    from moyai.bot_coordinator_events import PENDING as CHILD_PENDING
    from moyai.bot_coordinator_events import BotCoordinatorEvents

    _, _, root, _, child = await assignment(runtime, actor, coalesce=True)
    await finish(runtime, root, "Accepted.")
    await send_progress(runtime, child, 1)
    event = (await events(runtime, CHILD_PENDING))[0]
    progress = await BotCoordinatorEvents(runtime.database).admit(event.id)
    assert progress is not None
    await runtime.database.claim_next()
    prepared = await runtime.admission.prepare(progress.id)
    prepared.scope.bot_coordinator_events = prepared.scope.bot_clarifications = True
    pending = DeferredToolRequests(calls=[ToolCallPart("ask_user_question", {"questions": [{
        "header": "Scope", "question": "Which target?",
        "options": [{"label": "A"}, {"label": "B"}],
    }]}, tool_call_id="target")])
    await runtime.database.save_result(
        prepared.scope, output="", workspace=None, usage={}, deferred=True,
        conversation=ConversationTypeAdapter.dump_json(Conversation(deferred_tool_requests=pending)).decode(),
    )
    answer = await runtime.database.resume(
        actor, progress.session_id, progress.id, "answer", text_results(pending, "A"),
    )
    assert (await slot(runtime, child)).admitted_turn_id == answer.id
    await runtime.database.claim_next()
    await finish(runtime, await runtime.admission.prepare(answer.id), "Continue with A.")

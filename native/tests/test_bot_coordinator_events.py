"""Durable coordinator inputs; controlled component tests, not live-provider proof."""

import asyncio
from dataclasses import replace

import pytest
from fastapi import HTTPException
from pydantic_ai import Conversation, ConversationTypeAdapter
from pydantic_ai.messages import ModelResponse, TextPart
from sqlalchemy import select, update
from test_bot_execution import share
from test_bots import create, person
from test_delegated_sessions import finish

from moyai.agent_messages import AgentMessages
from moyai.bot_contracts import BotControl
from moyai.bot_coordinator_events import (
    ADMITTED,
    PENDING,
    SETTLED,
    WATCH,
    WITHHELD,
    BotCoordinatorEvents,
    ChildUpdate,
    CoordinatorEventDispatch,
)
from moyai.bot_execution_models import BotInputReceipt, BotTurnAuthority
from moyai.contracts import NewMessage
from moyai.delegation import DelegationService
from moyai.models import Event, Message, Turn, User


async def assignment(runtime, actor, member=None, *, coalesce=False):
    bot = (await create(runtime, actor)).bot
    if member is not None:
        await share(runtime, actor, bot, member)
        bot = await runtime.database.bots.read(actor, bot.id)
    root = await runtime.database.bot_execution.submit(
        actor, bot.id, NewMessage(prompt="Investigate the release.", request_key="root"),
    )
    await runtime.database.claim_next()
    prepared = await runtime.admission.prepare(root.id)
    prepared.scope.bot_coordinator_events = True
    prepared.scope.bot_progress_coalescing = coalesce
    prepared.scope.agent_messages = True
    prepared.scope.interactive_delegation = True
    prepared.scope.background_delegation = True
    child = await DelegationService(runtime.database).start(prepared.scope, "child", "Collect release evidence.")
    turn = await runtime.database.claim_next()
    context = await runtime.admission.prepare(turn.id)
    return bot, root, prepared, child, context


async def events(runtime, kind):
    async with runtime.database.sessions() as db:
        return list(await db.scalars(select(Event).where(Event.kind == kind).order_by(Event.id)))


async def test_ack_releases_coordinator_and_completion_keeps_sender_and_current_history(runtime, actor):
    member = await person(runtime)
    bot, root, prepared, child, context = await assignment(runtime, actor, member=member)
    await finish(runtime, prepared, "Accepted; the child is still working.")
    checkin = await runtime.database.bot_execution.submit(
        member, bot.id, NewMessage(prompt="Can you answer a separate check-in?", request_key="checkin"),
    )
    assert (await runtime.database.claim_next()).id == checkin.id
    next_context = await runtime.admission.prepare(checkin.id)
    async with runtime.database.sessions() as db:
        assert (await db.get(Turn, context.scope.turn_id)).status == "running"
    await runtime.database.save_result(
        next_context.scope, output="CHECKIN_CURRENT_HISTORY", workspace=None, usage={},
        conversation=ConversationTypeAdapter.dump_json(Conversation(
            messages=[ModelResponse(parts=[TextPart("CHECKIN_CURRENT_HISTORY")])],
            conversation_id=next_context.scope.conversation_id,
        )).decode(),
    )
    await runtime.database.settle(checkin.id)
    await finish(runtime, context, "RELEASE_EVIDENCE")
    service = BotCoordinatorEvents(runtime.database)
    watch = (await events(runtime, WATCH))[0]
    await asyncio.gather(*(service.reconcile(watch.id) for _ in range(3)))
    assert len(await events(runtime, PENDING)) == 1
    event = (await events(runtime, PENDING))[0]
    results = await asyncio.gather(*(service.admit(event.id) for _ in range(3)))
    admitted = next(result for result in results if result is not None)
    assert sum(result is not None for result in results) == 1
    assert admitted.actor_id == actor.id and admitted.session_id == root.session_id
    assert (await runtime.database.claim_next()).id == admitted.id
    result_context = await runtime.admission.prepare(admitted.id)
    assert "CHECKIN_CURRENT_HISTORY" in result_context.conversation
    assert "RELEASE_EVIDENCE" in result_context.prompt
    assert result_context.scope.bot.resources == context.scope.bot.resources
    assert replace(result_context.scope.bot, input_id=context.scope.bot.input_id) == context.scope.bot
    assert result_context.scope.actor_id != member.id
    async with runtime.database.sessions() as db:
        receipt = await db.get(BotInputReceipt, result_context.scope.bot.input_id)
        message = await db.scalar(select(Message).where(Message.turn_id == admitted.id))
        assert receipt.source == "agent" and receipt.parent_turn_id == context.scope.turn_id
        assert message.role == "system" and message.author_id is None
        assert admitted.connector_budget_root == root.id
    report = await DelegationService(runtime.database).report(result_context.scope, child["session_id"])
    assert report["output"] == "RELEASE_EVIDENCE"
    assert len(await events(runtime, ADMITTED)) == len(await events(runtime, SETTLED)) == 1


async def test_progress_after_ack_is_a_separate_input_and_lost_send_reply_is_idempotent(runtime, actor):
    _, _, prepared, child, context = await assignment(runtime, actor)
    await finish(runtime, prepared, "Accepted.")
    service = AgentMessages(runtime.database)
    scope = context.scope
    results = await asyncio.gather(*(
        service.send(scope, "progress-one", "parent", "Found the failing test.", scope.turn_id)
        for _ in range(3)
    ))
    assert len({result["message_id"] for result in results}) == 1
    with pytest.raises(PermissionError):
        await service.send(scope, "progress-one", "parent", "Different content", scope.turn_id)
    pump = BotCoordinatorEvents(runtime.database)
    event = (await events(runtime, PENDING))[0]
    admitted = await pump.admit(event.id)
    await runtime.database.claim_next()
    coordinator = await runtime.admission.prepare(admitted.id)
    assert "Found the failing test." in coordinator.prompt
    assert "progress" in coordinator.prompt
    await service.send(coordinator.scope, "guidance", child["session_id"], "Check the regression.", admitted.id)
    await finish(runtime, coordinator, "Investigating.")
    # Terminal evidence has its own revision and is never coalesced with progress.
    await finish(runtime, context, "Fixed.")
    await pump.dispatch(CoordinatorEventDispatch())
    assert len(await events(runtime, ADMITTED)) == 2


@pytest.mark.parametrize("change", ["sender", "root_stop", "bot_pause", "child_stop"])
async def test_revocation_or_cancel_retains_evidence_without_generated_execution(runtime, actor, change):
    bot, root, prepared, _, context = await assignment(runtime, actor)
    if change != "root_stop":
        await finish(runtime, prepared, "Accepted.")
    if change == "child_stop":
        await runtime.database.stop(actor, context.scope.session_id)
        await runtime.database.stopped(context.scope.turn_id)
    else:
        await finish(runtime, context, "Saved evidence.")
    pump = BotCoordinatorEvents(runtime.database)
    await pump.reconcile((await events(runtime, WATCH))[0].id)
    if change == "sender":
        async with runtime.database.sessions.begin() as db:
            await db.execute(update(User).where(User.id == actor.id).values(auth_version=User.auth_version + 1))
    elif change == "root_stop":
        await runtime.database.stop(actor, root.session_id)
    elif change == "bot_pause":
        await runtime.database.bots.control(actor, bot.id, BotControl(revision=bot.revision, action="pause"))
    await pump.dispatch(CoordinatorEventDispatch())
    assert not await events(runtime, ADMITTED)
    withheld = (await events(runtime, WITHHELD))[0]
    payload = ChildUpdate.model_validate_json(runtime.security.unseal(withheld.content))
    assert payload.disposition
    if change == "child_stop":
        assert payload.status == "stopped"
    else:
        assert payload.content == "Saved evidence."


async def test_recycle_uses_current_coordinator_without_reviving_the_old_root(runtime, actor):
    bot, root, prepared, child, context = await assignment(runtime, actor)
    await finish(runtime, prepared, "Accepted.")
    await runtime.database.bots.control(actor, bot.id, BotControl(revision=bot.revision, action="restart"))
    await finish(runtime, context, "Delayed result.")
    pump = BotCoordinatorEvents(runtime.database)
    await pump.dispatch(CoordinatorEventDispatch())
    async with runtime.database.sessions() as db:
        receipt = await db.scalar(select(BotInputReceipt).where(BotInputReceipt.source == "agent"))
        result = await db.get(Turn, receipt.turn_id)
        assert result.session_id != root.session_id
        assert (await db.get(Turn, root.id)).status == "completed"
    await runtime.database.claim_next()
    current = await runtime.admission.prepare(result.id)
    assert (await DelegationService(runtime.database).report(current.scope, child["session_id"]))["output"] == "Delayed result."


async def test_question_revision_does_not_freeze_later_terminal_outcome(runtime, actor):
    from pydantic_ai import DeferredToolRequests
    from pydantic_ai.messages import ToolCallPart

    _, _, prepared, _, context = await assignment(runtime, actor)
    await finish(runtime, prepared, "Accepted.")
    question = ToolCallPart(
        "ask_user_question", {"questions": [{"header": "Decision", "question": "Which release?", "options": []}]},
        tool_call_id="question-one",
    )
    pending = DeferredToolRequests(calls=[question])
    # Use the production pending-input persistence, not a fabricated answer receipt.
    assert await runtime.database.save_result(
        context.scope, output="", workspace=None, usage={}, deferred=True,
        conversation=ConversationTypeAdapter.dump_json(Conversation(
            conversation_id=context.scope.conversation_id, deferred_tool_requests=pending,
        )).decode(),
    )
    await runtime.database.settle(context.scope.turn_id)
    pump = BotCoordinatorEvents(runtime.database)
    await pump.dispatch(CoordinatorEventDispatch())
    assert len(await events(runtime, WATCH)) == 1
    assert len(await events(runtime, ADMITTED)) == 1
    # Finish the coordinator question notification before admitting a new result.
    notification = await runtime.database.claim_next()
    await finish(runtime, await runtime.admission.prepare(notification.id), "The child needs your choice.")
    answer = await runtime.database.resume(
        actor, context.scope.session_id, context.scope.turn_id, "answer",
        {"calls": {"question-one": {"answers": {"Decision": "The stable release."}}}},
    )
    await runtime.database.claim_next()
    answered = await runtime.admission.prepare(answer.id)
    await finish(runtime, answered, "The stable release passed.")
    await pump.dispatch(CoordinatorEventDispatch())
    assert len(await events(runtime, ADMITTED)) == 2
    assert len(await events(runtime, SETTLED)) == 1


async def test_forged_generated_input_cannot_change_its_source_event(runtime, actor):
    _, _, prepared, _, context = await assignment(runtime, actor)
    await finish(runtime, prepared, "Accepted.")
    await finish(runtime, context, "Evidence.")
    pump = BotCoordinatorEvents(runtime.database)
    await pump.dispatch(CoordinatorEventDispatch())
    async with runtime.database.sessions.begin() as db:
        receipt = await db.scalar(select(BotInputReceipt).where(BotInputReceipt.source == "agent"))
        receipt.fingerprint = "forged"
        binding = await db.get(BotTurnAuthority, receipt.turn_id)
        assert binding is not None
    result = await runtime.database.claim_next()
    with pytest.raises((PermissionError, HTTPException)):
        await runtime.admission.prepare(result.id)


async def test_deferred_budget_preserves_event_and_terminal_cannot_overtake_progress(runtime, actor, monkeypatch):
    from moyai.bot_usage import BotBudgetReached, BotUsageService

    _, _, parent, _, child = await assignment(runtime, actor)
    await finish(runtime, parent, "Accepted.")
    await AgentMessages(runtime.database).send(
        child.scope, "progress", "parent", "Progress before completion.", child.scope.turn_id,
    )
    await finish(runtime, child, "Terminal evidence.")
    pump = BotCoordinatorEvents(runtime.database)
    await pump.reconcile((await events(runtime, WATCH))[0].id)
    pending = await events(runtime, PENDING)
    assert len(pending) == 2
    assert await pump.admit(pending[1].id) is None

    async def reached(self, db, bot_id):
        raise BotBudgetReached("No more model admissions this period.")

    with monkeypatch.context() as budget:
        budget.setattr(BotUsageService, "check", reached)
        await pump.dispatch(CoordinatorEventDispatch())
    assert len(await events(runtime, PENDING)) == 2
    assert not await events(runtime, WITHHELD)
    await pump.dispatch(CoordinatorEventDispatch())
    assert len(await events(runtime, ADMITTED)) == 2
    async with runtime.database.sessions() as db:
        receipts = list(await db.scalars(select(BotInputReceipt).where(
            BotInputReceipt.source == "agent",
        ).order_by(BotInputReceipt.created_at)))
        turns = [await db.get(Turn, receipt.turn_id) for receipt in receipts]
        assert "Progress before completion." in runtime.security.unseal(turns[0].prompt).decode()
        assert "Terminal evidence." in runtime.security.unseal(turns[1].prompt).decode()

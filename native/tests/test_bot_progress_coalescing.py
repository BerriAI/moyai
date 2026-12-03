"""Durable coalescing policy and queue shape; component tests, not live-provider proof."""

import asyncio
from datetime import UTC, datetime, timedelta

import pytest
from pydantic_ai import Conversation, ConversationTypeAdapter, DeferredToolRequests
from pydantic_ai.messages import ToolCallPart
from sqlalchemy import select, update
from test_bot_coordinator_events import assignment, events
from test_delegated_sessions import finish

from moyai.agent_messages import AgentMessages
from moyai.bot_coordinator_events import (
    ADMITTED,
    COALESCED,
    PENDING,
    WATCH,
    BotCoordinatorEvents,
    ChildUpdate,
    CoordinatorEventDispatch,
)
from moyai.bot_execution_models import BotChildProgress, BotInputReceipt
from moyai.delegation import DelegationService
from moyai.models import Event, Turn


async def send_progress(runtime, child, index):
    return await AgentMessages(runtime.database).send(
        child.scope, f"update-{index}", "parent", f"Finding {index}", child.scope.turn_id,
    )


async def slot(runtime, child):
    async with runtime.database.sessions() as db:
        return await db.get(BotChildProgress, child.scope.session_id)


async def elapsed(runtime, child):
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(BotChildProgress).where(
            BotChildProgress.child_session_id == child.scope.session_id,
        ).values(next_admission_at=(datetime.now(UTC) - timedelta(seconds=1)).isoformat()))


async def test_burst_keeps_one_latest_pending_and_retry_cannot_restore_superseded_progress(runtime, actor):
    _, _, parent, _, child = await assignment(runtime, actor, coalesce=True)
    await finish(runtime, parent, "Accepted.")
    replies = await asyncio.gather(*(send_progress(runtime, child, i) for i in range(30)))
    assert all(reply["status"] == "accepted" for reply in replies)
    assert len({reply["message_id"] for reply in replies}) == 30
    pending = await events(runtime, PENDING)
    assert len(pending) == 1
    assert len(await events(runtime, COALESCED)) == 29
    assert pending[0].id == max(reply["message_id"] for reply in replies)
    latest = ChildUpdate.model_validate_json(runtime.security.unseal(pending[0].content))
    assert (await slot(runtime, child)).pending_event_id == pending[0].id
    assert await send_progress(runtime, child, 0) == replies[0]
    assert (await events(runtime, PENDING))[0].id == pending[0].id
    pump = BotCoordinatorEvents(runtime.database)
    await pump.dispatch(CoordinatorEventDispatch())
    admitted = await runtime.database.claim_next()
    prepared = await runtime.admission.prepare(admitted.id)
    assert latest.content in prepared.prompt
    assert len(await events(runtime, ADMITTED)) == 1


async def test_active_turn_and_persisted_interval_both_gate_later_progress(runtime, actor):
    runtime.settings.bot_progress_interval_seconds = 120
    _, _, parent, _, child = await assignment(runtime, actor, coalesce=True)
    await finish(runtime, parent, "Accepted.")
    await send_progress(runtime, child, 0)
    pump = BotCoordinatorEvents(runtime.database)
    await pump.dispatch(CoordinatorEventDispatch())
    first = await runtime.database.claim_next()
    first_context = await runtime.admission.prepare(first.id)
    replies = [await send_progress(runtime, child, index) for index in range(1, 12)]
    waiting = (await events(runtime, PENDING))[0]
    saved_slot = await slot(runtime, child)
    assert saved_slot.admitted_turn_id == first.id and saved_slot.interval_seconds == 120
    # New process/settings cannot shorten a task's recorded policy.
    runtime.settings.bot_progress_interval_seconds = 1
    replacement = BotCoordinatorEvents(runtime.database)
    await replacement.dispatch(CoordinatorEventDispatch())
    assert (await slot(runtime, child)).next_admission_at == saved_slot.next_admission_at
    assert len(await events(runtime, ADMITTED)) == 1
    await elapsed(runtime, child)
    await replacement.dispatch(CoordinatorEventDispatch())
    assert len(await events(runtime, ADMITTED)) == 1  # First progress turn still owns the slot.
    await finish(runtime, first_context, "Working on the finding.")
    await replacement.dispatch(CoordinatorEventDispatch())
    assert len(await events(runtime, ADMITTED)) == 2
    assert (await slot(runtime, child)).pending_event_id is None
    assert waiting.id == replies[-1]["message_id"]


@pytest.mark.parametrize("question", [False, True])
async def test_terminal_or_question_bypasses_progress_delay_with_latest_evidence(runtime, actor, question):
    runtime.settings.bot_progress_interval_seconds = 120
    _, _, parent, _, child = await assignment(runtime, actor, coalesce=True)
    await finish(runtime, parent, "Accepted.")
    pump = BotCoordinatorEvents(runtime.database)
    await send_progress(runtime, child, 0)
    await pump.dispatch(CoordinatorEventDispatch())
    admitted_progress = await runtime.database.claim_next()
    progress_context = await runtime.admission.prepare(admitted_progress.id)
    await send_progress(runtime, child, 1)
    latest = await send_progress(runtime, child, 2)
    if question:
        pending = DeferredToolRequests(calls=[ToolCallPart("ask_user_question", {"questions": [{
            "header": "Release", "question": "Which release?", "options": [],
        }]}, tool_call_id="question")])
        await runtime.database.save_result(
            child.scope, output="", workspace=None, usage={}, deferred=True,
            conversation=ConversationTypeAdapter.dump_json(Conversation(deferred_tool_requests=pending)).decode(),
        )
        await runtime.database.settle(child.scope.turn_id)
    else:
        await finish(runtime, child, "Final evidence.")
    await pump.dispatch(CoordinatorEventDispatch())
    assert len(await events(runtime, ADMITTED)) == 2  # Progress still running, outcome is already admitted.
    assert not await events(runtime, PENDING)
    assert len(await events(runtime, COALESCED)) == 2
    assert (await slot(runtime, child)).pending_event_id is None
    row = (await events(runtime, ADMITTED))[-1]
    update_value = ChildUpdate.model_validate_json(runtime.security.unseal(row.content))
    assert update_value.kind == ("question" if question else "completion")
    assert update_value.preceding_progress_id == latest["message_id"]
    assert update_value.preceding_progress == "Finding 2"
    assert len(await events(runtime, WATCH)) == int(question)
    await finish(runtime, progress_context, "Progress seen.")
    final = await runtime.database.claim_next()
    assert "Finding 2" in (await runtime.admission.prepare(final.id)).prompt


async def test_sibling_final_result_is_not_blocked_by_throttled_progress(runtime, actor):
    _, _, parent, _, child = await assignment(runtime, actor, coalesce=True)
    sibling = await DelegationService(runtime.database).start(parent.scope, "sibling", "Independent work.")
    sibling_turn = await runtime.database.claim_next()
    sibling_context = await runtime.admission.prepare(sibling_turn.id)
    assert sibling_context.scope.session_id == sibling["session_id"]
    await finish(runtime, parent, "Accepted.")
    pump = BotCoordinatorEvents(runtime.database)
    await send_progress(runtime, child, 0)
    await pump.dispatch(CoordinatorEventDispatch())
    await send_progress(runtime, child, 1)
    assert len(await events(runtime, PENDING)) == 1
    await finish(runtime, sibling_context, "Sibling evidence.")
    await pump.dispatch(CoordinatorEventDispatch())
    assert len(await events(runtime, ADMITTED)) == 2
    assert len(await events(runtime, PENDING)) == 1  # Sibling completion bypassed the throttled update.


async def test_approval_resume_keeps_progress_slot_outstanding(runtime, actor):
    _, _, parent, _, child = await assignment(runtime, actor, coalesce=True)
    await finish(runtime, parent, "Accepted.")
    pump = BotCoordinatorEvents(runtime.database)
    await send_progress(runtime, child, 0)
    await pump.dispatch(CoordinatorEventDispatch())
    first = await runtime.database.claim_next()
    first_context = await runtime.admission.prepare(first.id)
    pending = DeferredToolRequests(calls=[])
    await runtime.database.save_result(
        first_context.scope, output="", workspace=None, usage={}, deferred=True,
        conversation=ConversationTypeAdapter.dump_json(Conversation(deferred_tool_requests=pending)).decode(),
    )
    await runtime.database.settle(first.id)
    answer = await runtime.database.resume(actor, first.session_id, first.id, "answer", {"calls": {}})
    assert (await slot(runtime, child)).admitted_turn_id == answer.id
    await send_progress(runtime, child, 1)
    await elapsed(runtime, child)
    await pump.dispatch(CoordinatorEventDispatch())
    assert len(await events(runtime, ADMITTED)) == 1
    async with runtime.database.sessions() as db:
        receipt = await db.scalar(select(BotInputReceipt).where(BotInputReceipt.turn_id == answer.id))
        assert receipt.source == "approval"
        assert (await db.get(Turn, answer.id)).status == "queued"


async def test_old_watch_is_never_implicitly_upgraded(runtime, actor):
    _, _, parent, _, child = await assignment(runtime, actor)
    await finish(runtime, parent, "Accepted.")
    assert await slot(runtime, child) is None
    await send_progress(runtime, child, 0)
    await send_progress(runtime, child, 1)
    assert len(await events(runtime, PENDING)) == 2
    assert not await events(runtime, COALESCED)
    async with runtime.database.sessions() as db:
        assert len(list(await db.scalars(select(Event).where(Event.kind == "bot_child_send")))) == 2

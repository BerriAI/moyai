"""Native lifecycle regressions using SQLite; not provider or UI proof."""

import asyncio
import json
from datetime import datetime

import pytest
from pydantic_ai import Conversation, ConversationTypeAdapter, DeferredToolRequests
from pydantic_ai.messages import ToolCallPart
from sqlalchemy import delete, select
from test_bot_clarifications import question
from test_bot_coordinator_events import assignment, events
from test_bot_coordinator_slack import slack_assignment
from test_bot_promises import commitment, wake_turn
from test_bot_restart import restart
from test_bot_shared_coordinator import shared_bot
from test_bot_slack_controls import control, deliveries
from test_bot_slack_inputs import bot_slack, send, slack_sdk
from test_bots import person
from test_delegated_sessions import finish

from moyai.agent_messages import AgentMessages
from moyai.bot_configuration_dispatch import BotConfigurationDispatch
from moyai.bot_coordinator_events import (
    ADMITTED,
    PENDING,
    WATCH,
    WITHHELD,
    BotCoordinatorEvents,
    CoordinatorEventDispatch,
)
from moyai.bot_execution_models import BotInputReceipt
from moyai.bot_peer_models import BotPrivatePeerPending
from moyai.bot_promise_models import BotPromise, BotPromiseWake
from moyai.contracts import NewMessage
from moyai.delegation import DelegationService
from moyai.models import Event, Turn, new_id
from moyai.questions import text_results

__all__ = ["bot_slack", "shared_bot", "slack_sdk"]


@pytest.mark.parametrize("kind", ["progress", "completion"])
@pytest.mark.parametrize("sequence", [
    "stop", "reopen", "stop_then_recycle", "recycle_then_stop", "stop_current_after_recycle",
])
async def test_stop_after_ack_fences_old_evidence_without_stopping_child(runtime, actor, kind, sequence):
    bot, root, parent, _, child = await assignment(runtime, actor)
    await finish(runtime, parent, "Accepted.")
    target = root.session_id
    if sequence in {"recycle_then_stop", "stop_current_after_recycle"}:
        await restart(runtime, actor, bot.id)
        if sequence == "stop_current_after_recycle":
            target = (await runtime.database.bot_execution.open(actor, bot.id)).id
    await runtime.database.stop(actor, target)
    if sequence == "stop_then_recycle":
        await restart(runtime, actor, bot.id)
    if sequence == "reopen":
        fresh = await runtime.database.bot_execution.submit(
            actor, bot.id, NewMessage(prompt="A new request.", request_key="fresh"),
        )
        assert (await runtime.database.claim_next()).id == fresh.id
        await finish(runtime, await runtime.admission.prepare(fresh.id), "Fresh answer.")
    async with runtime.database.sessions() as db:
        assert (await db.get(Turn, child.scope.turn_id)).status == "running"
    if kind == "progress":
        await AgentMessages(runtime.database).send(
            child.scope, "delayed", "parent", "Retained progress.", child.scope.turn_id,
        )
    else:
        await finish(runtime, child, "Retained completion.")
    await BotCoordinatorEvents(runtime.database).dispatch(CoordinatorEventDispatch())
    assert not await events(runtime, ADMITTED)
    withheld, = await events(runtime, WITHHELD)
    assert "Retained" in runtime.security.unseal(withheld.content).decode()


@pytest.mark.parametrize("stop_again", [False, True])
async def test_fresh_assignment_after_stop_has_its_own_cancellation_lifetime(runtime, actor, stop_again):
    bot, root, parent, _, old_child = await assignment(runtime, actor)
    await finish(runtime, parent, "Accepted.")
    await runtime.database.stop(actor, root.session_id)
    fresh = await runtime.database.bot_execution.submit(
        actor, bot.id, NewMessage(prompt="A new assignment.", request_key="fresh"),
    )
    assert (await runtime.database.claim_next()).id == fresh.id
    prepared = await runtime.admission.prepare(fresh.id)
    prepared.scope.bot_coordinator_events = True
    await DelegationService(runtime.database).start(prepared.scope, "fresh-child", "New evidence.")
    next_child = await runtime.admission.prepare((await runtime.database.claim_next()).id)
    await finish(runtime, prepared, "New assignment accepted.")
    if stop_again:
        await runtime.database.stop(actor, fresh.session_id)
    await finish(runtime, old_child, "Old evidence.")
    await finish(runtime, next_child, "New evidence.")
    await BotCoordinatorEvents(runtime.database).dispatch(CoordinatorEventDispatch())
    assert len(await events(runtime, ADMITTED)) == (0 if stop_again else 1)
    assert len(await events(runtime, WITHHELD)) == (2 if stop_again else 1)


async def test_recycled_destination_is_fenced_after_coordinator_selection(runtime, actor, monkeypatch):
    bot, _, parent, _, child = await assignment(runtime, actor)
    await finish(runtime, parent, "Accepted.")
    await restart(runtime, actor, bot.id)
    await finish(runtime, child, "Evidence.")
    pump = BotCoordinatorEvents(runtime.database)
    await pump.reconcile((await events(runtime, WATCH))[0].id)
    pending, = await events(runtime, PENDING)
    coordinator = runtime.database.bot_execution.coordinator

    async def stop_at_selection(db, actor, bot, **kwargs):
        current = await coordinator(db, actor, bot, **kwargs)
        # Inject the competing Stop at the selection/fence seam. The failing
        # transaction rolls this fixture back; PostgreSQL contention is separate.
        await runtime.database._stop_in(db, current)
        return current

    monkeypatch.setattr(runtime.database.bot_execution, "coordinator", stop_at_selection)
    with pytest.raises(PermissionError):
        await pump.admit(pending.id)
    assert not await events(runtime, ADMITTED)
    async with runtime.database.sessions() as db:
        assert await db.scalar(select(BotInputReceipt.id).where(BotInputReceipt.source == "agent")) is None


async def test_bad_watch_does_not_block_later_watch_or_pending_input(runtime, actor, monkeypatch):
    _, _, parent, _, child = await assignment(runtime, actor)
    await finish(runtime, parent, "Accepted.")
    await finish(runtime, child, "First outcome.")
    first = (await events(runtime, WATCH))[0].id
    _, _, other_parent, _, other_child = await assignment(runtime, await person(runtime, "other"))
    await finish(runtime, other_parent, "Accepted.")
    await finish(runtime, other_child, "Healthy outcome.")
    pump = BotCoordinatorEvents(runtime.database)
    reconcile = pump.reconcile

    async def bad_first(identity):
        if identity == first:
            raise ValueError("Invalid saved watch")
        await reconcile(identity)

    monkeypatch.setattr(pump, "reconcile", bad_first)
    await pump.dispatch(CoordinatorEventDispatch())
    admitted, = await events(runtime, ADMITTED)
    assert "Healthy outcome." in runtime.security.unseal(admitted.content).decode()


async def test_cancelled_watch_scan_yields_to_pending_inputs_on_next_pass(runtime, actor, monkeypatch):
    _, _, parent, _, child = await assignment(runtime, actor)
    await finish(runtime, parent, "Accepted.")
    await finish(runtime, child, "Slow outcome.")
    _, _, other_parent, _, other_child = await assignment(runtime, await person(runtime, "other"))
    await finish(runtime, other_parent, "Accepted.")
    await AgentMessages(runtime.database).send(
        other_child.scope, "ready", "parent", "Healthy progress.", other_child.scope.turn_id,
    )
    entered = asyncio.Event()

    async def blocked(identity):
        entered.set()
        await asyncio.Event().wait()

    pump = BotCoordinatorEvents(runtime.database)
    monkeypatch.setattr(pump, "reconcile", blocked)
    state = CoordinatorEventDispatch()
    task = asyncio.create_task(pump.dispatch(state))
    await asyncio.wait_for(entered.wait(), 5)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    await asyncio.wait_for(pump.dispatch(state), 5)
    admitted, = await events(runtime, ADMITTED)
    assert "Healthy progress." in runtime.security.unseal(admitted.content).decode()


async def test_configuration_round_revisits_old_failure_despite_continuous_arrivals(runtime, actor, monkeypatch):
    _, root, _, _, _ = await assignment(runtime, actor)

    async def add():
        async with runtime.database.sessions.begin() as db:
            event = Event(
                session_id=root.session_id, turn_id=root.id, kind="bot_private_peer.pending",
                identity=new_id(), content=runtime.security.seal("{}"),
            )
            db.add(event)
            await db.flush()
            db.add(BotPrivatePeerPending(event_id=event.id))
            return event.id

    first, second = await add(), await add()
    seen = []

    async def apply(identity):
        seen.append(identity)
        await add()
        if identity == first:
            raise ValueError("Temporarily unavailable")
        async with runtime.database.sessions.begin() as db:
            await db.execute(delete(BotPrivatePeerPending).where(BotPrivatePeerPending.event_id == identity))

    monkeypatch.setattr(runtime.database.bot_peers.private, "apply", apply)
    dispatch = BotConfigurationDispatch()
    for _ in range(4):
        await dispatch.dispatch(runtime.database, limit=1)
    assert seen == [first, second, first]


async def recycled_coordinator(runtime, actor, bot):
    root, original, child = await slack_assignment(runtime, bot)
    await restart(runtime, actor, bot.bot_id)
    await finish(runtime, child, "Release evidence.")
    await BotCoordinatorEvents(runtime.database).dispatch(CoordinatorEventDispatch())
    turn = await runtime.database.claim_next()
    assert turn.session_id != root.session_id
    prepared = await runtime.admission.prepare(turn.id)
    return turn, prepared, original


@pytest.mark.parametrize("mode", ["question", "approval", "detached"])
async def test_recycled_coordinator_can_answer_in_original_thread(runtime, actor, shared_bot, slack_sdk, mode):
    turn, prepared, original = await recycled_coordinator(runtime, actor, shared_bot)
    prepared.scope.bot_coordinator_events = True
    prepared.scope.bot_clarifications = mode == "detached"
    call = ToolCallPart("account_create_issue", {"title": "Release"}, tool_call_id="decision") if mode == "approval" else (
        ToolCallPart("ask_user_question", {"questions": [
            {"header": "Color", "question": "Choose a color.", "options": [{"label": "Blue"}, {"label": "Green"}]},
        ]}, tool_call_id="decision")
    )
    pending = DeferredToolRequests(
        approvals=[call] if mode == "approval" else [],
        calls=[] if mode == "approval" else [call],
    )
    await runtime.database.save_result(
        prepared.scope, conversation=ConversationTypeAdapter.dump_json(Conversation(
            conversation_id=prepared.scope.conversation_id, deferred_tool_requests=pending,
        )).decode(), output="", workspace=None, usage={}, deferred=True,
    )
    await runtime.database.settle(turn.id)
    await deliveries(runtime)
    command = f"approve {turn.id} decision" if mode == "approval" else f"answer {turn.id} Blue"
    assert await send(runtime, shared_bot, control(command, index=2, thread_ts="1795800000.000001")) is None
    async with runtime.database.sessions() as db:
        assert (await db.get(Turn, turn.id)).status == "waiting"
    resumed = await send(runtime, shared_bot, control(command, index=3))
    assert resumed is not None
    assert (await runtime.database.claim_next()).id == resumed.id
    continuation = await runtime.admission.prepare(resumed.id)
    assert continuation.scope.bot.slack == original.scope.bot.slack
    await finish(runtime, continuation, "Finished in the original thread.")
    await deliveries(runtime)
    matches = [item for item in slack_sdk.messages if "Finished in the original thread." in item["text"]]
    assert len(matches) == 1
    assert (matches[0]["channel"], matches[0]["thread_ts"]) == ("CPUBLIC1", "1795900000.000001")


async def test_recycled_coordinator_exact_status_and_stop(runtime, actor, shared_bot, slack_sdk):
    turn, _, _ = await recycled_coordinator(runtime, actor, shared_bot)
    await send(runtime, shared_bot, control(f"status {turn.id}", index=2))
    await deliveries(runtime)
    assert any(f"Task {turn.id}: running." in item["text"] for item in slack_sdk.messages)
    await send(runtime, shared_bot, control(f"stop {turn.id}", index=3))
    async with runtime.database.sessions() as db:
        assert (await db.get(Turn, turn.id)).status == "stopped"
    await deliveries(runtime)
    assert any("Stop requested" in item["text"] for item in slack_sdk.messages)


async def continuation_promise(runtime, actor, source):
    if source == "agent":
        bot, _, parent, _, child = await assignment(runtime, actor)
        await finish(runtime, parent, "Accepted.")
        await finish(runtime, child, "CHILD_EVIDENCE_NOT_HUMAN_AUTHORIZATION")
        await BotCoordinatorEvents(runtime.database).dispatch(CoordinatorEventDispatch())
        turn = await runtime.database.claim_next()
        prepared = await runtime.admission.prepare(turn.id)
        original_prompt = "Investigate the release."
    else:
        bot, original, _, pending = await question(runtime, actor)
        turn = await runtime.database.resume(
            actor, original.session_id, original.id, "answer", text_results(pending, "Blue"),
        )
        assert (await runtime.database.claim_next()).id == turn.id
        prepared = await runtime.admission.prepare(turn.id)
        original_prompt = "Choose a color."
    _, _, _, _, promise = await commitment(runtime, actor, bot=bot, scope=prepared.scope)
    await finish(runtime, prepared, "The commitment is saved.")
    return promise, prepared, original_prompt


@pytest.mark.parametrize("source", ["agent", "answer"])
async def test_continuation_promise_wakes_once_with_verified_original_request(runtime, actor, source):
    promise, prepared, original_prompt = await continuation_promise(runtime, actor, source)
    service = runtime.database.bot_promises
    due = datetime.fromisoformat(promise.due_at)
    await asyncio.gather(*(service.wakes.step(promise.id, due) for _ in range(2)))
    turn = await wake_turn(runtime, promise)
    assert turn is not None
    text = runtime.security.unseal(turn.prompt).decode()
    payload = json.loads(text[text.index("\n") + 1:])
    assert payload["original_task"] == {"source": "web", "text": original_prompt, "truncated": False}
    assert "CHILD_EVIDENCE_NOT_HUMAN_AUTHORIZATION" not in text
    assert (await runtime.database.claim_next()).id == turn.id
    context = await runtime.admission.prepare(turn.id)
    assert context.scope.bot.resources == prepared.scope.bot.resources
    assert context.scope.bot.sender_auth_version == prepared.scope.bot.sender_auth_version
    async with runtime.database.sessions() as db:
        assert len(list(await db.scalars(select(BotPromiseWake).where(
            BotPromiseWake.promise_id == promise.id,
        )))) == 1


@pytest.mark.parametrize("source", ["agent", "answer"])
async def test_continuation_promise_rejects_corrupted_ancestry(runtime, actor, source):
    promise, prepared, _ = await continuation_promise(runtime, actor, source)
    async with runtime.database.sessions.begin() as db:
        receipt = await db.get(BotInputReceipt, prepared.scope.bot.input_id)
        receipt.parent_turn_id = prepared.scope.turn_id
    service = runtime.database.bot_promises
    await service.wakes.step(promise.id, datetime.fromisoformat(promise.due_at))
    async with runtime.database.sessions() as db:
        wake, = list(await db.scalars(select(BotPromiseWake).where(BotPromiseWake.promise_id == promise.id)))
        assert wake.status == "blocked" and wake.turn_id is None
        assert (await db.get(BotPromise, promise.id)).last_wake_status == "blocked"

"""Signed Slack controls over detached questions; SDK fixture, not live Slack proof."""

import json

import pytest
from fastapi import HTTPException
from pydantic_ai import Conversation, ConversationTypeAdapter, DeferredToolRequests
from pydantic_ai.messages import ToolCallPart
from sqlalchemy import select, update
from test_bot_execution import share
from test_bot_shared_coordinator import shared_bot
from test_bot_slack_controls import control, deliveries
from test_bot_slack_events import signed
from test_bot_slack_inputs import bot_slack, intake, message, send, slack_sdk
from test_bot_slack_runtime import unthrottle
from test_bots import person
from test_delegated_sessions import finish
from test_product_slack_controls import repeated_answers, repeated_questions

from moyai.bot_clarifications import CANCELLED, BotClarifications
from moyai.bot_slack_events import BotSlackEvents
from moyai.bot_slack_runtime import BotSlackRuntime
from moyai.models import Event, Message, MessageSource, Session, SlackInbox, Turn, User

__all__ = ["bot_slack", "shared_bot", "slack_sdk"]


async def waiting(runtime, bot, *, pending=None):
    turn = await send(runtime, bot, message())
    await runtime.database.claim_next()
    prepared = await runtime.admission.prepare(turn.id)
    prepared.scope.bot_coordinator_events = prepared.scope.bot_clarifications = True
    pending = pending or DeferredToolRequests(calls=[ToolCallPart("ask_user_question", {"questions": [
        {"header": "Color", "question": "Which color?", "options": [{"label": "Red"}, {"label": "Blue"}]},
    ]}, tool_call_id="ask-color")])
    await runtime.database.save_result(
        prepared.scope, output="", workspace=None, usage={}, deferred=True,
        conversation=ConversationTypeAdapter.dump_json(Conversation(deferred_tool_requests=pending)).decode(),
    )
    await deliveries(runtime)
    return turn, prepared


async def test_slack_answer_keeps_original_route_and_signed_message_source(runtime, shared_bot, slack_sdk):
    original, prepared = await waiting(runtime, shared_bot)
    assert len([row for row in slack_sdk.messages if "Which color?" in row["text"]]) == 1
    unrelated = await send(runtime, shared_bot, message(
        kind="message", channel="DIRECT01", stamp="1795900002.000001", event_id="EvOTHER",
    ))
    await runtime.database.claim_next()
    other = await runtime.admission.prepare(unrelated.id)
    answer = await send(runtime, shared_bot, control(f"answer {original.id} Blue", index=3))
    assert answer is not None and answer.deferred_results is None
    async with runtime.database.sessions() as db:
        assert (await db.get(Session, original.session_id)).active_turn == unrelated.id
        message_row = await db.scalar(select(Message).where(Message.turn_id == answer.id))
        source = await db.get(MessageSource, message_row.identity)
        assert source.kind == "slack" and not source.mirror
        assert f"answer {original.id} Blue" in runtime.security.unseal(message_row.content).decode()
    await finish(runtime, other, "Separate conversation answered.")
    await runtime.database.claim_next()
    context = await runtime.admission.prepare(answer.id)
    assert context.scope.bot.slack == prepared.scope.bot.slack
    await finish(runtime, context, "Used Blue for the original question.")
    await deliveries(runtime)
    matches = [row for row in slack_sdk.messages if "Used Blue for the original question." in row["text"]]
    assert len(matches) == 1
    assert (matches[0]["channel"], matches[0]["thread_ts"]) == ("CPUBLIC1", "1795900000.000001")


async def test_slack_exact_question_stop_keeps_the_current_task_running(runtime, shared_bot, slack_sdk):
    original, _ = await waiting(runtime, shared_bot)
    unrelated = await send(runtime, shared_bot, message(
        kind="message", channel="DIRECT01", stamp="1795900002.000001", event_id="EvOTHER",
    ))
    await runtime.database.claim_next()
    await runtime.admission.prepare(unrelated.id)
    await send(runtime, shared_bot, control(f"stop {original.id}", index=3))
    async with runtime.database.sessions() as db:
        assert (await db.get(Session, original.session_id)).active_turn == unrelated.id
        assert (await db.get(Turn, unrelated.id)).status == "running"
        item = await BotClarifications(runtime.database).item(db, original.id)
        assert item is not None and item.kind == CANCELLED
    await deliveries(runtime)
    assert any("Cancelled the pending question" in row["text"] for row in slack_sdk.messages)
    with pytest.raises(HTTPException, match="no longer waiting"):
        await send(runtime, shared_bot, control(f"answer {original.id} Blue", index=4))


@pytest.mark.parametrize("cancelled", [False, True])
async def test_runtime_rejects_exact_old_question_without_borrowing_new_requester(
    runtime, actor, shared_bot, slack_sdk, cancelled,
):
    member = await person(runtime)
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(User).where(User.id == member.id).values(slack_user_id="UMEMBER1"))
    await share(runtime, actor, await runtime.database.bots.read(actor, shared_bot.bot_id), member)
    original, _ = await waiting(runtime, shared_bot)
    newer = await send(runtime, shared_bot, control("A separate request.", index=2, user="UMEMBER1"))
    assert (await runtime.database.claim_next()).id == newer.id
    await runtime.admission.prepare(newer.id)
    if cancelled:
        await send(runtime, shared_bot, control(f"stop {original.id}", index=3))
    # A missing answer is invalid while pending; the complete answer is stale after cancellation.
    payload = control(f"answer {original.id}" + (" Blue" if cancelled else ""), index=4)
    key = await intake(runtime.database, shared_bot.bot_id, payload)
    service = BotSlackRuntime(runtime)
    await service.inputs()
    # A provider retry and a recreated pump must not duplicate the notice or model work.
    assert (await BotSlackEvents(runtime.database).receive(shared_bot.bot_id, *signed(payload))).accepted
    await unthrottle(runtime)
    await BotSlackRuntime(runtime).inputs()
    await service.outputs()
    await unthrottle(runtime)
    await service.outputs()
    async with runtime.database.sessions() as db:
        receipt, = list(await db.scalars(select(Event).where(Event.kind == "bot_slack_rejected")))
        assert (receipt.turn_id, receipt.session_id) == (original.id, original.session_id)
        assert (await db.get(SlackInbox, key)).status == "bot_rejected"
        assert (await db.get(Session, original.session_id)).active_turn == newer.id
        assert (await db.get(Turn, newer.id)).status == "running"
        assert len(list(await db.scalars(select(Turn)))) == 2
    notices = [row for row in slack_sdk.messages if "couldn't apply" in row["text"]]
    assert len(notices) == 1
    assert (notices[0]["channel"], notices[0]["thread_ts"]) == ("CPUBLIC1", "1795900000.000001")


async def test_runtime_call_keyed_answers_resume_once_and_return_to_original_thread(
    runtime, shared_bot, slack_sdk,
):
    original, prepared = await waiting(runtime, shared_bot, pending=repeated_questions())
    question = slack_sdk.messages[0]["text"]
    assert "ask-card" in question and "ask-badge" in question
    assert '"ask-card": {"Color":' in question
    assert "Which card color?" in question and "Which badge colors?" in question
    unrelated = await send(runtime, shared_bot, message(
        kind="message", channel="DIRECT01", stamp="1795900002.000001", event_id="EvOTHER",
    ))
    assert (await runtime.database.claim_next()).id == unrelated.id
    other = await runtime.admission.prepare(unrelated.id)
    payload = control(f"answer {original.id} {json.dumps(repeated_answers())}", index=3)
    key = await intake(runtime.database, shared_bot.bot_id, payload)
    service = BotSlackRuntime(runtime)
    await service.inputs()
    assert (await BotSlackEvents(runtime.database).receive(shared_bot.bot_id, *signed(payload))).accepted
    await unthrottle(runtime)
    await service.inputs()
    async with runtime.database.sessions() as db:
        assert (await db.get(SlackInbox, key)).status == "bot_controlled"
        assert (await db.get(Session, original.session_id)).active_turn == unrelated.id
        receipts = list(await db.scalars(select(Event).where(Event.kind == "bot_slack_control")))
        assert len(receipts) == 1
        saved = json.loads(runtime.security.unseal(receipts[0].content))
        assert saved["results"]["calls"] == {
            "ask-card": {"Color": ["Blue"]},
            "ask-badge": {"Color": ["Green", "Gold"], "Reason": ["Matches the launch."]},
        }
        assert saved["results"]["approvals"] == {}
        continuation = await db.get(Turn, saved["resumed_turn_id"])
        assert continuation is not None and continuation.status == "queued"
        assert len(list(await db.scalars(select(Turn)))) == 3
    # The transport sends at most one message per channel per output pass.
    await service.outputs()
    assert any("task is continuing" in row["text"] for row in slack_sdk.messages)
    await finish(runtime, other, "Separate conversation answered.")
    assert (await runtime.database.claim_next()).id == continuation.id
    context = await runtime.admission.prepare(continuation.id)
    assert context.scope.bot.slack == prepared.scope.bot.slack
    await finish(runtime, context, "Used the selected card and badge colors.")
    await service.outputs()
    results = [row for row in slack_sdk.messages if "Used the selected card and badge colors." in row["text"]]
    assert len(results) == 1
    assert (results[0]["channel"], results[0]["thread_ts"]) == ("CPUBLIC1", "1795900000.000001")


@pytest.mark.parametrize("answer", [
    {"wrong-card": {"Color": "Blue"}, "ask-badge": repeated_answers()["ask-badge"]},
    {**repeated_answers(), "extra-call": {"Color": "Blue"}},
    {**repeated_answers(), "approval-call": True},
    {**repeated_answers(), "ask-card": {"Color": "Blue", "extra": "answer"}},
    {**repeated_answers(), "ask-card": {"Color": ["Red", "Blue"]}},
    {"Color": "Blue", "Reason": "Brand"},
])
async def test_runtime_refuses_unmatched_question_results_without_resuming(
    runtime, shared_bot, slack_sdk, answer,
):
    original, _ = await waiting(runtime, shared_bot, pending=repeated_questions())
    payload = control(f"answer {original.id} {json.dumps(answer)}")
    key = await intake(runtime.database, shared_bot.bot_id, payload)
    service = BotSlackRuntime(runtime)
    await service.inputs()
    assert (await BotSlackEvents(runtime.database).receive(shared_bot.bot_id, *signed(payload))).accepted
    await unthrottle(runtime)
    await service.inputs()
    await service.outputs()
    async with runtime.database.sessions() as db:
        assert (await db.get(SlackInbox, key)).status == "bot_rejected"
        assert (await db.get(Turn, original.id)).status == "waiting"
        assert len(list(await db.scalars(select(Turn)))) == 1
        assert not list(await db.scalars(select(Event).where(Event.kind.in_(["bot_slack_control", "bot_slack_replies"]))))
        receipt, = list(await db.scalars(select(Event).where(Event.kind == "bot_slack_rejected")))
        assert receipt.turn_id == original.id
    notices = [row for row in slack_sdk.messages if "couldn't apply" in row["text"]]
    assert len(notices) == 1
    assert (notices[0]["channel"], notices[0]["thread_ts"]) == ("CPUBLIC1", "1795900000.000001")


@pytest.mark.parametrize("target", ["unknown", "other-requester", "other-thread", "revoked"])
async def test_runtime_rejection_does_not_disclose_an_unauthorized_target(
    runtime, actor, shared_bot, slack_sdk, target,
):
    member = await person(runtime)
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(User).where(User.id == member.id).values(slack_user_id="UMEMBER1"))
    await share(runtime, actor, await runtime.database.bots.read(actor, shared_bot.bot_id), member)
    original, _ = await waiting(runtime, shared_bot)
    options = {}
    turn_count = 1
    if target == "other-requester":
        options["user"] = "UMEMBER1"
    elif target == "other-thread":
        await send(runtime, shared_bot, message(stamp="1795900002.000001", event_id="EvOTHERTHREAD"))
        options["root"] = "1795900002.000001"
        turn_count = 2
    elif target == "revoked":
        async with runtime.database.sessions.begin() as db:
            await db.execute(update(User).where(User.id == actor.id).values(auth_version=User.auth_version + 1))
    payload = message(
        kind="message", root=options.pop("root", "1795900000.000001"),
        stamp="1795900003.000001", event_id="EvDENIED",
        text=f"answer {'unknown' if target == 'unknown' else original.id} {{}}", **options,
    )
    key = await intake(runtime.database, shared_bot.bot_id, payload)
    service = BotSlackRuntime(runtime)
    await service.inputs()
    await service.outputs()
    async with runtime.database.sessions() as db:
        assert (await db.get(SlackInbox, key)).status == "bot_rejected"
        assert len(list(await db.scalars(select(Turn)))) == turn_count
        assert not list(await db.scalars(select(Event).where(Event.kind.in_(["bot_slack_rejected", "bot_slack_control"]))))
    assert not any("couldn't apply" in row["text"] for row in slack_sdk.messages)

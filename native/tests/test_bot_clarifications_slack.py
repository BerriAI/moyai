"""Signed Slack controls over detached questions; SDK fixture, not live Slack proof."""

import pytest
from fastapi import HTTPException
from pydantic_ai import Conversation, ConversationTypeAdapter, DeferredToolRequests
from pydantic_ai.messages import ToolCallPart
from sqlalchemy import select
from test_bot_shared_coordinator import shared_bot
from test_bot_slack_controls import control, deliveries
from test_bot_slack_inputs import bot_slack, message, send, slack_sdk
from test_delegated_sessions import finish

from moyai.bot_clarifications import CANCELLED, BotClarifications
from moyai.models import Message, MessageSource, Session, Turn

__all__ = ["bot_slack", "shared_bot", "slack_sdk"]


async def waiting(runtime, bot):
    turn = await send(runtime, bot, message())
    await runtime.database.claim_next()
    prepared = await runtime.admission.prepare(turn.id)
    prepared.scope.bot_coordinator_events = prepared.scope.bot_clarifications = True
    pending = DeferredToolRequests(calls=[ToolCallPart("ask_user_question", {"questions": [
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

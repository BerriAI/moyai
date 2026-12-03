"""Source/consent and single-owner question delivery; SDK fixtures are not live Slack proof."""

import pytest
from pydantic_ai import Conversation, ConversationTypeAdapter, DeferredToolRequests
from pydantic_ai.messages import ToolCallPart
from sqlalchemy import select
from test_bot_coordinator_events import events
from test_bot_shared_coordinator import shared_bot
from test_bot_slack_controls import control, deliveries
from test_bot_slack_inputs import bot_slack, message, send, slack_sdk
from test_delegated_sessions import finish

from moyai.bot_contracts import BotControl
from moyai.bot_coordinator_events import ADMITTED, WITHHELD, BotCoordinatorEvents, CoordinatorEventDispatch
from moyai.bot_execution_models import BotInputReceipt
from moyai.bot_slack_contracts import BotSlackChannelSelection
from moyai.bot_slack_models import BotSlackTurnSource
from moyai.delegation import DelegationService
from moyai.models import Turn

__all__ = ["bot_slack", "shared_bot", "slack_sdk"]


async def slack_assignment(runtime, bot):
    root = await send(runtime, bot, message())
    await runtime.database.claim_next()
    prepared = await runtime.admission.prepare(root.id)
    prepared.scope.bot_coordinator_events = prepared.scope.agent_messages = True
    await DelegationService(runtime.database).start(prepared.scope, "child", "Inspect the release.")
    turn = await runtime.database.claim_next()
    child = await runtime.admission.prepare(turn.id)
    await finish(runtime, prepared, "Accepted.")
    return root, prepared, child


@pytest.mark.parametrize("recycle", [False, True])
async def test_delayed_result_uses_original_thread_after_other_input_and_recycle(
    runtime, actor, shared_bot, slack_sdk, recycle,
):
    root, original, child = await slack_assignment(runtime, shared_bot)
    await deliveries(runtime)
    if recycle:
        bot = await runtime.database.bots.read(actor, shared_bot.bot_id)
        await runtime.database.bots.control(actor, bot.id, BotControl(revision=bot.revision, action="restart"))
    unrelated = await send(runtime, shared_bot, message(
        kind="message", channel="DIRECT01", stamp="1795900002.000001", event_id="EvOTHER",
    ))
    await runtime.database.claim_next()
    await finish(runtime, await runtime.admission.prepare(unrelated.id), "Other thread answer.")
    await deliveries(runtime)
    await finish(runtime, child, "Release complete.")
    await BotCoordinatorEvents(runtime.database).dispatch(CoordinatorEventDispatch())
    result = await runtime.database.claim_next()
    prepared = await runtime.admission.prepare(result.id)
    assert prepared.scope.bot.slack == original.scope.bot.slack
    assert prepared.scope.bot.slack.destination_acceptance == original.scope.bot.slack.destination_acceptance
    assert (result.session_id != root.session_id) == recycle
    await finish(runtime, prepared, "Original release complete.")
    await deliveries(runtime)
    matches = [row for row in slack_sdk.messages if "Original release complete." in row["text"]]
    assert len(matches) == 1
    assert (matches[0]["channel"], matches[0]["thread_ts"]) == ("CPUBLIC1", "1795900000.000001")


async def test_blocking_question_is_delivered_once_and_resumed_result_is_new_revision(
    runtime, shared_bot, slack_sdk,
):
    _, _, child = await slack_assignment(runtime, shared_bot)
    pending = DeferredToolRequests(calls=[ToolCallPart("ask_user_question", {"questions": [
        {"header": "Color", "question": "Which color?", "options": [{"label": "Red"}, {"label": "Blue"}]},
    ]}, tool_call_id="ask-color")])
    await runtime.database.save_result(
        child.scope, output="", workspace=None, usage={}, deferred=True,
        conversation=ConversationTypeAdapter.dump_json(Conversation(deferred_tool_requests=pending)).decode(),
    )
    await runtime.database.settle(child.scope.turn_id)
    await deliveries(runtime)
    assert len([row for row in slack_sdk.messages if "Which color?" in row["text"]]) == 1
    pump = BotCoordinatorEvents(runtime.database)
    await pump.dispatch(CoordinatorEventDispatch())
    notification = await runtime.database.claim_next()
    prepared = await runtime.admission.prepare(notification.id)
    assert "application owns delivery" in prepared.prompt
    async with runtime.database.sessions() as db:
        assert await db.get(BotSlackTurnSource, notification.id) is None
    await finish(runtime, prepared, "The child needs your choice.")
    await deliveries(runtime)
    assert len([row for row in slack_sdk.messages if "Which color?" in row["text"]]) == 1
    assert not any("The child needs your choice." in row["text"] for row in slack_sdk.messages)
    resumed = await send(runtime, shared_bot, control(f"answer {child.scope.turn_id} Blue"))
    assert resumed is not None
    await runtime.database.claim_next()
    await finish(runtime, await runtime.admission.prepare(resumed.id), "Used Blue.")
    await pump.dispatch(CoordinatorEventDispatch())
    result = await runtime.database.claim_next()
    await finish(runtime, await runtime.admission.prepare(result.id), "Completed with Blue.")
    await deliveries(runtime)
    assert len([row for row in slack_sdk.messages if "Completed with Blue." in row["text"]]) == 1
    assert len(await events(runtime, ADMITTED)) == 2


async def test_revoked_destination_never_falls_back_to_another_thread(runtime, actor, shared_bot, slack_sdk):
    _, _, child = await slack_assignment(runtime, shared_bot)
    await finish(runtime, child, "Retained evidence.")
    current = await runtime.database.bot_slack.view(actor, shared_bot.bot_id)
    await runtime.database.bot_slack.select_channels(actor, shared_bot.bot_id, BotSlackChannelSelection(
        revision=current.revision, channel_ids=[], acknowledge_channel_readers=True,
    ))
    await BotCoordinatorEvents(runtime.database).dispatch(CoordinatorEventDispatch())
    assert len(await events(runtime, WITHHELD)) == 1
    async with runtime.database.sessions() as db:
        assert not list(await db.scalars(select(BotInputReceipt).where(BotInputReceipt.source == "agent")))
        assert (await db.get(Turn, child.scope.turn_id)).result_accepted
    await deliveries(runtime)
    assert not any("Retained evidence." in row["text"] for row in slack_sdk.messages)

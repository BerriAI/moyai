"""Shared native queue and source routing. Actual model/UI proof is separate."""

import asyncio
import json

import pytest
import pytest_asyncio
from fastapi import HTTPException
from pydantic_ai import Conversation, ConversationTypeAdapter
from pydantic_ai.messages import ModelResponse, TextPart
from sqlalchemy import delete, func, select, update
from test_bot_execution import authorize
from test_bot_resources import access, connection
from test_bot_slack_controls import control, deliveries, waiting
from test_bot_slack_inputs import bot_slack, intake, message, send, slack_sdk
from test_bots import create
from test_delegated_sessions import finish

from moyai.bot_contracts import BotConnectionRevoke, BotControl
from moyai.bot_execution_models import BotInputReceipt, BotSession, BotTurnAuthority
from moyai.bot_instructions import BotInstructions
from moyai.bot_models import BotSharedCoordinator
from moyai.bot_slack_delivery import BotSlackDelivery
from moyai.bot_slack_models import BotSlackSubscription, BotSlackThread, BotSlackTurnRoute
from moyai.contracts import NewMessage
from moyai.delegation import DelegationService
from moyai.models import Delivery, Session, Turn

__all__ = ["bot_slack", "slack_sdk"]


@pytest_asyncio.fixture
async def shared_bot(runtime, bot_slack):
    # The imported fixture covers legacy bots; choose new-bot policy before input.
    async with runtime.database.sessions.begin() as db:
        db.add(BotSharedCoordinator(bot_id=bot_slack.bot_id))
    return bot_slack


async def complete(runtime, turn, text):
    assert (await runtime.database.claim_next()).id == turn.id
    prepared = await runtime.admission.prepare(turn.id)
    conversation = Conversation(
        conversation_id=prepared.scope.conversation_id,
        messages=[ModelResponse(parts=[TextPart(text)])],
    )
    assert await runtime.database.save_result(
        prepared.scope, conversation=ConversationTypeAdapter.dump_json(conversation).decode(),
        output=text, workspace=None, usage={},
    )
    await runtime.database.settle(turn.id)
    return prepared


async def test_web_slack_and_account_changes_reuse_one_context_with_source_bound_grants(runtime, actor, shared_bot):
    bot_id = shared_bot.bot_id
    account = await connection(runtime, actor)
    grant = await runtime.database.bot_resources.add(actor, bot_id, access(account, revision=shared_bot.revision))
    web = await runtime.database.bot_execution.submit(actor, bot_id, NewMessage(prompt="Web note", request_key="web"))
    first = await complete(runtime, web, "Synthetic web context.")
    workspace = {"provider": "local", "id": "isolated-test-computer"}
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(Session).where(Session.id == web.session_id).values(
            workspace=json.dumps(workspace), workspace_scope=first.scope.workspace_key,
        ))
    slack = await send(runtime, shared_bot, message())
    assert slack.session_id == web.session_id
    assert (await runtime.database.claim_next()).id == slack.id
    second = await runtime.admission.prepare(slack.id)
    assert second.scope.conversation_id == first.scope.conversation_id
    assert second.scope.workspace_key == first.scope.workspace_key
    assert second.workspace == workspace
    assert "Synthetic web context." in second.conversation
    assert second.scope.grants == []  # Web-only accounts are still unavailable.
    assert second.scope.bot.audience.startswith("slack:")
    assert second.scope.bot.session_audience == "web"
    assert '"source": "slack"' in second.prompt and '"thread_ts": "1795900000.000001"' in second.prompt
    instructions = json.loads(await BotInstructions(runtime.database).load(second.scope))
    assert instructions["request"]["slack"]["thread_ts"] == "1795900000.000001"
    await finish(runtime, second, "Slack context.")
    await runtime.database.bot_resources.revoke(actor, bot_id, grant.id, BotConnectionRevoke(revision=grant.revision))
    with pytest.raises(PermissionError):
        await authorize(runtime, web)
    next_web = await runtime.database.bot_execution.submit(
        actor, bot_id, NewMessage(prompt="Recall", request_key="recall"),
    )
    assert (await runtime.database.claim_next()).id == next_web.id
    third = await runtime.admission.prepare(next_web.id)
    assert third.scope.grants == []
    assert third.workspace == workspace
    assert third.scope.conversation_id == first.scope.conversation_id
    assert third.conversation is not None
    async with runtime.database.sessions() as db:
        assert await db.scalar(select(func.count()).select_from(BotSlackThread)) == 0
        assert await db.scalar(select(func.count()).select_from(BotSlackSubscription)) == 1
        assert await db.scalar(select(func.count()).select_from(BotSession)) == 1


async def test_concurrent_ingress_and_retries_queue_once_without_cross_source_broadcast(runtime, actor, shared_bot, slack_sdk):
    payloads = [
        message(),
        message(kind="message", channel="DIRECT01", stamp="1795900001.000001", event_id="EvDM"),
    ]
    inboxes = [await intake(runtime.database, shared_bot.bot_id, payload) for payload in payloads]
    turns = await asyncio.gather(
        runtime.database.bot_execution.submit(actor, shared_bot.bot_id, NewMessage(prompt="Web", request_key="web")),
        *(runtime.database.bot_slack_inputs.admit(inbox) for inbox in [*inboxes, *inboxes]),
    )
    assert len({turn.id for turn in turns}) == 3
    assert len({turn.session_id for turn in turns}) == 1
    for _ in range(3):
        turn = await runtime.database.claim_next()
        assert turn is not None
        assert await runtime.database.claim_next() is None
        prepared = await runtime.admission.prepare(turn.id)
        await finish(runtime, prepared, "Result " + turn.id)
    await deliveries(runtime)
    assert len(slack_sdk.messages) == 2
    assert {(item["channel"], item["thread_ts"]) for item in slack_sdk.messages} == {
        ("CPUBLIC1", "1795900000.000001"), ("DIRECT01", "1795900001.000001"),
    }
    async with runtime.database.sessions() as db:
        assert await db.scalar(select(func.count()).select_from(BotInputReceipt)) == 3
        assert await db.scalar(select(func.count()).select_from(BotSlackTurnRoute)) == 2


async def test_default_status_stays_in_source_and_stop_cannot_cancel_queued_web_work(runtime, actor, shared_bot, slack_sdk):
    slack = await send(runtime, shared_bot, message())
    assert (await runtime.database.claim_next()).id == slack.id
    prepared = await runtime.admission.prepare(slack.id)
    web = await runtime.database.bot_execution.submit(
        actor, shared_bot.bot_id, NewMessage(prompt="Separate web task", request_key="web"),
    )
    await send(runtime, shared_bot, control("status"))
    await deliveries(runtime)
    assert f"Task {slack.id}: running" in slack_sdk.messages[-1]["text"]
    with pytest.raises(HTTPException, match="another pending task"):
        await send(runtime, shared_bot, control("stop", 2))
    with pytest.raises(PermissionError):
        await send(runtime, shared_bot, control(f"stop {web.id}", 3))
    await finish(runtime, prepared, "Finished Slack.")
    assert (await runtime.database.claim_next()).id == web.id
    await send(runtime, shared_bot, control("status", 4))
    await deliveries(runtime)
    assert any(f"Task {slack.id}: completed" in item["text"] for item in slack_sdk.messages)
    async with runtime.database.sessions() as db:
        assert (await db.get(Session, web.session_id)).active_turn == web.id


async def test_approval_resume_keeps_shared_context_and_original_thread(runtime, actor, shared_bot, slack_sdk):
    turn, prepared = await waiting(runtime, shared_bot)
    await deliveries(runtime)
    resumed = await send(runtime, shared_bot, control(f"answer {turn.id} Blue"))
    assert resumed.session_id == turn.session_id
    assert (await runtime.database.claim_next()).id == resumed.id
    context = await runtime.admission.prepare(resumed.id)
    assert context.scope.conversation_id == prepared.scope.conversation_id
    assert context.scope.bot.slack == prepared.scope.bot.slack
    await finish(runtime, context, "Blue accepted.")
    await deliveries(runtime)
    assert all(item["thread_ts"] == "1795900000.000001" for item in slack_sdk.messages)


async def test_child_keeps_original_root_after_restart_without_retargeting_its_decisions(runtime, actor, shared_bot):
    turn = await send(runtime, shared_bot, message())
    assert (await runtime.database.claim_next()).id == turn.id
    prepared = await runtime.admission.prepare(turn.id)
    await DelegationService(runtime.database).start(prepared.scope, "child", "Inspect a bounded item.")
    child_turn = await runtime.database.claim_next()
    child = await runtime.admission.prepare(child_turn.id)
    assert child.scope.bot.slack.session_id == turn.session_id
    assert child.scope.bot.audience == prepared.scope.bot.audience
    async with runtime.database.sessions() as db:
        link = await db.get(BotSession, child_turn.session_id)
        assert link.audience == "web"
        await runtime.database.bot_execution.require_child(db, link)
    await finish(runtime, prepared, "Delegated.")
    bot = await runtime.database.bots.read(actor, shared_bot.bot_id)
    await runtime.database.bots.control(actor, bot.id, BotControl(revision=bot.revision, action="restart"))
    replacement = await runtime.database.bot_execution.open(actor, bot.id)
    assert replacement.id != turn.session_id
    await runtime.database.authorize_scope(child.scope)
    async with runtime.database.sessions() as db:
        assert await runtime.database.bot_slack_inputs.root_session_id(db, child.scope.bot) == turn.session_id
    await finish(runtime, child, "Child done.")
    await BotSlackDelivery(runtime).stage()
    async with runtime.database.sessions() as db:
        assert not await db.scalar(select(Delivery.id).where(Delivery.turn_id == child_turn.id))


@pytest.mark.parametrize("legacy", [False, True])
async def test_policy_is_frozen_and_cannot_be_reclassified(runtime, actor, shared_bot, legacy):
    if legacy:
        async with runtime.database.sessions.begin() as db:
            await db.execute(delete(BotSharedCoordinator).where(BotSharedCoordinator.bot_id == shared_bot.bot_id))
    turn = await send(runtime, shared_bot, message())
    authority, _ = await authorize(runtime, turn)
    assert authority.conversation_scope == ("audience" if legacy else "bot")
    if legacy:
        async with runtime.database.sessions.begin() as db:
            binding = await db.get(BotTurnAuthority, turn.id)
            value = json.loads(runtime.security.unseal(binding.authority))
            del value["conversation_scope"]
            value["slack"].pop("session_id")
            binding.authority = runtime.security.seal(value)
        assert (await authorize(runtime, turn))[0] == authority
    async with runtime.database.sessions.begin() as db:
        if legacy:
            db.add(BotSharedCoordinator(bot_id=shared_bot.bot_id))
        else:
            await db.execute(delete(BotSharedCoordinator).where(BotSharedCoordinator.bot_id == shared_bot.bot_id))
    with pytest.raises(PermissionError, match="conversation scope changed"):
        await authorize(runtime, turn)


async def test_two_bots_never_reuse_each_others_context_or_computer(runtime, actor, shared_bot):
    first = await send(runtime, shared_bot, message())
    prepared = await complete(runtime, first, "First bot private context.")
    other = (await create(runtime, actor, key="calendar")).bot
    second = await runtime.database.bot_execution.submit(
        actor, other.id, NewMessage(prompt="Unrelated calendar", request_key="calendar"),
    )
    assert (await runtime.database.claim_next()).id == second.id
    other_prepared = await runtime.admission.prepare(second.id)
    assert prepared.scope.session_id != other_prepared.scope.session_id
    assert prepared.scope.workspace_key != other_prepared.scope.workspace_key
    assert prepared.scope.conversation_id != other_prepared.scope.conversation_id
    assert prepared.scope.memory_namespace != other_prepared.scope.memory_namespace
    assert other_prepared.conversation is None and other_prepared.workspace is None


async def test_shared_threads_cannot_control_each_other_even_in_the_same_session(runtime, shared_bot):
    first, _ = await waiting(runtime, shared_bot)
    second = await send(runtime, shared_bot, message(stamp="1795900001.000001", event_id="EvSECOND"))
    assert second.session_id == first.session_id
    with pytest.raises(PermissionError, match="original sender and thread"):
        await send(runtime, shared_bot, message(
            kind="message", root="1795900001.000001", stamp="1795900002.000001",
            event_id="EvFOREIGN", text=f"answer {first.id} Blue",
        ))
    async with runtime.database.sessions() as db:
        assert (await db.get(Turn, first.id)).status == "waiting"
        assert (await db.get(Turn, second.id)).status == "queued"

"""Signed controls through the real native admission/resume protocol."""

import asyncio
import json

import pytest
from fastapi import HTTPException
from pydantic_ai import Conversation, ConversationTypeAdapter, DeferredToolRequests
from pydantic_ai.messages import ToolCallPart
from sqlalchemy import select, update
from test_bot_execution import share
from test_bot_slack_inputs import bot_slack, intake, message, send, slack_sdk
from test_bots import person

from moyai.bot_contracts import BotControl
from moyai.bot_slack_controls import BotSlackControls, BotSlackResume
from moyai.bot_slack_delivery import BotSlackDelivery
from moyai.delegation import DelegationService
from moyai.models import Delivery, Event, Session, SlackInbox, Turn, User

__all__ = ["bot_slack", "slack_sdk"]


async def waiting(runtime, bot, *, questions=True, approvals=False):
    turn = await send(runtime, bot, message())
    assert (await runtime.database.claim_next()).id == turn.id
    prepared = await runtime.admission.prepare(turn.id)
    pending = DeferredToolRequests(
        calls=[ToolCallPart("ask_user_question", {"questions": [
            {"header": "Color", "question": "Which color?", "options": [{"label": "Red"}, {"label": "Blue"}]},
        ]}, tool_call_id="ask-color")] if questions else [],
        approvals=[ToolCallPart("account_create_issue", {"title": "Local verification"}, tool_call_id="create-issue")]
        if approvals else [],
    )
    assert await runtime.database.save_result(
        prepared.scope,
        conversation=ConversationTypeAdapter.dump_json(Conversation(deferred_tool_requests=pending)).decode(),
        output="", workspace=None, usage={}, deferred=True,
    )
    return turn, prepared


def control(text, index=1, **changes):
    return message(
        kind="message", root="1795900000.000001", text=text,
        stamp=f"17959000{index:02d}.000001", event_id=f"EvCONTROL{index}", **changes,
    )


async def deliveries(runtime):
    service = BotSlackDelivery(runtime)
    await service.stage()
    for row in await service.pending():
        await service.deliver(row)
    return service


async def test_question_reply_resumes_same_authority_and_stays_in_source_thread(runtime, actor, bot_slack, slack_sdk):
    turn, prepared = await waiting(runtime, bot_slack)
    await deliveries(runtime)
    assert "Which color?" in slack_sdk.messages[0]["text"]
    assert f"answer {turn.id}" in slack_sdk.messages[0]["text"]
    assert "Open session" not in slack_sdk.messages[0]["text"]
    assert "ask-color" not in slack_sdk.messages[0]["text"]
    resumed = await send(runtime, bot_slack, control(f"answer {turn.id} Blue"))
    assert resumed and resumed.actor_id == actor.id and resumed.session_id == turn.session_id
    assert (await runtime.database.claim_next()).id == resumed.id
    continuation = await runtime.admission.prepare(resumed.id)
    assert continuation.scope.bot.slack == prepared.scope.bot.slack
    assert continuation.scope.bot.resources == prepared.scope.bot.resources
    assert continuation.scope.memory_namespace == prepared.scope.memory_namespace
    await runtime.database.authorize_scope(continuation.scope)
    with pytest.raises(HTTPException) as denied:
        await runtime.database.session(actor, resumed.session_id)
    assert denied.value.status_code == 404
    await deliveries(runtime)
    assert "task is continuing" in slack_sdk.messages[-1]["text"]
    assert all(item["thread_ts"] == "1795900000.000001" for item in slack_sdk.messages)


@pytest.mark.parametrize("command,expected", [("approve", True), ("reject", False)])
async def test_exact_approval_uses_sdk_deferred_results(runtime, bot_slack, slack_sdk, command, expected):
    turn, _ = await waiting(runtime, bot_slack, questions=False, approvals=True)
    await deliveries(runtime)
    assert "account_create_issue" in slack_sdk.messages[0]["text"]
    assert f"approve {turn.id} create-issue" in slack_sdk.messages[0]["text"]
    resumed = await send(runtime, bot_slack, control(f"{command} {turn.id} create-issue"))
    results = json.loads(runtime.security.unseal(resumed.deferred_results))
    assert results["approvals"] == {"create-issue": expected}
    assert (await runtime.database.claim_next()).id == resumed.id
    await runtime.admission.prepare(resumed.id)


async def test_multiple_deferred_requests_save_partial_reply_and_resume_once(runtime, bot_slack):
    turn, _ = await waiting(runtime, bot_slack, approvals=True)
    answer = await intake(runtime.database, bot_slack.bot_id, control(f"answer {turn.id} Blue"))
    results = await asyncio.gather(*(runtime.database.bot_slack_inputs.admit(answer) for _ in range(3)))
    assert results == [None] * 3
    async with runtime.database.sessions() as db:
        assert (await db.get(Turn, turn.id)).status == "waiting"
    approval = await intake(runtime.database, bot_slack.bot_id, control(f"approve {turn.id} create-issue", 2))
    results = await asyncio.gather(*(runtime.database.bot_slack_inputs.admit(approval) for _ in range(3)))
    assert len({item.id for item in results}) == 1
    async with runtime.database.sessions() as db:
        assert len(list(await db.scalars(select(Turn)))) == 2
        assert len(list(await db.scalars(select(Event).where(Event.kind == "bot_slack_control")))) == 2
    assert set(json.loads(runtime.security.unseal(results[0].deferred_results))["calls"]) == {"ask-color"}


@pytest.mark.parametrize("command", ["answer bogus Blue", "approve bogus create-issue", "answer Blue"])
async def test_untargeted_or_stale_answers_never_resume_current_task(runtime, bot_slack, command):
    turn, _ = await waiting(runtime, bot_slack)
    with pytest.raises((PermissionError, HTTPException)):
        await send(runtime, bot_slack, control(command))
    async with runtime.database.sessions() as db:
        assert (await db.get(Turn, turn.id)).status == "waiting"
        assert len(list(await db.scalars(select(Turn)))) == 1


@pytest.mark.parametrize("command", ["answer", "approve", "reject", "stop", "status"])
async def test_shared_member_cannot_control_someone_elses_task(runtime, actor, bot_slack, command):
    member = await person(runtime)
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(User).where(User.id == member.id).values(slack_user_id="UMEMBER1"))
    await share(runtime, actor, await runtime.database.bots.read(actor, bot_slack.bot_id), member)
    turn, _ = await waiting(runtime, bot_slack, approvals=True)
    suffix = f" {turn.id} " + ("Blue" if command == "answer" else "create-issue")
    with pytest.raises(HTTPException) as denied:
        await send(runtime, bot_slack, control(command + (suffix if command not in {"stop", "status"} else ""),
                                             user="UMEMBER1"))
    assert denied.value.status_code == 403
    async with runtime.database.sessions() as db:
        assert (await db.get(Turn, turn.id)).status == "waiting"


async def test_controls_cannot_target_another_slack_thread(runtime, bot_slack):
    turn, _ = await waiting(runtime, bot_slack)
    await send(runtime, bot_slack, message(stamp="1795900001.000001", event_id="EvOTHER"))
    with pytest.raises(PermissionError):
        await send(runtime, bot_slack, message(
            kind="message", root="1795900001.000001", text=f"answer {turn.id} Blue",
            stamp="1795900002.000001", event_id="EvWRONGTHREAD",
        ))


async def test_status_does_not_admit_model_work_and_stop_uses_durable_dispatch(runtime, bot_slack, slack_sdk):
    turn, _ = await waiting(runtime, bot_slack)
    await send(runtime, bot_slack, control("status"))
    await send(runtime, bot_slack, control("stop", 2))
    async with runtime.database.sessions() as db:
        assert (await db.get(Turn, turn.id)).status == "stopped"
        session = await db.get(Session, turn.session_id)
        assert session.status == "stopped" and session.active_turn == turn.id
        assert len(list(await db.scalars(select(Turn)))) == 1
    assert turn.id in {item.id for item in await runtime.database.pending_stops()}
    await deliveries(runtime)
    assert any("Stop requested" in item["text"] for item in slack_sdk.messages)


async def test_answer_does_not_allow_web_resume_and_forged_source_receipt_fails(runtime, actor, bot_slack):
    turn, _ = await waiting(runtime, bot_slack)
    with pytest.raises(HTTPException) as denied:
        await runtime.database.resume(actor, turn.session_id, turn.id, "web", {"calls": {}})
    assert denied.value.status_code == 404
    with pytest.raises(PermissionError):
        async with runtime.database.sessions.begin() as db:
            await BotSlackControls(runtime.database).resume_session(
                db, BotSlackResume(-1), actor, turn.session_id, turn.id, "fake", {}, None,
            )


async def test_pending_question_is_not_sent_after_answer_and_revocation_fences_ack(runtime, actor, bot_slack, slack_sdk):
    turn, _ = await waiting(runtime, bot_slack)
    service = BotSlackDelivery(runtime)
    await service.stage()
    rows = await service.pending()
    await send(runtime, bot_slack, control(f"answer {turn.id} Blue"))
    await service.deliver(rows[0])
    async with runtime.database.sessions() as db:
        assert (await db.get(Delivery, rows[0].id)).status == "suppressed"
    await runtime.database.bots.control(actor, bot_slack.bot_id, BotControl(
        revision=bot_slack.revision, action="pause",
    ))
    for row in await service.pending():
        await service.deliver(row)
    assert not slack_sdk.messages


async def test_uncertain_question_send_reconciles_after_user_already_answered(runtime, bot_slack, slack_sdk):
    turn, _ = await waiting(runtime, bot_slack)
    service = BotSlackDelivery(runtime)
    await service.stage()
    row, = await service.pending()
    slack_sdk.post_mode = "lost"
    await service.deliver(row)
    await send(runtime, bot_slack, control(f"answer {turn.id} Blue"))
    async with runtime.database.sessions() as db:
        saved = await db.get(Delivery, row.id)
        assert saved.status == "sending"
    await service.reconcile(saved)
    async with runtime.database.sessions() as db:
        assert (await db.get(Delivery, row.id)).status == "sent"
    assert len(slack_sdk.messages) == 1


async def waiting_child(runtime, bot_slack, *, approval=False):
    root = await send(runtime, bot_slack, message())
    assert (await runtime.database.claim_next()).id == root.id
    parent = await runtime.admission.prepare(root.id)
    await DelegationService(runtime.database).start(parent.scope, "child", "Ask about the release.")
    child = await runtime.database.claim_next()
    prepared = await runtime.admission.prepare(child.id)
    pending = DeferredToolRequests(
        calls=[ToolCallPart("ask_user_question", {"questions": [
            {"header": "Version", "question": "Which version?", "options": [{"label": "v1"}, {"label": "v2"}]},
        ]}, tool_call_id="ask-version")] if not approval else [],
        approvals=[ToolCallPart("account_create_issue", {"title": "Local verification"}, tool_call_id="create-issue")]
        if approval else [],
    )
    assert await runtime.database.save_result(
        prepared.scope, output="", workspace=None, usage={}, deferred=True,
        conversation=ConversationTypeAdapter.dump_json(Conversation(deferred_tool_requests=pending)).decode(),
    )
    return root, parent, child


async def test_managed_child_question_returns_to_source_thread_and_resumes_only_child(runtime, bot_slack, slack_sdk):
    root, parent, child = await waiting_child(runtime, bot_slack)
    await deliveries(runtime)
    assert len(slack_sdk.messages) == 1 and f"answer {child.id}" in slack_sdk.messages[0]["text"]
    resumed = await send(runtime, bot_slack, control(f"answer {child.id} v2"))
    assert resumed.session_id == child.session_id and resumed.session_id != root.session_id
    assert (await runtime.database.claim_next()).id == resumed.id
    continuation = await runtime.admission.prepare(resumed.id)
    assert continuation.scope.bot.slack == parent.scope.bot.slack
    assert continuation.scope.bot.audience == parent.scope.bot.audience
    await runtime.database.authorize_scope(continuation.scope)
    async with runtime.database.sessions() as db:
        assert (await db.get(Session, root.session_id)).active_turn == root.id
    await deliveries(runtime)
    assert "task is continuing" in slack_sdk.messages[-1]["text"]
    assert all(item["thread_ts"] == "1795900000.000001" for item in slack_sdk.messages)


@pytest.mark.parametrize("staged_before_stop", [True, False])
async def test_stopped_parent_suppresses_child_question_and_refuses_child_resume(
    runtime, bot_slack, slack_sdk, staged_before_stop,
):
    root, _, child = await waiting_child(runtime, bot_slack)
    delivery = BotSlackDelivery(runtime)
    if staged_before_stop:
        await delivery.stage()
    await send(runtime, bot_slack, control("stop"))
    await delivery.stage()
    for row in await delivery.pending():
        await delivery.deliver(row)
    assert all("Which version?" not in item["text"] for item in slack_sdk.messages)
    with pytest.raises((PermissionError, HTTPException)):
        await send(runtime, bot_slack, control(f"answer {child.id} v2", 2))
    async with runtime.database.sessions() as db:
        assert (await db.get(Session, root.session_id)).status == "stopped"
        assert len(list(await db.scalars(select(Turn)))) == 2


async def test_invalid_command_notice_uses_original_thread_and_no_model_turn(runtime, bot_slack, slack_sdk):
    turn, _ = await waiting(runtime, bot_slack)
    key = await intake(runtime.database, bot_slack.bot_id, control(f"answer {turn.id} {{}}"))
    with pytest.raises(HTTPException):
        await runtime.database.bot_slack_inputs.admit(key)
    controls = BotSlackControls(runtime.database)
    assert await controls.reject(key)
    assert not await controls.reject(key)
    await deliveries(runtime)
    assert any("couldn't apply that command" in item["text"] for item in slack_sdk.messages)
    assert all(item["thread_ts"] == "1795900000.000001" for item in slack_sdk.messages)
    async with runtime.database.sessions() as db:
        assert len(list(await db.scalars(select(Turn)))) == 1
        assert (await db.get(Turn, turn.id)).status == "waiting"
        assert (await db.get(SlackInbox, key)).status == "bot_rejected"


async def test_invalid_command_notice_cannot_borrow_another_requesters_task(runtime, actor, bot_slack, slack_sdk):
    member = await person(runtime)
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(User).where(User.id == member.id).values(slack_user_id="UMEMBER1"))
    await share(runtime, actor, await runtime.database.bots.read(actor, bot_slack.bot_id), member)
    turn, _ = await waiting(runtime, bot_slack)
    key = await intake(runtime.database, bot_slack.bot_id, control(f"answer {turn.id} {{}}", user="UMEMBER1"))
    with pytest.raises(HTTPException) as denied:
        await BotSlackControls(runtime.database).reject(key)
    assert denied.value.status_code == 403
    async with runtime.database.sessions() as db:
        assert not list(await db.scalars(select(Event).where(Event.kind == "bot_slack_rejected")))


async def test_rejected_command_notice_is_suppressed_after_source_access_changes(runtime, actor, bot_slack, slack_sdk):
    turn, _ = await waiting(runtime, bot_slack)
    key = await intake(runtime.database, bot_slack.bot_id, control(f"answer {turn.id} {{}}"))
    assert await BotSlackControls(runtime.database).reject(key)
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(User).where(User.id == actor.id).values(auth_version=User.auth_version + 1))
    await deliveries(runtime)
    assert not slack_sdk.messages


@pytest.mark.parametrize("command", ["stop", "status"])
async def test_targeted_control_changes_only_the_named_child(runtime, bot_slack, slack_sdk, command):
    root, _, child = await waiting_child(runtime, bot_slack)
    key = await intake(runtime.database, bot_slack.bot_id, control(f"{command} {child.id}"))
    assert await asyncio.gather(*(runtime.database.bot_slack_inputs.admit(key) for _ in range(3))) == [None] * 3
    async with runtime.database.sessions() as db:
        assert (await db.get(Turn, root.id)).status == "running"
        assert (await db.get(Turn, child.id)).status == ("stopped" if command == "stop" else "waiting")
        assert len(list(await db.scalars(select(Turn)))) == 2
        assert len(list(await db.scalars(select(Event).where(Event.kind == "bot_slack_control")))) == 1
    if command == "stop":
        assert child.id in {item.id for item in await runtime.database.pending_stops()}
        assert root.id not in {item.id for item in await runtime.database.pending_stops()}
    await deliveries(runtime)
    replies = [item for item in slack_sdk.messages if (
        f"Stop requested for task {child.id}" in item["text"] if command == "stop"
        else f"Task {child.id}: waiting." in item["text"]
    )]
    assert len(replies) == 1 and replies[0]["thread_ts"] == "1795900000.000001"


@pytest.mark.parametrize("command", ["stop", "status"])
async def test_malformed_targeted_control_never_controls_root(runtime, bot_slack, command):
    root, _, child = await waiting_child(runtime, bot_slack)
    with pytest.raises(HTTPException) as rejected:
        await send(runtime, bot_slack, control(f"{command} {child.id} extra"))
    assert rejected.value.status_code == 422
    async with runtime.database.sessions() as db:
        assert (await db.get(Turn, root.id)).status == "running"
        assert (await db.get(Turn, child.id)).status == "waiting"
        assert len(list(await db.scalars(select(Turn)))) == 2


@pytest.mark.parametrize("command", ["stop", "status"])
async def test_targeted_child_control_requires_its_original_requester(runtime, actor, bot_slack, command):
    member = await person(runtime)
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(User).where(User.id == member.id).values(slack_user_id="UMEMBER1"))
    await share(runtime, actor, await runtime.database.bots.read(actor, bot_slack.bot_id), member)
    _, _, child = await waiting_child(runtime, bot_slack)
    with pytest.raises(HTTPException) as denied:
        await send(runtime, bot_slack, control(f"{command} {child.id}", user="UMEMBER1"))
    assert denied.value.status_code == 403
    async with runtime.database.sessions() as db:
        assert (await db.get(Turn, child.id)).status == "waiting"
        assert not list(await db.scalars(select(Event).where(Event.kind == "bot_slack_control")))


@pytest.mark.parametrize("command", ["stop", "status"])
async def test_targeted_child_control_cannot_cross_threads(runtime, bot_slack, command):
    _, _, child = await waiting_child(runtime, bot_slack)
    await send(runtime, bot_slack, message(stamp="1795900001.000001", event_id="EvOTHER"))
    with pytest.raises(PermissionError):
        await send(runtime, bot_slack, message(
            kind="message", root="1795900001.000001", text=f"{command} {child.id}",
            stamp="1795900002.000001", event_id="EvWRONGTHREAD",
        ))
    async with runtime.database.sessions() as db:
        assert (await db.get(Turn, child.id)).status == "waiting"
        assert not list(await db.scalars(select(Event).where(Event.kind == "bot_slack_control")))


async def test_old_child_stop_cannot_cancel_a_resumed_task(runtime, bot_slack):
    _, _, child = await waiting_child(runtime, bot_slack)
    resumed = await send(runtime, bot_slack, control(f"answer {child.id} v2"))
    assert (await runtime.database.claim_next()).id == resumed.id
    await runtime.admission.prepare(resumed.id)
    with pytest.raises(HTTPException) as stale:
        await send(runtime, bot_slack, control(f"stop {child.id}", 2))
    assert stale.value.status_code == 409
    async with runtime.database.sessions() as db:
        assert (await db.get(Turn, resumed.id)).status == "running"
        assert (await db.get(Session, child.session_id)).active_turn == resumed.id


@pytest.mark.parametrize("targeted", [True, False])
async def test_stop_cannot_cancel_a_newer_queued_request(runtime, actor, bot_slack, targeted):
    member = await person(runtime)
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(User).where(User.id == member.id).values(slack_user_id="UMEMBER1"))
    await share(runtime, actor, await runtime.database.bots.read(actor, bot_slack.bot_id), member)
    root, _ = await waiting(runtime, bot_slack)
    queued = await send(runtime, bot_slack, control("A separate request.", user="UMEMBER1"))
    with pytest.raises(HTTPException) as rejected:
        await send(runtime, bot_slack, control(f"stop {root.id}" if targeted else "stop", 2))
    assert rejected.value.status_code == 409
    async with runtime.database.sessions() as db:
        assert (await db.get(Turn, root.id)).status == "waiting"
        assert (await db.get(Turn, queued.id)).status == "queued"
    assert not await runtime.database.pending_stops()


@pytest.mark.parametrize("status_before_stop", [True, False])
async def test_child_status_and_stop_still_publish_after_root_stops(
    runtime, bot_slack, slack_sdk, status_before_stop,
):
    root, _, child = await waiting_child(runtime, bot_slack)
    service = BotSlackDelivery(runtime)
    await service.stage()
    status = control(f"status {child.id}")
    if status_before_stop:
        await send(runtime, bot_slack, status)
    await send(runtime, bot_slack, control("stop", 2))
    if not status_before_stop:
        await send(runtime, bot_slack, status)
    await send(runtime, bot_slack, control(f"stop {child.id}", 3))
    await deliveries(runtime)
    texts = [item["text"] for item in slack_sdk.messages]
    assert any(f"Task {child.id}: waiting." in text for text in texts)
    assert any(f"Stop requested for task {child.id}" in text for text in texts)
    assert all("Which version?" not in text and f"answer {child.id}" not in text for text in texts)
    async with runtime.database.sessions() as db:
        assert (await db.get(Turn, child.id)).status == (await db.get(Turn, root.id)).status == "stopped"
        assert len(list(await db.scalars(select(Turn)))) == 2


async def test_uncertain_child_stop_ack_reconciles_after_parent_stop(runtime, bot_slack, slack_sdk):
    _, _, child = await waiting_child(runtime, bot_slack)
    await send(runtime, bot_slack, control(f"stop {child.id}"))
    service = BotSlackDelivery(runtime)
    row, = await service.pending()
    slack_sdk.post_mode = "lost"
    await service.deliver(row)
    await send(runtime, bot_slack, control("stop", 2))
    async with runtime.database.sessions() as db:
        saved = await db.get(Delivery, row.id)
        assert saved.status == "sending"
    await service.reconcile(saved)
    async with runtime.database.sessions() as db:
        assert (await db.get(Delivery, row.id)).status == "sent"
    assert len(slack_sdk.messages) == 1


async def test_stopping_one_child_preserves_its_sibling(runtime, bot_slack):
    root, parent, child = await waiting_child(runtime, bot_slack)
    await DelegationService(runtime.database).start(parent.scope, "sibling", "Review the release.")
    sibling = await runtime.database.claim_next()
    await runtime.admission.prepare(sibling.id)
    await send(runtime, bot_slack, control(f"stop {child.id}"))
    async with runtime.database.sessions() as db:
        assert (await db.get(Turn, child.id)).status == "stopped"
        assert (await db.get(Turn, sibling.id)).status == (await db.get(Turn, root.id)).status == "running"

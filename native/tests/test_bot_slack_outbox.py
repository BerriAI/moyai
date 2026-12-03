"""Real admission/ledger and official SDK with controlled Slack HTTP responses.

These are supplementary regressions, not live Slack or actual-model E2E proof.
"""

import asyncio
import json
from dataclasses import replace

import pytest
import pytest_asyncio
from fastapi import HTTPException
from opentelemetry.trace import get_tracer
from pydantic_ai import RunContext, RunUsage
from pydantic_ai.models.test import TestModel
from pydantic_ai.tools import ToolDefinition
from sqlalchemy import delete, select, update
from test_bot_execution import active_bot
from test_bot_slack_delivery import current
from test_bot_slack_installations import installed, slack_sdk
from test_delegated_sessions import finish

from moyai.bot_contracts import BotControl
from moyai.bot_models import BotSharedCoordinator
from moyai.bot_slack_contracts import BotSlackAction, BotSlackChannelSelection
from moyai.bot_slack_delivery import BotSlackDelivery
from moyai.bot_slack_message_tools import BotSlackMessages
from moyai.bot_slack_outbound_contracts import BotSlackMessageInput
from moyai.bot_slack_outbox import BotSlackOutbox
from moyai.bot_slack_runtime import BotSlackRuntime
from moyai.models import Delivery, DeliverySchedule, User

__all__ = ["slack_sdk"]


@pytest_asyncio.fixture
async def outgoing(runtime, actor, slack_sdk):
    view = await installed(runtime, actor)
    runtime.settings.slack_team_id = "TLOCAL01"
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(User).where(User.id == actor.id).values(slack_user_id="UOWNER01"))
    await runtime.database.bot_slack.select_channels(actor, view.bot_id, BotSlackChannelSelection(
        revision=view.revision, channel_ids=["CPUBLIC1"], acknowledge_channel_readers=True,
    ))
    _, prepared = await active_bot(runtime, actor, view.bot_id)
    return BotSlackOutbox(runtime.database), prepared


async def message(outgoing, *, recipient="me", call="send-one", thread_ts=None):
    service, prepared = outgoing
    return await service.send(prepared.scope, call, BotSlackMessageInput(
        recipient=recipient, text="Isolated notification.", thread_ts=thread_ts,
    ))


async def pending(runtime):
    rows = await BotSlackDelivery(runtime).pending()
    assert len(rows) == 1
    return rows[0]


async def test_web_bot_queues_once_and_uses_its_own_app_without_a_search_account(runtime, outgoing, slack_sdk):
    service, prepared = outgoing
    found, _ = await service.resolve(prepared.scope, "me")
    assert found.recipient == "UOWNER01" and found.kind == "user"
    first, duplicate = await asyncio.gather(message(outgoing), message(outgoing))
    assert first.operation_id == duplicate.operation_id
    assert {first.replayed, duplicate.replayed} == {False, True}
    assert first.status == "queued"
    assert not slack_sdk.messages
    await BotSlackRuntime(runtime).outputs()
    saved = await service.status(prepared.scope, first.operation_id)
    assert saved.status == "sent" and saved.channel == "DOWNER01" and saved.ts
    posts = [body for method, body in slack_sdk.calls if method == "chat.postMessage"]
    assert len(posts) == 1 and posts[0]["channel"] == "UOWNER01"
    assert posts[0]["text"].startswith("Isolated notification.")
    assert not any(method in {"conversations.open", "search.messages"} for method, _ in slack_sdk.calls)
    assert (await message(outgoing)).status == "sent"
    assert len(slack_sdk.messages) == 1


async def test_completed_turn_retains_an_explicit_outbound_receipt(runtime, outgoing, slack_sdk):
    _, prepared = outgoing
    await message(outgoing)
    await finish(runtime, prepared, "The notification is queued.")
    await BotSlackRuntime(runtime).outputs()
    async with runtime.database.sessions() as db:
        rows = list(await db.scalars(select(Delivery)))
    assert len(rows) == 1 and rows[0].status == "sent"


async def test_changed_operation_arguments_cannot_replace_queued_text(runtime, outgoing, slack_sdk):
    service, prepared = outgoing
    await message(outgoing)
    with pytest.raises(PermissionError, match="different arguments"):
        await service.send(prepared.scope, "send-one", BotSlackMessageInput(recipient="CPUBLIC1", text="Changed."))
    await BotSlackRuntime(runtime).outputs()
    assert len(slack_sdk.messages) == 1
    assert slack_sdk.messages[0]["text"].startswith("Isolated notification.")


@pytest.mark.parametrize("recipient,thread", [("CPUBLIC1", None), ("CPUBLIC1", "1795900000.000001")])
async def test_selected_channels_support_explicit_roots_and_thread_replies(runtime, outgoing, slack_sdk, recipient, thread):
    await message(outgoing, recipient=recipient, thread_ts=thread)
    await BotSlackRuntime(runtime).outputs()
    assert len(slack_sdk.messages) == 1
    assert slack_sdk.messages[0]["channel"] == recipient
    assert slack_sdk.messages[0].get("thread_ts") == thread


@pytest.mark.parametrize("target", ["CUNKNOWN", "GPRIVATE1", "UUNKNOWN", "DIRECT01", "../someone", "missing@example.test"])
async def test_unselected_or_unverified_recipients_cannot_stage(runtime, outgoing, slack_sdk, target):
    with pytest.raises((PermissionError, HTTPException)):
        await message(outgoing, recipient=target)
    assert await BotSlackDelivery(runtime).pending() == []
    assert slack_sdk.messages == []


@pytest.mark.parametrize("flag", ["is_archived", "is_ext_shared", "is_org_shared", "is_shared"])
async def test_shared_or_archived_channel_is_not_an_outbound_destination(runtime, outgoing, slack_sdk, flag):
    slack_sdk.channels["CPUBLIC1"][flag] = True
    with pytest.raises(PermissionError):
        await message(outgoing, recipient="CPUBLIC1")
    assert slack_sdk.messages == []


@pytest.mark.parametrize("change", ["pause", "disconnect", "relink", "stop", "content", "recipient"])
async def test_pending_messages_recheck_authority_and_exact_payload(runtime, actor, outgoing, slack_sdk, change):
    _, prepared = outgoing
    await message(outgoing)
    row = await pending(runtime)
    bot = await runtime.database.bots.read(actor, prepared.scope.bot.bot_id)
    if change == "pause":
        await runtime.database.bots.control(actor, bot.id, BotControl(revision=bot.revision, action="pause"))
    elif change == "disconnect":
        await runtime.database.bot_slack.disconnect(actor, bot.id, BotSlackAction(revision=bot.revision))
    elif change == "relink":
        async with runtime.database.sessions.begin() as db:
            await db.execute(update(User).where(User.id == actor.id).values(slack_user_id="UNEW001"))
    elif change == "stop":
        await runtime.database.stop(actor, prepared.scope.session_id)
    else:
        async with runtime.database.sessions.begin() as db:
            saved = await db.get(Delivery, row.id)
            if change == "content":
                saved.content = runtime.security.seal({"text": "Unauthorized text."})
            else:
                destination = json.loads(saved.destination)
                destination["channel"] = "UOTHER01"
                saved.destination = json.dumps(destination)
    await BotSlackDelivery(runtime).deliver(await current(runtime, row))
    assert (await current(runtime, row)).status == "suppressed"
    assert slack_sdk.messages == []


@pytest.mark.parametrize("change", ["unselect", "archive"])
async def test_pending_channel_message_rechecks_selection_and_provider_state(runtime, actor, outgoing, slack_sdk, change):
    _, prepared = outgoing
    await message(outgoing, recipient="CPUBLIC1")
    row = await pending(runtime)
    if change == "unselect":
        bot = await runtime.database.bots.read(actor, prepared.scope.bot.bot_id)
        await runtime.database.bot_slack.select_channels(actor, bot.id, BotSlackChannelSelection(
            revision=bot.revision, channel_ids=[],
        ))
    else:
        slack_sdk.channels["CPUBLIC1"]["is_archived"] = True
    await BotSlackDelivery(runtime).deliver(row)
    assert (await current(runtime, row)).status == "suppressed"
    assert slack_sdk.messages == []


@pytest.mark.parametrize("recipient", ["me", "CPUBLIC1"])
async def test_lost_receipt_is_reconciled_read_only_without_another_post(runtime, outgoing, slack_sdk, recipient):
    service, prepared = outgoing
    result = await message(outgoing, recipient=recipient)
    row = await pending(runtime)
    transport = BotSlackDelivery(runtime)
    slack_sdk.post_mode = "lost"
    await transport.deliver(row)
    saved = await current(runtime, row)
    assert (await service.status(prepared.scope, result.operation_id)).status == "uncertain"
    with pytest.raises(PermissionError, match="unconfirmed outcome"):
        await message(outgoing, recipient=recipient, call="retry-with-new-identity")
    await transport.deliver(saved)
    await transport.reconcile(saved)
    assert (await current(runtime, row)).status == "sent"
    assert len([method for method, _ in slack_sdk.calls if method == "chat.postMessage"]) == 1


async def test_revocation_preserves_uncertain_outbound_send_without_another_post(runtime, actor, outgoing, slack_sdk):
    _, prepared = outgoing
    await message(outgoing)
    row = await pending(runtime)
    transport = BotSlackDelivery(runtime)
    slack_sdk.post_mode = "lost"
    await transport.deliver(row)
    saved = await current(runtime, row)
    bot = await runtime.database.bots.read(actor, prepared.scope.bot.bot_id)
    await runtime.database.bot_slack.disconnect(actor, bot.id, BotSlackAction(revision=bot.revision))
    await transport.reconcile(saved)
    await transport.deliver(saved)
    assert (await current(runtime, row)).status == "sending"
    assert len([method for method, _ in slack_sdk.calls if method == "chat.postMessage"]) == 1


@pytest.mark.parametrize("channel", ["D", "Downer01", "DÄBCDEF", "DOWNER01\n", "COTHER01", None])
async def test_invalid_dm_receipt_stays_uncertain_until_read_only_reconciliation(runtime, outgoing, slack_sdk, channel):
    service, prepared = outgoing
    result = await message(outgoing)
    row = await pending(runtime)
    transport = BotSlackDelivery(runtime)
    slack_sdk.post_overrides = {"channel": channel}
    await transport.deliver(row)
    assert (await service.status(prepared.scope, result.operation_id)).status == "uncertain"
    await transport.reconcile(await current(runtime, row))
    receipt = await service.status(prepared.scope, result.operation_id)
    assert receipt.status == "sent" and receipt.channel == "DOWNER01"
    assert len([method for method, _ in slack_sdk.calls if method == "chat.postMessage"]) == 1


@pytest.mark.parametrize("change", ["missing", "other_bot", "other_app", "other_metadata", "duplicate", "other_dm"])
async def test_unknown_outcome_never_reposts_or_accepts_foreign_evidence(runtime, outgoing, slack_sdk, change):
    await message(outgoing)
    row = await pending(runtime)
    transport = BotSlackDelivery(runtime)
    slack_sdk.post_mode = "lost"
    await transport.deliver(row)
    saved = await current(runtime, row)
    if change == "missing":
        slack_sdk.messages.clear()
    elif change == "duplicate":
        slack_sdk.messages.append({**slack_sdk.messages[0], "ts": "1795900002.000001"})
    elif change == "other_dm":
        slack_sdk.channels["DOWNER01"]["user"] = "UOTHER01"
    else:
        key, value = {
            "other_bot": ("user", "UOTHER01"), "other_app": ("app_id", "AOTHER01"),
            "other_metadata": ("metadata", {"event_type": "moyai_delivery", "event_payload": {"id": "other"}}),
        }[change]
        slack_sdk.messages[0][key] = value
    await transport.reconcile(saved)
    await transport.deliver(saved)
    assert (await current(runtime, row)).status == "sending"
    assert len([method for method, _ in slack_sdk.calls if method == "chat.postMessage"]) == 1


async def test_rate_rejection_reuses_original_delivery_schedule(runtime, outgoing, slack_sdk):
    await message(outgoing)
    row = await pending(runtime)
    transport = BotSlackDelivery(runtime)
    slack_sdk.post_mode = "rate"
    await transport.deliver(row)
    assert (await current(runtime, row)).status == "pending"
    assert await transport.pending() == []
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(DeliverySchedule).where(DeliverySchedule.delivery_id == row.id).values(next_attempt=0))
    slack_sdk.post_mode = "confirmed"
    await transport.deliver((await transport.pending())[0])
    assert (await current(runtime, row)).status == "sent"
    assert len(slack_sdk.messages) == 1


async def test_historical_and_non_task_runs_do_not_gain_outbound_tools(runtime, actor, outgoing, monkeypatch):
    _, prepared = outgoing
    tools = BotSlackMessages(runtime.database)
    ctx = RunContext(
        deps=prepared.scope, model=TestModel(), usage=RunUsage(), run_id=prepared.scope.root_run_id,
        tool_call_id="send", tracer=get_tracer(__name__),
    )
    definitions = [ToolDefinition(name=name) for name in ["bot_slack_send", "bot_slack_lookup", "normal"]]
    assert len(await tools.prepare_tools(ctx, definitions)) == 3
    for modified in [replace(ctx, run_id="summary"), replace(ctx, deps=replace(ctx.deps, bot=None))]:
        assert [tool.name for tool in await tools.prepare_tools(modified, definitions)] == ["normal"]
    monkeypatch.setattr("moyai.bot_slack_message_tools.workflow.in_workflow", lambda: True)
    monkeypatch.setattr("moyai.bot_slack_message_tools.workflow.patched", lambda _name: False)
    assert [tool.name for tool in await tools.prepare_tools(ctx, definitions)] == ["normal"]
    async with runtime.database.sessions.begin() as db:
        await db.execute(delete(BotSharedCoordinator).where(BotSharedCoordinator.bot_id == prepared.scope.bot.bot_id))
    with pytest.raises(PermissionError):
        await message(outgoing)

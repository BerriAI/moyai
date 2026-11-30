"""Real SDK HTTP requests and the shared durable ledger; synthetic Slack only."""

import asyncio
import json
import time

import httpx
import pytest
from fastapi import HTTPException
from sqlalchemy import select, update
from test_bot_slack_inputs import bot_slack, message, send, slack_sdk
from test_delegated_sessions import finish

from moyai.bot_contracts import BotControl
from moyai.bot_slack_contracts import BotSlackAction
from moyai.bot_slack_delivery import BotSlackDelivery
from moyai.bot_slack_models import BotSlackApp
from moyai.models import Delivery, DeliverySchedule, Event
from moyai.slack import deliver_one, reconcile_one

__all__ = ["bot_slack", "slack_sdk"]


async def staged(runtime, bot_slack, text="The release checks passed."):
    turn = await send(runtime, bot_slack, message())
    assert (await runtime.database.claim_next()).id == turn.id
    prepared = await runtime.admission.prepare(turn.id)
    await finish(runtime, prepared, text)
    service = BotSlackDelivery(runtime)
    await service.stage()
    return service, await service.pending()


async def current(runtime, delivery):
    async with runtime.database.sessions() as db:
        return await db.get(Delivery, delivery.id)


async def test_bot_reply_uses_sdk_source_thread_and_is_staged_and_sent_once(runtime, bot_slack, slack_sdk):
    service, rows = await staged(runtime, bot_slack)
    assert len(rows) == 1 and rows[0].slack_app == "bot"
    await asyncio.gather(service.stage(), service.stage())
    await asyncio.gather(service.deliver(rows[0]), service.deliver(rows[0]))
    result = await current(runtime, rows[0])
    assert result.status == "sent"
    assert json.loads(runtime.security.unseal(result.receipt))["channel"] == "CPUBLIC1"
    calls = [body for method, body in slack_sdk.calls if method == "chat.postMessage"]
    assert len(calls) == 1
    assert calls[0]["channel"] == "CPUBLIC1" and calls[0]["thread_ts"] == "1795900000.000001"
    assert calls[0]["metadata"]["event_payload"]["id"] == rows[0].id
    assert "Open session" not in calls[0]["text"]
    async with runtime.database.sessions() as db:
        assert len(list(await db.scalars(select(Delivery)))) == 1
        assert len(list(await db.scalars(select(Event).where(Event.kind == "bot_slack_delivery")))) == 1


async def test_unknown_ack_is_reconciled_from_metadata_without_another_post(runtime, bot_slack, slack_sdk):
    service, rows = await staged(runtime, bot_slack)
    slack_sdk.post_mode = "lost"
    await service.deliver(rows[0])
    saved = await current(runtime, rows[0])
    assert saved.status == "sending" and saved.claimed_at
    await service.deliver(saved)
    assert len([method for method, _ in slack_sdk.calls if method == "chat.postMessage"]) == 1
    await service.reconcile(saved)
    assert (await current(runtime, saved)).status == "sent"


@pytest.mark.parametrize("change", ["missing", "different_bot", "different_app", "different_thread", "duplicate"])
async def test_missing_or_foreign_metadata_never_confirms_or_reposts(runtime, bot_slack, slack_sdk, change):
    service, rows = await staged(runtime, bot_slack)
    slack_sdk.post_mode = "lost"
    await service.deliver(rows[0])
    saved = await current(runtime, rows[0])
    if change == "missing":
        slack_sdk.messages.clear()
    elif change == "duplicate":
        slack_sdk.messages.append({**slack_sdk.messages[0], "ts": "1795900002.000001"})
    else:
        field, value = {
            "different_bot": ("user", "UOTHER01"), "different_app": ("app_id", "AOTHER01"),
            "different_thread": ("thread_ts", "1795900003.000001"),
        }[change]
        slack_sdk.messages[0][field] = value
    await service.reconcile(saved)
    await service.deliver(saved)
    assert (await current(runtime, saved)).status == "sending"
    assert len([method for method, _ in slack_sdk.calls if method == "chat.postMessage"]) == 1


async def test_explicit_rate_rejection_uses_existing_schedule_before_retry(runtime, bot_slack, slack_sdk):
    service, rows = await staged(runtime, bot_slack)
    slack_sdk.post_mode = "rate"
    await service.deliver(rows[0])
    saved = await current(runtime, rows[0])
    assert saved.status == "pending"
    async with runtime.database.sessions() as db:
        schedule = await db.get(DeliverySchedule, saved.id)
        assert 10 <= schedule.next_attempt - time.time() <= 13
    assert await service.pending() == []
    slack_sdk.post_mode = "confirmed"
    # Advance only the test's scheduling record, keeping the original delivery.
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(DeliverySchedule).where(DeliverySchedule.delivery_id == saved.id).values(next_attempt=0))
    await service.deliver((await service.pending())[0])
    assert (await current(runtime, saved)).status == "sent"
    assert len(slack_sdk.messages) == 1


async def test_provider_denial_is_known_rejection(runtime, bot_slack, slack_sdk):
    service, rows = await staged(runtime, bot_slack)
    slack_sdk.post_mode = "denied"
    await service.deliver(rows[0])
    assert (await current(runtime, rows[0])).status == "rejected"
    assert slack_sdk.messages == []


async def test_temporary_token_rotation_outage_keeps_reply_pending(runtime, bot_slack, slack_sdk):
    service, rows = await staged(runtime, bot_slack)
    async with runtime.database.sessions.begin() as db:
        app = await db.get(BotSlackApp, bot_slack.bot_id)
        installation = runtime.database.bot_slack.installed(app)
        installation.bot_token_expires_at = 1
        app.installation = runtime.security.seal(vars(installation))
    slack_sdk.error = "ratelimited"
    with pytest.raises(HTTPException) as retry:
        await service.deliver(rows[0])
    assert retry.value.status_code == 503
    assert (await current(runtime, rows[0])).status == "pending"
    slack_sdk.error = None
    await service.deliver(rows[0])
    assert (await current(runtime, rows[0])).status == "sent"


async def test_cancellation_drains_sent_receipt_without_replaying(runtime, bot_slack, slack_sdk):
    service, rows = await staged(runtime, bot_slack)
    slack_sdk.post_mode = "hold"
    task = asyncio.create_task(service.deliver(rows[0]))
    await asyncio.wait_for(slack_sdk.post_entered.wait(), 5)
    task.cancel()
    await asyncio.sleep(0)
    assert not task.done()
    slack_sdk.post_release.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert (await current(runtime, rows[0])).status == "sent"
    assert len(slack_sdk.messages) == 1


@pytest.mark.parametrize("change", ["pause", "disconnect", "destination"])
async def test_revoked_or_retargeted_delivery_is_suppressed_before_http(runtime, actor, bot_slack, slack_sdk, change):
    service, rows = await staged(runtime, bot_slack)
    if change == "pause":
        await runtime.database.bots.control(actor, bot_slack.bot_id, BotControl(
            revision=bot_slack.revision, action="pause",
        ))
    elif change == "disconnect":
        await runtime.database.bot_slack.disconnect(actor, bot_slack.bot_id, BotSlackAction(revision=bot_slack.revision))
    else:
        async with runtime.database.sessions.begin() as db:
            delivery = await db.get(Delivery, rows[0].id)
            destination = json.loads(delivery.destination)
            destination["channel"] = "COTHER01"
            delivery.destination = json.dumps(destination)
        rows[0] = await current(runtime, rows[0])
    await service.deliver(rows[0])
    assert (await current(runtime, rows[0])).status == "suppressed"
    assert not [method for method, _ in slack_sdk.calls if method == "chat.postMessage"]


async def test_disconnect_preserves_uncertain_send_as_unresolved(runtime, actor, bot_slack, slack_sdk):
    service, rows = await staged(runtime, bot_slack)
    slack_sdk.post_mode = "lost"
    await service.deliver(rows[0])
    saved = await current(runtime, rows[0])
    await runtime.database.bot_slack.disconnect(actor, bot_slack.bot_id, BotSlackAction(revision=bot_slack.revision))
    await service.reconcile(saved)
    await service.deliver(saved)
    assert (await current(runtime, saved)).status == "sending"
    assert len(slack_sdk.messages) == 1


async def test_long_answers_wait_for_confirmed_preceding_part(runtime, bot_slack, slack_sdk):
    service, rows = await staged(runtime, bot_slack, "A bounded release note.\n" * 2000)
    rows.sort(key=lambda row: json.loads(row.destination)["part"])
    assert len(rows) >= 2
    await service.deliver(rows[1])
    assert slack_sdk.messages == [] and (await current(runtime, rows[1])).status == "pending"
    for row in rows:
        await service.deliver(row)
    assert len(slack_sdk.messages) == len(rows)
    assert all("Open the Moyai session" not in message["text"] for message in slack_sdk.messages)


async def test_ordinary_dispatcher_cannot_send_bot_delivery_with_deployment_token(runtime, bot_slack):
    _service, rows = await staged(runtime, bot_slack)
    def forbidden(request):
        pytest.fail("The ordinary Slack dispatcher tried to send a bot reply.")
    async with httpx.AsyncClient(base_url="https://slack.invalid/api/", transport=httpx.MockTransport(forbidden)) as client:
        await deliver_one(runtime, client, rows[0])
        await reconcile_one(runtime, client, rows[0])
    assert (await current(runtime, rows[0])).status == "pending"

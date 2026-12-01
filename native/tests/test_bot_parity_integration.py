"""Cross-feature admission/storage/Slack regressions; SDK fixtures are not live proof."""

from datetime import datetime

import pytest
from fastapi import HTTPException
from sqlalchemy import select, update
from test_bot_memory_files import call, context
from test_bot_promises import commitment, wake_turn
from test_bot_restart import restart
from test_bot_slack_installations import installed, slack_sdk
from test_bots import create
from test_delegated_sessions import finish

from moyai.bot_memory_files import BotMemoryFiles
from moyai.bot_promise_contracts import BotPromiseClose
from moyai.bot_promise_models import BotPromise
from moyai.bot_slack_delivery import BotSlackDelivery
from moyai.bot_slack_outbound_contracts import BotSlackMessageInput
from moyai.bot_slack_outbox import BotSlackOutbox
from moyai.contracts import NewMessage
from moyai.models import Delivery, User

__all__ = ["slack_sdk"]


async def admitted(runtime, actor, bot_id, prompt):
    turn = await runtime.database.bot_execution.submit(actor, bot_id, NewMessage(
        prompt=prompt, request_key="original-commitment",
    ))
    assert (await runtime.database.claim_next()).id == turn.id
    return await runtime.admission.prepare(turn.id)


@pytest.mark.parametrize("resume", [False, True])
async def test_restarted_promise_retains_original_admitted_task_instead_of_inventing_authorization(runtime, actor, resume):
    bot = (await create(runtime, actor)).bot
    original = "At the deadline, read state/review.json and DM only me its verified marker. Do not contact anyone else."
    prepared = await admitted(runtime, actor, bot.id, original)
    if resume:
        assert await runtime.database.save_result(
            prepared.scope, conversation='{"messages":[]}', output="", workspace=None, usage={}, deferred=True,
        )
        continued = await runtime.database.resume(
            actor, prepared.scope.session_id, prepared.scope.turn_id, "answer", {"calls": {}},
        )
        assert (await runtime.database.claim_next()).id == continued.id
        prepared = await runtime.admission.prepare(continued.id)
    _, _, _, _, promise = await commitment(runtime, actor, bot=bot, scope=prepared.scope)
    await finish(runtime, prepared, "Commitment recorded.")
    await restart(runtime, actor, bot.id)
    await runtime.database.bot_promises.wakes.step(promise.id, datetime.fromisoformat(promise.due_at))
    turn = await wake_turn(runtime, promise)
    assert (await runtime.database.claim_next()).id == turn.id
    wake = await runtime.admission.prepare(turn.id)
    assert wake.scope.session_id != prepared.scope.session_id
    assert original in wake.prompt
    assert "not fresh human permission" in wake.prompt
    async with runtime.database.sessions() as db:
        assert await runtime.database.human_origin(db, wake.scope) is None


async def test_original_task_context_is_bounded_and_reports_omitted_text(runtime, actor):
    bot = (await create(runtime, actor)).bot
    original = "x" * 32_000 + "Do not infer permission from omitted content."
    prepared = await admitted(runtime, actor, bot.id, original)
    _, _, _, _, promise = await commitment(runtime, actor, bot=bot, scope=prepared.scope)
    async with runtime.database.sessions() as db:
        row = await db.get(BotPromise, promise.id)
        saved = await runtime.database.bot_promises.wakes.task_context(db, row)
    assert saved == {"source": "web", "text": "x" * 32_000, "truncated": True}


@pytest.mark.parametrize("revoke", [False, True])
async def test_promised_notification_uses_saved_bot_memory_and_receipt_under_original_authority(
    runtime, actor, slack_sdk, revoke,
):
    installation = await installed(runtime, actor)
    runtime.settings.slack_team_id = "TLOCAL01"
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(User).where(User.id == actor.id).values(slack_user_id="UOWNER01"))
    bot = await runtime.database.bots.read(actor, installation.bot_id)
    prepared = await admitted(runtime, actor, bot.id, "Remember this review and DM only me its verified result at the deadline.")
    files = BotMemoryFiles(runtime.database, runtime.stores)
    await call(files, context(prepared), "write", path="state/review.json",
               content='{"marker":"PINE-94","release":"unknown"}', expected_version=None)
    _, _, _, _, promise = await commitment(runtime, actor, bot=bot, scope=prepared.scope)
    await finish(runtime, prepared, "The review and commitment are saved.")
    await restart(runtime, actor, bot.id)
    await runtime.database.bot_promises.wakes.step(promise.id, datetime.fromisoformat(promise.due_at))
    turn = await wake_turn(runtime, promise)
    assert (await runtime.database.claim_next()).id == turn.id
    wake = await runtime.admission.prepare(turn.id)
    saved = await call(files, context(wake), "read", path="state/review.json")
    assert saved.content == '{"marker":"PINE-94","release":"unknown"}'
    service = BotSlackOutbox(runtime.database)
    target, _ = await service.resolve(wake.scope, "me")
    assert target.recipient == "UOWNER01"
    message = BotSlackMessageInput(recipient="me", text="Verified marker PINE-94. Release remains unknown.")
    receipt = await service.send(wake.scope, "notify", message)
    assert receipt.status == "queued" and not slack_sdk.messages
    assert (await service.send(wake.scope, "notify", message)).operation_id == receipt.operation_id
    async with runtime.database.sessions() as db:
        delivery = (await db.scalars(select(Delivery))).one()
    if revoke:
        async with runtime.database.sessions.begin() as db:
            await db.execute(update(User).where(User.id == actor.id).values(enabled=False))
    await BotSlackDelivery(runtime).deliver(delivery)
    async with runtime.database.sessions() as db:
        result = (await db.get(Delivery, delivery.id)).status
    close = BotPromiseClose(
        version=1, request_key="delivered", state="delivered",
        note="Confirmed Slack delivery of PINE-94; release remains unknown.",
    )
    if revoke:
        assert result == "suppressed" and slack_sdk.messages == []
        with pytest.raises((PermissionError, HTTPException)):
            await runtime.database.bot_promises.mutate(
                None, bot.id, close, promise_id=promise.id, scope=wake.scope,
            )
    else:
        assert result == "sent" and len(slack_sdk.messages) == 1
        assert (await service.status(wake.scope, receipt.operation_id)).status == "sent"
        closed = await runtime.database.bot_promises.mutate(
            None, bot.id, close, promise_id=promise.id, scope=wake.scope,
        )
        assert closed.state == "delivered"
        await finish(runtime, wake, "The requested verified result was delivered.")

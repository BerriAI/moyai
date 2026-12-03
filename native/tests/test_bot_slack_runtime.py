"""Durable native transport loops with actual SDK HTTP; not live Slack proof."""

import asyncio
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from sqlalchemy import delete, select, update
from test_bot_slack_controls import control, waiting, waiting_child
from test_bot_slack_files import file_http
from test_bot_slack_inputs import bot_slack, intake, message, slack_sdk
from test_delegated_sessions import finish

from moyai.bot_slack_models import BotSlackInboxSchedule, BotSlackTurnSource
from moyai.bot_slack_runtime import BotSlackRuntime
from moyai.models import Delivery, DeliverySchedule, Event, SlackInbox, Turn, now

__all__ = ["bot_slack", "file_http", "slack_sdk"]


async def unthrottle(runtime):
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(BotSlackInboxSchedule).values(next_attempt=""))
        await db.execute(update(BotSlackTurnSource).values(stage_next_attempt=""))
        await db.execute(update(DeliverySchedule).values(next_attempt=0))


async def test_pump_imports_real_bytes_admits_once_and_posts_through_sdk(runtime, bot_slack, file_http):
    key = await intake(runtime.database, bot_slack.bot_id, message(files=[{"id": "FLOCAL01"}]))
    service = BotSlackRuntime(runtime)
    await service.inputs()
    await service.inputs()
    async with runtime.database.sessions() as db:
        turn, = list(await db.scalars(select(Turn)))
        assert (await db.get(SlackInbox, key)).status == "bot_admitted"
        assert (await db.get(BotSlackTurnSource, turn.id)).inbox_id == key
        assert (await db.get(BotSlackInboxSchedule, key)).next_attempt > now()
    assert file_http.downloads == 1
    assert "Verified local release notes." in runtime.security.unseal(turn.prompt).decode()
    assert (await runtime.database.claim_next()).id == turn.id
    await finish(runtime, await runtime.admission.prepare(turn.id), "Checked the release notes.")
    await service.outputs()
    await service.outputs()
    assert len(file_http.messages) == 1
    assert file_http.messages[0]["thread_ts"] == "1795900000.000001"
    assert "Checked the release notes." in file_http.messages[0]["text"]


async def test_retry_survives_recreation_and_unavailable_input_does_not_starve_next(
    runtime, bot_slack, monkeypatch,
):
    first = await intake(runtime.database, bot_slack.bot_id, message())
    second = await intake(runtime.database, bot_slack.bot_id, message(
        stamp="1795900001.000001", event_id="EvSECOND",
    ))
    service = BotSlackRuntime(runtime)
    original = service.profiles.refresh

    async def unavailable(inbox_id, **kwargs):
        if inbox_id == first:
            raise HTTPException(503, "Private provider detail must not be logged.")
        return await original(inbox_id, **kwargs)
    monkeypatch.setattr(service.profiles, "refresh", unavailable)
    await service.inputs()
    restarted = BotSlackRuntime(runtime)
    assert await restarted.pending() == []
    async with runtime.database.sessions() as db:
        assert (await db.get(SlackInbox, first)).status == "bot_pending"
        assert (await db.get(SlackInbox, second)).status == "bot_admitted"
        assert len(list(await db.scalars(select(Turn)))) == 1
    await unthrottle(runtime)
    await restarted.inputs()
    async with runtime.database.sessions() as db:
        assert len(list(await db.scalars(select(Turn)))) == 2


async def test_invalid_command_receives_source_safe_notice_and_unknown_sender_is_silent(
    runtime, bot_slack, slack_sdk,
):
    turn, _ = await waiting(runtime, bot_slack)
    bad = await intake(runtime.database, bot_slack.bot_id, control(f"answer {turn.id} {{}}"))
    unknown = await intake(runtime.database, bot_slack.bot_id, control(
        "status", 2, user="UUNKNOWN",
    ))
    unknown_target = await intake(runtime.database, bot_slack.bot_id, control("answer bogus Blue", 3))
    service = BotSlackRuntime(runtime)
    await service.inputs()
    await service.outputs()
    await unthrottle(runtime)
    await service.outputs()
    assert sum("couldn't apply" in row["text"] for row in slack_sdk.messages) == 1
    async with runtime.database.sessions() as db:
        assert (await db.get(SlackInbox, bad)).status == "bot_rejected"
        assert (await db.get(SlackInbox, unknown)).status == "bot_rejected"
        assert (await db.get(SlackInbox, unknown_target)).status == "bot_rejected"
        receipt, = list(await db.scalars(select(Event).where(Event.kind == "bot_slack_rejected")))
        assert receipt.turn_id == turn.id
        assert len(list(await db.scalars(select(Turn)))) == 1


async def test_invalid_child_command_notice_keeps_exact_child_receipt_and_parent_running(
    runtime, bot_slack, slack_sdk,
):
    root, _, child = await waiting_child(runtime, bot_slack)
    key = await intake(runtime.database, bot_slack.bot_id, control(f"answer {child.id} {{}}"))
    service = BotSlackRuntime(runtime)
    await service.inputs()
    async with runtime.database.sessions() as db:
        receipt, = list(await db.scalars(select(Event).where(Event.kind == "bot_slack_rejected")))
        assert (receipt.turn_id, receipt.session_id) == (child.id, child.session_id)
        assert (await db.get(SlackInbox, key)).status == "bot_rejected"
        assert (await db.get(Turn, root.id)).status == "running"
        assert (await db.get(Turn, child.id)).status == "waiting"
        assert len(list(await db.scalars(select(Turn)))) == 2
    await service.outputs()
    await unthrottle(runtime)
    await service.outputs()
    notices = [row for row in slack_sdk.messages if "couldn't apply" in row["text"]]
    assert len(notices) == 1
    assert (notices[0]["channel"], notices[0]["thread_ts"]) == ("CPUBLIC1", "1795900000.000001")


async def test_active_child_keeps_original_source_scheduled_after_parent_completes(runtime, bot_slack):
    root, parent, child = await waiting_child(runtime, bot_slack)
    await finish(runtime, parent, "Waiting for the child.")
    service = BotSlackRuntime(runtime)
    await service.delivery.stage()
    async with runtime.database.sessions() as db:
        source = await db.get(BotSlackTurnSource, child.id)
        assert source.inbox_id == (await db.get(BotSlackTurnSource, root.id)).inbox_id
        # Simulate settled root publication; the child still needs refresh.
        await db.execute(update(Delivery).where(Delivery.turn_id == root.id).values(status="sent"))
        await db.commit()
    assert source.inbox_id in await service.pending(profiles=True)
    await service.inputs()
    async with runtime.database.sessions() as db:
        assert len(list(await db.scalars(select(Turn)))) == 2


async def test_existing_sealed_authority_rebuilds_only_maintenance_index(runtime, bot_slack):
    turn, _ = await waiting(runtime, bot_slack)
    async with runtime.database.sessions.begin() as db:
        source = await db.get(BotSlackTurnSource, turn.id)
        expected = source.inbox_id
        await db.execute(delete(BotSlackTurnSource))
    service = BotSlackRuntime(runtime)
    await service.recover_sources()
    await service.recover_sources()
    async with runtime.database.sessions() as db:
        source, = list(await db.scalars(select(BotSlackTurnSource)))
        assert source.turn_id == turn.id and source.inbox_id == expected
        assert len(list(await db.scalars(select(Turn)))) == 1


async def test_profile_outage_defers_staging_instead_of_discarding_reply(runtime, bot_slack, monkeypatch):
    turn, _ = await waiting(runtime, bot_slack)
    service = BotSlackRuntime(runtime)
    original = service.delivery.refresh_source

    async def unavailable(_):
        raise HTTPException(503, "Temporary provider outage")
    monkeypatch.setattr(service.delivery, "refresh_source", unavailable)
    await service.delivery.stage()
    async with runtime.database.sessions() as db:
        assert not list(await db.scalars(select(Delivery)))
        assert not list(await db.scalars(select(Event).where(Event.kind == "bot_slack_delivery")))
        assert (await db.get(BotSlackTurnSource, turn.id)).stage_next_attempt > now()
    monkeypatch.setattr(service.delivery, "refresh_source", original)
    await unthrottle(runtime)
    await service.outputs()
    async with runtime.database.sessions() as db:
        delivery, = list(await db.scalars(select(Delivery)))
        assert delivery.status == "sent"


async def test_shutdown_drains_inflight_sdk_receipt_before_releasing_owner(runtime, bot_slack, slack_sdk):
    await waiting(runtime, bot_slack)
    service = BotSlackRuntime(runtime)
    slack_sdk.post_mode = "hold"
    service.start()
    try:
        await asyncio.wait_for(slack_sdk.post_entered.wait(), 5)
        key = await intake(runtime.database, bot_slack.bot_id, message(
            stamp="1795900003.000001", event_id="EvDRAIN",
        ))
        closing = asyncio.create_task(service.close())
        await asyncio.sleep(0)
        closing.cancel()
        await asyncio.sleep(0)
        assert not closing.done()
        slack_sdk.post_release.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(closing, 5)
        async with runtime.database.sessions() as db:
            delivery, = list(await db.scalars(select(Delivery)))
            assert delivery.status == "sent"
            assert (await db.get(SlackInbox, key)).status == "bot_pending"
        assert not service.tasks and len(slack_sdk.messages) == 1
    finally:
        slack_sdk.post_release.set()
        await service.close()


async def test_standalone_lifespan_owns_bot_loops_without_global_slack_token(runtime, monkeypatch):
    from moyai import api

    async def idle(_):
        await asyncio.Future()
    monkeypatch.setattr(api, "dispatcher", idle)
    monkeypatch.setattr(api, "reconcile_workflows", idle)
    app = api.create_app(runtime)
    async with app.router.lifespan_context(app):
        assert len(runtime.bot_slack.tasks) == 3
        assert not runtime.settings.slack_bot_token.get_secret_value()
    assert not runtime.bot_slack.tasks and runtime.bot_slack.stopping.is_set()


async def test_coordinator_background_owns_and_drains_bot_transport(runtime, monkeypatch):
    from moyai import worker
    from moyai.product_lifecycle import ProductRoleLifecycle

    async def idle(_, *, stop=None):
        await stop.wait()
    monkeypatch.setattr(worker, "dispatcher", idle)
    monkeypatch.setattr(worker, "reconcile_workflows", idle)
    life = ProductRoleLifecycle(SimpleNamespace(
        product=object(), product_config=SimpleNamespace(role="coordinator"),
        product_slack=None, bot_slack=runtime.bot_slack,
    ))
    async with life.coordinator_background():
        assert len(runtime.bot_slack.tasks) == 3
    assert not runtime.bot_slack.tasks and runtime.bot_slack.stopping.is_set()

"""Actual native lifecycle with controlled Slack; supplementary, not live E2E."""

import json
from typing import Literal

import pytest
from fastapi import HTTPException
from sqlalchemy import select
from test_bot_restart import restart
from test_bot_shared_coordinator import shared_bot
from test_bot_slack_controls import control, deliveries, waiting_child
from test_bot_slack_inputs import bot_slack, intake, send, slack_sdk

from moyai.bot_contracts import BotControl
from moyai.bot_execution_models import BotSession
from moyai.bot_slack_delivery import BotSlackDelivery
from moyai.contracts import NewMessage
from moyai.models import Session, Turn

__all__ = ["bot_slack", "shared_bot", "slack_sdk"]


@pytest.mark.parametrize("staged", [False, True])
@pytest.mark.parametrize("approval", [False, True])
async def test_recycle_preserves_child_decisions_and_the_new_coordinators_claim(
    runtime, actor, shared_bot, slack_sdk, staged, approval,
):
    root, parent, child = await waiting_child(runtime, shared_bot, approval=approval)
    if staged:
        await BotSlackDelivery(runtime).stage()
    await restart(runtime, actor, shared_bot.bot_id)
    await runtime.database.stopped(root.id)
    fresh = await runtime.database.bot_execution.submit(actor, shared_bot.bot_id, NewMessage(
        prompt="A separate request in the new conversation.", request_key="fresh",
    ))
    assert (await runtime.database.claim_next()).id == fresh.id
    await runtime.admission.prepare(fresh.id)
    await deliveries(runtime)
    action = f"approve {child.id} create-issue" if approval else f"answer {child.id} v2"
    assert any(action.split(" v2")[0] in item["text"] for item in slack_sdk.messages)
    resumed = await send(runtime, shared_bot, control(action))
    assert resumed is not None and resumed.session_id == child.session_id
    assert (await runtime.database.claim_next()).id == resumed.id
    continuation = await runtime.admission.prepare(resumed.id)
    assert continuation.scope.bot.slack == parent.scope.bot.slack
    assert continuation.scope.bot.resources == parent.scope.bot.resources
    if approval:
        results = json.loads(runtime.security.unseal(resumed.deferred_results))
        assert results["approvals"] == {"create-issue": True}
    async with runtime.database.sessions() as db:
        assert (await db.get(Session, fresh.session_id)).active_turn == fresh.id
        assert (await db.get(Session, root.session_id)).status == "stopped"
    await deliveries(runtime)
    assert any("task is continuing" in item["text"] for item in slack_sdk.messages)
    assert all(item["thread_ts"] == "1795900000.000001" for item in slack_sdk.messages)


@pytest.mark.parametrize("order", ["stop_then_recycle", "recycle_then_stop"])
async def test_explicit_stop_blocks_child_decisions_even_when_root_is_recycled(
    runtime, actor, shared_bot, slack_sdk, order,
):
    root, _, child = await waiting_child(runtime, shared_bot)
    if order == "stop_then_recycle":
        await runtime.database.stop(actor, root.session_id)
    await restart(runtime, actor, shared_bot.bot_id)
    if order == "recycle_then_stop":
        await runtime.database.stop(actor, root.session_id)
    await deliveries(runtime)
    assert not any(f"answer {child.id}" in item["text"] for item in slack_sdk.messages)
    with pytest.raises((PermissionError, HTTPException)):
        await send(runtime, shared_bot, control(f"answer {child.id} v2"))
    async with runtime.database.sessions() as db:
        assert (await db.get(Turn, child.id)).status == "waiting"
        assert len(list(await db.scalars(select(Turn)))) == 2


@pytest.mark.parametrize("change", ["pause", "archive", "child_stop"])
async def test_recycle_does_not_restore_revoked_or_cancelled_child_authority(
    runtime, actor, shared_bot, change: Literal["pause", "archive", "child_stop"],
):
    _, _, child = await waiting_child(runtime, shared_bot)
    await restart(runtime, actor, shared_bot.bot_id)
    inbox = await intake(runtime.database, shared_bot.bot_id, control(f"answer {child.id} v2"))
    if change == "child_stop":
        await runtime.database.stop(actor, child.session_id)
    else:
        bot = await runtime.database.bots.read(actor, shared_bot.bot_id)
        await runtime.database.bots.control(actor, bot.id, BotControl(revision=bot.revision, action=change))
    with pytest.raises((PermissionError, HTTPException)):
        await runtime.database.bot_slack_inputs.admit(inbox)


async def test_legacy_stopped_coordinator_has_no_implicit_recycle_permission(runtime, actor, shared_bot, slack_sdk):
    root, _, child = await waiting_child(runtime, shared_bot)
    await restart(runtime, actor, shared_bot.bot_id)
    async with runtime.database.sessions.begin() as db:
        (await db.get(BotSession, root.session_id)).closed_reason = None
    await deliveries(runtime)
    assert not any(f"answer {child.id}" in item["text"] for item in slack_sdk.messages)
    with pytest.raises((PermissionError, HTTPException)):
        await send(runtime, shared_bot, control(f"answer {child.id} v2"))

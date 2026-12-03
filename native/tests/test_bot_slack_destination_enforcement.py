"""Supplementary actual-adapter tests with synthetic Slack HTTP, not live proof."""

import asyncio
import json
from dataclasses import replace

import pytest
import test_product_connections as product_connections
from fastapi import HTTPException
from pydantic_ai import RunContext, RunUsage
from pydantic_ai.models.test import TestModel
from sqlalchemy import select
from test_bot_slack_delivery import current, staged
from test_bot_slack_inputs import bot_slack, intake, message, send
from test_bot_slack_installations import installed, slack_sdk
from test_bot_slack_outbox import outgoing

from moyai.bot_authority import BotSlackDestinationAcceptance
from moyai.bot_contracts import BotControl
from moyai.bot_models import BotChange
from moyai.bot_slack_contracts import BotSlackChannelSelection
from moyai.bot_slack_delivery import BotSlackDestination
from moyai.models import Delivery, SlackInbox

__all__ = ["bot_slack", "outgoing", "slack_sdk"]
bridge = product_connections.bridge


async def test_channel_configuration_requires_consent_before_slack_io(runtime, actor, slack_sdk):
    view = await installed(runtime, actor)
    before = len(slack_sdk.calls)
    with pytest.raises(HTTPException) as denied:
        await runtime.database.bot_slack.select_channels(actor, view.bot_id, BotSlackChannelSelection(
            revision=view.revision, channel_ids=["CPUBLIC1"],
        ))
    assert denied.value.status_code == 422 and len(slack_sdk.calls) == before
    unchanged = await runtime.database.bot_slack.view(actor, view.bot_id)
    assert unchanged.channel_acceptance_required and unchanged.accepted_channels == []
    saved = await runtime.database.bot_slack.select_channels(actor, view.bot_id, BotSlackChannelSelection(
        revision=view.revision, channel_ids=["CPUBLIC1"], acknowledge_channel_readers=True,
    ))
    assert saved.accepted_channels == ["CPUBLIC1"]
    async with runtime.database.sessions() as db:
        change = await db.scalar(select(BotChange).where(
            BotChange.bot_id == view.bot_id, BotChange.action == "slack_channels",
        ))
        assert change.actor_id == actor.id and change.revision == saved.revision
        detail = json.loads(runtime.security.unseal(change.detail))
        assert detail["destination_acceptance"]["channels"] == ["CPUBLIC1"]


@pytest.mark.parametrize("flag", ["is_shared", "is_ext_shared", "is_org_shared", "is_pending_ext_shared"])
async def test_channel_configuration_refuses_unsupported_shared_destinations(runtime, actor, slack_sdk, flag):
    view = await installed(runtime, actor)
    slack_sdk.channels["CPUBLIC1"][flag] = True
    with pytest.raises(HTTPException) as denied:
        await runtime.database.bot_slack.select_channels(actor, view.bot_id, BotSlackChannelSelection(
            revision=view.revision, channel_ids=["CPUBLIC1"], acknowledge_channel_readers=True,
        ))
    assert denied.value.status_code == 409
    assert not any(method == "conversations.join" for method, _ in slack_sdk.calls)
    assert (await runtime.database.bot_slack.view(actor, view.bot_id)).selected_channels == []


@pytest.mark.parametrize("phase", ["info", "join"])
async def test_configuration_does_not_hold_bot_lock_during_slack_io(runtime, actor, slack_sdk, phase):
    view = await installed(runtime, actor)
    slack_sdk.hold_channel = phase
    task = asyncio.create_task(runtime.database.bot_slack.select_channels(actor, view.bot_id, BotSlackChannelSelection(
        revision=view.revision, channel_ids=["CPUBLIC1"], acknowledge_channel_readers=True,
    )))
    try:
        await asyncio.wait_for(slack_sdk.channel_entered.wait(), 5)
        await asyncio.wait_for(runtime.database.bots.control(
            actor, view.bot_id, BotControl(revision=view.revision, action="pause"),
        ), 3)
    finally:
        slack_sdk.channel_release.set()
    with pytest.raises(HTTPException) as stale:
        await task
    assert stale.value.status_code == 409
    assert (await runtime.database.bot_slack.view(actor, view.bot_id)).selected_channels == []
    # A join already dispatched may complete; a pending join cannot start.
    assert any(method == "conversations.join" for method, _ in slack_sdk.calls) == (phase == "join")


async def test_legacy_pending_envelope_cannot_borrow_current_consent(runtime, bot_slack):
    identity = await intake(runtime.database, bot_slack.bot_id, message())
    async with runtime.database.sessions.begin() as db:
        inbox = await db.get(SlackInbox, identity)
        saved = json.loads(runtime.security.unseal(inbox.payload))
        assert saved.pop("destination_acceptance") is not None
        inbox.payload = runtime.security.seal(saved)
    with pytest.raises(PermissionError, match="acceptance changed"):
        await runtime.database.bot_slack_inputs.admit(identity)


async def test_channel_reacceptance_does_not_reauthorize_queued_ingress(runtime, actor, bot_slack):
    identity = await intake(runtime.database, bot_slack.bot_id, message())
    cleared = await runtime.database.bot_slack.select_channels(actor, bot_slack.bot_id, BotSlackChannelSelection(
        revision=bot_slack.revision, channel_ids=[],
    ))
    await runtime.database.bot_slack.select_channels(actor, bot_slack.bot_id, BotSlackChannelSelection(
        revision=cleared.revision, channel_ids=["CPUBLIC1"], acknowledge_channel_readers=True,
    ))
    with pytest.raises(PermissionError, match="acceptance changed"):
        await runtime.database.bot_slack_inputs.admit(identity)
    assert await send(runtime, bot_slack, message(event_id="EvAFTER", stamp="1795900002.000001")) is not None


@pytest.mark.parametrize("kind", ["result", "waiting", "control", "notice"])
async def test_all_reply_destinations_inherit_original_consent(runtime, bot_slack, kind):
    turn = await send(runtime, bot_slack, message())
    async with runtime.database.sessions() as db:
        authority, _ = await runtime.database.bot_execution.authorize(db, turn)
        accepted = authority.slack.destination_acceptance
        assert accepted == BotSlackDestinationAcceptance(revision=bot_slack.revision)
        for part in [0, 1]:
            destination = BotSlackDestination.for_authority(authority, part, kind=kind)
            assert destination.destination_acceptance == accepted
        earlier = replace(authority, slack=replace(authority.slack, destination_acceptance=None))
        with pytest.raises(PermissionError, match="acceptance changed"):
            await runtime.database.bot_slack_inputs.origin(db, earlier)


async def test_queued_reply_without_its_consent_is_suppressed_before_post(runtime, bot_slack, slack_sdk):
    transport, rows = await staged(runtime, bot_slack)
    async with runtime.database.sessions.begin() as db:
        row = await db.get(Delivery, rows[0].id)
        saved = json.loads(row.destination)
        assert saved.pop("destination_acceptance") is not None
        row.destination = json.dumps(saved)
    await transport.deliver(await current(runtime, rows[0]))
    assert (await current(runtime, rows[0])).status == "suppressed" and not slack_sdk.messages


async def test_explicit_destination_requires_its_original_acceptance(runtime, outgoing):
    outbox, prepared = outgoing
    _, target = await outbox.resolve(prepared.scope, "CPUBLIC1")
    assert target.destination_acceptance is not None
    async with runtime.database.sessions() as db:
        await outbox.authorize_target(db, target)
        with pytest.raises(PermissionError, match="acceptance changed"):
            await outbox.authorize_target(db, target.model_copy(update={"destination_acceptance": None}))


async def test_inflight_send_releases_authority_lock_and_retains_receipt(runtime, actor, bot_slack, slack_sdk):
    transport, rows = await staged(runtime, bot_slack)
    slack_sdk.post_mode = "hold"
    task = asyncio.create_task(transport.deliver(rows[0]))
    try:
        await asyncio.wait_for(slack_sdk.post_entered.wait(), 5)
        await asyncio.wait_for(runtime.database.bot_slack.select_channels(
            actor, bot_slack.bot_id, BotSlackChannelSelection(revision=bot_slack.revision, channel_ids=[]),
        ), 3)
    finally:
        slack_sdk.post_release.set()
    await task
    assert (await current(runtime, rows[0])).status == "sent"
    assert len(slack_sdk.messages) == 1


async def test_multipart_continuation_rechecks_channel_consent(runtime, actor, bot_slack, slack_sdk):
    transport, rows = await staged(runtime, bot_slack, "An isolated multipart message. " * 2000)
    rows.sort(key=lambda row: json.loads(row.destination)["part"])
    assert len(rows) >= 2
    await transport.deliver(rows[0])
    await runtime.database.bot_slack.select_channels(
        actor, bot_slack.bot_id, BotSlackChannelSelection(revision=bot_slack.revision, channel_ids=[]),
    )
    await transport.deliver(rows[1])
    assert (await current(runtime, rows[0])).status == "sent"
    assert (await current(runtime, rows[1])).status == "suppressed"
    assert len(slack_sdk.messages) == 1


@pytest.mark.parametrize("flag", ["is_shared", "is_ext_shared", "is_org_shared", "is_pending_ext_shared"])
async def test_reply_checks_provider_channel_exposure_before_post(runtime, bot_slack, slack_sdk, flag):
    transport, rows = await staged(runtime, bot_slack)
    slack_sdk.channels["CPUBLIC1"][flag] = True
    await transport.deliver(rows[0])
    assert (await current(runtime, rows[0])).status == "suppressed" and not slack_sdk.messages


@pytest.mark.parametrize("code,http_status", [
    ("fatal_error", 200), ("internal_error", 200), ("unreviewed_error", 200),
    ("not_in_channel", 408), ("ratelimited", 408), ("fatal_error", 503),
])
async def test_ambiguous_slack_errors_preserve_evidence_and_forbid_resend(runtime, bot_slack, slack_sdk, code, http_status):
    transport, rows = await staged(runtime, bot_slack)
    slack_sdk.post_error, slack_sdk.post_error_status = code, http_status
    await transport.deliver(rows[0])
    saved = await current(runtime, rows[0])
    assert saved.status == "sending"
    assert json.loads(runtime.security.unseal(saved.receipt)) == {
        "error": code, "http_status": http_status, "outcome": "unknown",
    }
    slack_sdk.post_error = None
    await transport.deliver(saved)
    await transport.reconcile(saved)
    assert (await current(runtime, saved)).status == "sending"
    assert sum(method == "chat.postMessage" for method, _ in slack_sdk.calls) == 1


async def test_bot_cannot_borrow_legacy_organization_sender_even_with_a_writable_grant(bridge, outgoing):
    product_connections.save(bridge, "slack", bot={
        "access_token": "synthetic-bot-only", "bot_user_id": "UBOT00001",
        "team": {"id": "TTEST0001"}, "scope": "chat:write",
    })
    ordinary = await product_connections.scope_for(bridge, "slack")
    grant = ordinary.grants[0]
    _, admitted = outgoing
    scope = replace(ordinary, bot=admitted.scope.bot)
    ctx = RunContext(deps=scope, model=TestModel(), usage=RunUsage())
    tools = await bridge._canonical_tools(scope, grant).get_tools(ctx)
    assert "channel" in tools and "thread" in tools
    assert "me" not in tools and "send" not in tools
    ordinary_tools = await bridge._canonical_tools(ordinary, grant).get_tools(replace(ctx, deps=ordinary))
    assert "me" in ordinary_tools and "send" in ordinary_tools
    for name, args in [("slack_me", {}), ("slack_send", {"channel": "me", "text": "Must not dispatch."})]:
        with pytest.raises(PermissionError, match="bot's own Slack app"):
            await bridge.execution.tool(scope, grant, name, args)

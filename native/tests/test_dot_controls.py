"""Saved owner controls and activity explanations through their actual services."""

from dataclasses import replace
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest
from pydantic_ai import RunContext, RunUsage
from pydantic_ai.exceptions import ToolFailed
from pydantic_ai.models.test import TestModel
from sqlalchemy import select, update
from test_dot_discovery import publish, research
from test_personal_dot import observer

from moyai.contracts import NewMessage, NewSession
from moyai.dot_contracts import DotItemEdit
from moyai.dot_models import DotDiscoveryTurn, DotItem, DotSlackConversation
from moyai.dot_status import read
from moyai.dot_tools import DotTools
from moyai.models import Connection, Effect, Turn


async def finding(runtime, actor, *, coverage="complete", notify=True):
    destination, connection, _, prepared = await observer(runtime, actor, discovery=True)
    _, conversation = await research(runtime, prepared, coverage=coverage)
    await publish(runtime, prepared, conversation, notify=notify)
    item = (await runtime.database.dots.discovery.list(actor)).items[0]
    return destination, connection, prepared, item


async def human(runtime, actor, destination):
    turn = await runtime.database.admission.submit(actor, destination, NewMessage(
        prompt="Dismiss the customer reply follow-up.", request_key=uuid4().hex,
    ))
    await runtime.database.claim_batch(20)
    prepared = await runtime.database.admission.prepare(turn.id)
    return RunContext(
        deps=prepared.scope, model=TestModel(), usage=RunUsage(),
        run_id=prepared.scope.root_run_id, tool_call_id="owner-edit", messages=[],
    )


@pytest.mark.parametrize("state", ["dismissed", "resolved", "open", "snoozed"])
async def test_chat_control_commits_the_same_item_as_following_and_replays_once(runtime, actor, state):
    destination, _, _, item = await finding(runtime, actor)
    ctx = await human(runtime, actor, destination)
    controls = DotTools(runtime.database)
    assert await controls.available(ctx.deps, ctx.run_id)
    tools = controls.tools.tools
    assert (await tools["dot_get_item"].function(ctx, item.id)) == item
    change = DotItemEdit(
        revision=item.revision, state=state,
        snoozed_until=datetime.now(UTC) + timedelta(hours=3) if state == "snoozed" else None,
    )
    first = await tools["dot_update_item"].function(ctx, item.id, change)
    again = await tools["dot_update_item"].function(ctx, item.id, change)
    assert first == again
    assert first.state == state and first.revision == item.revision + 1
    assert (await runtime.database.dots.discovery.list(actor)).items[0] == first
    async with runtime.database.sessions() as db:
        assert len(list(await db.scalars(select(Effect)))) == 1
        row = await db.get(DotItem, item.id)
        assert row.owner_revision == 1


async def test_receipt_cannot_be_reused_for_a_different_choice(runtime, actor):
    destination, _, _, item = await finding(runtime, actor)
    ctx = await human(runtime, actor, destination)
    edit = DotTools(runtime.database).tools.tools["dot_update_item"].function
    await edit(ctx, item.id, DotItemEdit(revision=item.revision, state="dismissed"))
    with pytest.raises(ToolFailed, match="another item change"):
        await edit(ctx, item.id, DotItemEdit(revision=item.revision, state="resolved"))


async def test_stale_chat_choice_cannot_overwrite_a_newer_ui_edit(runtime, actor):
    destination, _, _, item = await finding(runtime, actor)
    ctx = await human(runtime, actor, destination)
    await runtime.database.dots.discovery.edit(actor, item.id, DotItemEdit(revision=item.revision, state="resolved"))
    with pytest.raises(ToolFailed, match="changed"):
        await DotTools(runtime.database).tools.tools["dot_update_item"].function(
            ctx, item.id, DotItemEdit(revision=item.revision, state="dismissed"),
        )
    assert (await runtime.database.dots.discovery.list(actor)).items[0].state == "resolved"


@pytest.mark.parametrize("scope_change", [
    {"delegation_depth": 1}, {"delegation_generated": True}, {"attention": True},
    {"discovery": True}, {"swarm_id": "another-agent"}, {"goal_generation": 1},
])
async def test_generated_context_cannot_read_or_mutate_controls(runtime, actor, scope_change):
    destination, _, _, item = await finding(runtime, actor)
    ctx = await human(runtime, actor, destination)
    ctx.deps = replace(ctx.deps, **scope_change)
    controls = DotTools(runtime.database)
    assert not await controls.available(ctx.deps, ctx.run_id)
    with pytest.raises(PermissionError):
        await controls.tools.tools["dot_update_item"].function(
            ctx, item.id, DotItemEdit(revision=item.revision, state="dismissed"),
        )


async def test_controls_are_unavailable_in_an_ordinary_private_chat(runtime, actor):
    session = await runtime.database.create_session(actor, NewSession(visibility="private"))
    ctx = await human(runtime, actor, session.id)
    controls = DotTools(runtime.database)
    assert not await controls.available(ctx.deps, ctx.run_id)
    with pytest.raises(PermissionError):
        await controls.tools.tools["dot_list_items"].function(ctx)


async def test_owners_linked_private_slack_conversation_can_use_following_controls(runtime, actor):
    destination, _, _, item = await finding(runtime, actor)
    session = await runtime.database.create_session(actor, NewSession(visibility="private"))
    async with runtime.database.sessions.begin() as db:
        db.add(DotSlackConversation(session_id=session.id, dot_session_id=destination))
    ctx = await human(runtime, actor, session.id)
    controls = DotTools(runtime.database)
    assert await controls.available(ctx.deps, ctx.run_id)
    changed = await controls.tools.tools["dot_update_item"].function(
        ctx, item.id, DotItemEdit(revision=item.revision, state="dismissed"),
    )
    assert changed.state == "dismissed"


async def test_account_revocation_hides_item_and_prevents_receipt_replay(runtime, actor):
    destination, connection, _, item = await finding(runtime, actor)
    ctx = await human(runtime, actor, destination)
    edit = DotTools(runtime.database).tools.tools["dot_update_item"].function
    change = DotItemEdit(revision=item.revision, state="dismissed")
    await edit(ctx, item.id, change)
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(Connection).where(Connection.id == connection.id).values(enabled=False))
    with pytest.raises((PermissionError, ToolFailed)):
        await edit(ctx, item.id, change)
    assert not (await runtime.database.dots.discovery.list(actor)).items


@pytest.mark.parametrize("tool_name", ["dot_list_items", "dot_get_item", "dot_attention_status"])
async def test_stop_during_a_read_prevents_releasing_private_results(runtime, actor, monkeypatch, tool_name):
    import moyai.dot_tools as module

    destination, _, _, item = await finding(runtime, actor)
    ctx = await human(runtime, actor, destination)
    discovery = runtime.database.dots.discovery
    if tool_name == "dot_attention_status":
        target, method = module, "read_activity"
    else:
        target, method = discovery, "list" if tool_name == "dot_list_items" else "owned_item"
    original = getattr(target, method)

    async def stop_after_read(*args, **kwargs):
        result = await original(*args, **kwargs)
        await runtime.database.stop(actor, destination)
        return result

    monkeypatch.setattr(target, method, stop_after_read)
    tool = DotTools(runtime.database).tools.tools[tool_name].function
    with pytest.raises(PermissionError, match="stopped or superseded"):
        await tool(ctx, item.id) if tool_name == "dot_get_item" else await tool(ctx)


@pytest.mark.parametrize("tool_name", ["dot_list_items", "dot_get_item", "dot_attention_status"])
@pytest.mark.parametrize("change", ["revoke", "replace", "revise"])
@pytest.mark.parametrize("timing", ["source_read", "release"])
async def test_account_change_during_read_prevents_releasing_private_results(
    runtime, actor, monkeypatch, tool_name, change, timing,
):
    import moyai.dot_tools as module

    destination, connection, _, item = await finding(runtime, actor)
    ctx = await human(runtime, actor, destination)
    # Saved findings may use proactive accounts absent from the chat's grants.
    assert ctx.deps.grants == []
    controls = DotTools(runtime.database)
    discovery = runtime.database.dots.discovery
    if tool_name == "dot_attention_status":
        target, method = module, "read_activity"
    else:
        target, method = discovery, "list" if tool_name == "dot_list_items" else "owned_item"
    original_read = getattr(target, method)
    original_caller = controls.caller
    reads = calls = changes = 0

    async def change_account():
        nonlocal changes
        changes += 1
        async with runtime.database.sessions.begin() as db:
            values = (
                {"enabled": False} if change == "revoke" else
                # A replacement must also be rejected without a revision bump.
                {"credential": runtime.security.seal("replacement-test-account")} if change == "replace" else
                {"revision": Connection.revision + 1}
            )
            await db.execute(update(Connection).where(Connection.id == connection.id).values(**values))

    async def read_once(*args, **kwargs):
        nonlocal reads
        reads += 1
        result = await original_read(*args, **kwargs)
        if timing == "source_read":
            await change_account()
        return result

    async def caller(*args, **kwargs):
        nonlocal calls
        calls += 1
        if calls == 2 and timing == "release":
            # The source transaction has closed before release authorization.
            await change_account()
        return await original_caller(*args, **kwargs)

    monkeypatch.setattr(target, method, read_once)
    monkeypatch.setattr(controls, "caller", caller)
    tool = controls.tools.tools[tool_name].function
    with pytest.raises(ToolFailed):
        await tool(ctx, item.id) if tool_name == "dot_get_item" else await tool(ctx)
    assert reads == changes == 1


async def test_partial_check_reports_a_successful_read_without_claiming_complete_coverage(runtime, actor):
    _, connection, _, _ = await finding(runtime, actor, coverage="partial")
    status = await read(runtime.database, actor, None)
    check = status.checks[0]
    assert check.status == "completed" and check.coverage == "partial" and check.notified
    assert check.accounts[0].connection_id == connection.id
    assert check.accounts[0].read_status == "checked"
    assert "unchecked" in check.explanation


async def test_older_snapshot_does_not_invent_a_successful_account_read(runtime, actor):
    _, _, prepared, _ = await finding(runtime, actor)
    async with runtime.database.sessions.begin() as db:
        row = await db.get(DotDiscoveryTurn, prepared.scope.turn_id)
        import json
        payload = json.loads(runtime.security.unseal(row.snapshot))
        payload.pop("checked_accounts")
        row.snapshot = runtime.security.seal(json.dumps(payload))
    check = (await read(runtime.database, actor, None)).checks[0]
    assert check.accounts[0].read_status == "unknown"


async def test_activity_hides_replaced_account_and_redacts_raw_errors(runtime, actor):
    _, connection, prepared, _ = await finding(runtime, actor)
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(Connection).where(Connection.id == connection.id).values(
            credential=runtime.security.seal("different-private-account"),
        ))
        await db.execute(update(Turn).where(Turn.id == prepared.scope.turn_id).values(
            status="failed", error="UsageLimitExceeded: private-provider-text",
        ))
    status = await read(runtime.database, actor, None)
    assert status.checks[0].accounts == []
    assert status.checks[0].unavailable_account_count == 1
    assert "usage limit" in status.checks[0].explanation
    assert "private-provider-text" not in status.model_dump_json()

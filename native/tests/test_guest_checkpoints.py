"""Trusted graph/files boundary contract, independent of AWS transport tests."""
from dataclasses import replace

import pytest
from pydantic_ai.messages import ModelResponse, ToolCallPart, ToolReturnPart
from sqlalchemy import select
from temporalio.exceptions import ApplicationError
from test_guest_execution import start

from moyai.computer import lease
from moyai.effects import EffectReceipts
from moyai.guest_checkpoints import GuestCheckpoints
from moyai.guest_contracts import GuestOperationConflict
from moyai.guest_models import GuestNamespace
from moyai.guest_tool_receipts import GuestToolReceipt
from moyai.maintenance_workspace import wait_reason
from moyai.models import Event, new_id


@pytest.fixture
async def admitted(runtime, active):
    cred, scope, workspace = await start(runtime, active)
    async with runtime.database.sessions.begin() as db:
        db.add(GuestNamespace(execution_id=cred.execution_id, namespace=f"moyai-guest-{cred.execution_id}",
                              namespace_id=new_id()))
    return scope, workspace, GuestCheckpoints(runtime.database)


async def test_capture_reuses_verified_files_only_for_exact_root_boundary(runtime, admitted):
    scope, workspace, points = admitted
    captures = []

    async def snap(ref):
        captures.append(ref)
        return "verified-files"

    first = await points.capture(scope, snap)
    assert first == await points.capture(scope, snap) == await points.matching(scope)
    assert captures == [workspace]
    # Binding an idempotent provider request alone does not change the files.
    guests, objects = runtime.database.guests, runtime.objects
    await guests.bind_model(scope, "a" * 64)
    assert await points.matching(scope) == first
    await guests.publish_model(scope, objects, ModelResponse(parts=[
        ToolCallPart("read_file", {"path": "note"}, tool_call_id="read"),
    ], finish_reason="tool_call"))
    with pytest.raises(GuestOperationConflict):
        await points.matching(scope)
    selected, _, _ = await guests.selected_call(scope, objects, "read", kind="tool")
    await guests.retain_tool_result(selected, objects, GuestToolReceipt(ToolReturnPart("read_file", "data", "read")))
    next_op = await guests.next_model(scope, objects)
    current = replace(scope, guest=replace(scope.guest, operation_id=next_op.id))
    with pytest.raises(GuestOperationConflict):
        await points.matching(current)
    assert (await points.capture(current, snap)).frontier.operation == next_op.id
    assert captures == [workspace, workspace]


@pytest.mark.parametrize("change", ["stop", "human_revision", "namespace", "namespace_deleted"])
async def test_changed_authority_while_snapshot_uploads_cannot_publish(runtime, actor, admitted, change):
    scope, _, points = admitted

    async def snapshot(_):
        if change == "stop":
            await runtime.database.stop(actor, scope.session_id)
        elif change == "human_revision":
            client = new_id()
            await lease(runtime, scope.session_id, actor, "claim", client)
            await lease(runtime, scope.session_id, actor, "release", client)
        else:
            async with runtime.database.sessions.begin() as db:
                namespace = await db.get(GuestNamespace, scope.guest.execution_id)
                if change == "namespace_deleted":
                    namespace.namespace_deleted_at = "2026-01-01T00:00:00+00:00"
                else:
                    namespace.namespace_id = new_id()
        return "stale-files"

    if change == "human_revision":
        with pytest.raises(ApplicationError) as error:
            await points.capture(scope, snapshot)
        assert wait_reason(error.value) == "workspace_in_use"
        await runtime.database.authorize_scope(scope)
    else:
        with pytest.raises(PermissionError):
            await points.capture(scope, snapshot)
    async with runtime.database.sessions() as db:
        assert await db.scalar(select(Event.id).where(Event.kind == "guest_workspace_boundary")) is None


async def test_effect_reserved_while_uploading_blocks_both_publication_and_reuse(runtime, admitted):
    scope, _, points = admitted

    async def reserve_while_uploading(_):
        await EffectReceipts(runtime.database).reserve(scope, new_id(), "shell", {"command": "echo test"})
        return "files-before-the-effect"

    with pytest.raises(ApplicationError) as error:
        await points.capture(scope, reserve_while_uploading)
    assert wait_reason(error.value) == "workspace_uncertain_effect"
    with pytest.raises(ApplicationError) as error:
        await points.matching(scope)
    assert wait_reason(error.value) == "workspace_uncertain_effect"
    async with runtime.database.sessions() as db:
        assert await db.scalar(select(Event.id).where(Event.kind == "guest_workspace_boundary")) is None

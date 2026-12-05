"""Trusted graph/files boundary contract, independent of AWS transport tests."""
from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart
from pydantic_ai.workspaces import WorkspaceRef, WorkspaceUnavailableError
from sqlalchemy import select
from temporalio.exceptions import ApplicationError
from test_guest_execution import start

from moyai.computer import lease
from moyai.effects import EffectReceipts
from moyai.guest_checkpoints import GuestCheckpoints
from moyai.guest_contracts import GuestAccessDenied, GuestOperationConflict
from moyai.guest_models import GuestNamespace
from moyai.guest_supervisor import GuestSupervisor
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


@pytest.mark.parametrize("retained_answer", [False, True])
async def test_replacement_keeps_temporal_and_operation_identity_but_revokes_old_grant(runtime, admitted, retained_answer):
    scope, workspace, points = admitted
    guests = runtime.database.guests
    old = await guests.renew(scope)

    async def snapshot(_):
        return "verified-files"

    saved = await points.capture(scope, snapshot)
    if retained_answer:
        await guests.bind_model(scope, "a" * 64)
        await guests.publish_model(scope, runtime.objects, ModelResponse(parts=[TextPart("retained")], finish_reason="stop"))
    assert await points.for_replacement(scope) == saved
    new = WorkspaceRef(provider="lambda", id="lambda:us-east-1:replacement")
    binding = await points.adopt(scope, saved, new)
    current = replace(scope, guest=binding)
    assert binding.operation_id == old.model_operation_id and binding.execution_id == old.execution_id
    assert binding.incarnation != old.incarnation and await guests.workspace(current) == new != workspace
    with pytest.raises(GuestAccessDenied):
        await guests.resolve(old.execution_id, old.token.get_secret_value(), old.model_operation_id)
    fresh = await guests.renew(current)
    assert old.token != fresh.token and old.root_id == fresh.root_id
    assert await guests.resolve(fresh.execution_id, fresh.token.get_secret_value(), fresh.model_operation_id) == current
    again = await points.for_replacement(current)
    assert again.files == saved.files and again.frontier.namespace_id == saved.frontier.namespace_id
    if retained_answer:
        assert (await guests.completed(current, runtime.objects)).output == "retained"


@pytest.mark.parametrize("change", ["stop", "effect", "proposal", "human"])
async def test_change_during_provider_restore_cannot_adopt_or_issue_credentials(runtime, actor, admitted, change):
    scope, _, points = admitted

    async def snapshot(_):
        return "verified-files"

    saved = await points.capture(scope, snapshot)
    if change == "effect":
        await EffectReceipts(runtime.database).reserve(scope, new_id(), "shell", {"command": "write"})
    elif change == "stop":
        await runtime.database.stop(actor, scope.session_id)
    elif change == "human":
        client = new_id()
        await lease(runtime, scope.session_id, actor, "claim", client)
        await lease(runtime, scope.session_id, actor, "release", client)
    else:
        guests = runtime.database.guests
        await guests.bind_model(scope, "a" * 64)
        await guests.publish_model(scope, runtime.objects, ModelResponse(parts=[
            ToolCallPart("shell", {"command": "write"}, tool_call_id="write"),
        ], finish_reason="tool_call"))
    with pytest.raises((PermissionError, ApplicationError)):
        await points.adopt(scope, saved, WorkspaceRef(provider="lambda", id="lambda:us-east-1:new"))
    assert await runtime.database.guests.binding_for_cleanup(replace(scope, guest=None)) == scope.guest


@pytest.mark.parametrize("prior_state", ["TERMINATING", "unreachable", "terminated-during-create", "ambiguous-create"])
async def test_only_provider_confirmed_loss_can_advance_a_restore_attempt(runtime, admitted, monkeypatch, prior_state):
    scope, _, points = admitted
    await points.capture(scope, AsyncMock(return_value="verified-files"))
    control = Mock()
    control.get_if_present = AsyncMock(return_value=SimpleNamespace(vm={"state": "TERMINATING"}))
    control.create = AsyncMock()
    supervisor = GuestSupervisor(control, SimpleNamespace(database=runtime.database), Mock(),
                                 runtime.objects, broker_url="https://guest.test")
    if prior_state == "TERMINATING":
        assert (await supervisor.observe(scope, probe=True, renew=False)).binding == scope.guest
        control.create.assert_not_awaited()
        return
    if prior_state == "unreachable":
        control.get_if_present.side_effect = TimeoutError
        with pytest.raises(TimeoutError):
            await supervisor.observe(scope, probe=True, renew=False)
        control.create.assert_not_awaited()
        return
    control.get_if_present.return_value = None
    replacement = SimpleNamespace(id="lambda:us-east-1:restored")
    control.create.side_effect = [WorkspaceUnavailableError("launch unavailable"), replacement]
    control.launch_terminated = AsyncMock(return_value=prior_state == "terminated-during-create")
    monkeypatch.setattr("moyai.guest_supervisor.protected_computer", AsyncMock(return_value=replacement))
    monkeypatch.setattr(supervisor, "_bootstrap", AsyncMock())
    if prior_state == "ambiguous-create":
        with pytest.raises(WorkspaceUnavailableError):
            await supervisor.observe(scope, probe=True, renew=False)
        assert control.create.await_count == 1
    else:
        observed = await supervisor.observe(scope, probe=True, renew=False)
        assert observed.binding.incarnation != scope.guest.incarnation
        calls = control.create.await_args_list
        assert len(calls) == 2 and calls[0].args != calls[1].args
        assert calls[0].kwargs == calls[1].kwargs == {"checkpoint": "verified-files"}

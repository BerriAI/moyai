"""Placement is server-owned and cannot fall through to a central model call."""

from __future__ import annotations

import asyncio
from dataclasses import replace
from unittest.mock import AsyncMock

import pytest
from pydantic import TypeAdapter
from pydantic_ai.durable_exec.temporal import PydanticAIPlugin
from pydantic_ai.messages import ModelResponse, TextPart
from pydantic_ai.workspaces import WorkspaceRef, WorkspaceUnavailableError
from temporalio.client import WorkflowFailureError
from temporalio.converter import DataConverter
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Replayer
from test_guest_execution import start

from moyai.contracts import GuestObservation, PreparedTurn, RunScope
from moyai.guest_contracts import GuestBinding
from moyai.guest_lifecycle import assign_execution, session_computer
from moyai.models import Session
from moyai.settings import Settings
from moyai.storage import EncryptedPayloadCodec
from moyai.worker import make_worker
from moyai.worker_capacity import ActivityCapacity
from moyai.workflow import TurnWorkflow


@pytest.mark.parametrize(
    ("mode", "installed", "saved", "expected"),
    [
        ("existing", "lambda", None, "lambda_guest"),
        ("existing", "modal", "lambda", "lambda_guest"),
        ("existing", "lambda", "modal", "central"),
        ("existing", "lambda", "kubernetes", "central"),
        ("existing", "modal", None, "central"),
        ("standalone", "lambda", None, "central"),
        ("standalone", "modal", "lambda", "central"),
    ],
)
def test_ordinary_chat_placement_uses_recorded_computer(mode, installed, saved, expected):
    prepared = PreparedTurn(
        RunScope("session", "turn", "actor", "model"),
        "Text only.",
        workspace={"provider": saved, "id": "prior"} if saved else None,
    )
    assign_execution(prepared, Settings(_env_file=None, product_mode=mode, sandbox_provider=installed))
    assert prepared.execution == expected


def test_old_preparation_and_structured_reviews_retain_their_execution():
    old = TypeAdapter(PreparedTurn).validate_python(
        {
            "scope": {"session_id": "s", "turn_id": "t", "actor_id": "a", "model": "m"},
            "prompt": "p",
        }
    )
    assert old.execution == "central"
    for values in ({"attention": True}, {"discovery": True}, {"responsibility_id": "review"}):
        prepared = replace(old, scope=replace(old.scope, **values))
        assign_execution(prepared, Settings(_env_file=None, product_mode="existing", sandbox_provider="lambda"))
        assert prepared.execution == "central"


async def test_existing_session_vm_is_reused_without_another_launch(runtime, active):
    prepared = active[2]
    ref = WorkspaceRef(provider="lambda", id="lambda:us-east-1:test")
    control = AsyncMock()
    control.create.return_value.id = ref.id
    assert await session_computer(runtime, control, prepared) == ref
    assert await session_computer(runtime, control, prepared) == ref
    control.create.assert_awaited_once()
    async with runtime.database.sessions() as db:
        assert (
            await db.get(Session, prepared.scope.session_id)
        ).workspace_scope == prepared.scope.workspace_key


@pytest.mark.parametrize("revoke", ["retire", "replace", "stop"])
async def test_guest_result_read_before_revocation_cannot_publish(runtime, active, actor, revoke):
    _, scope, _ = await start(runtime, active)
    guests = runtime.database.guests
    await guests.bind_model(scope, "a" * 64)
    await guests.publish_model(
        scope, runtime.objects, ModelResponse(parts=[TextPart("private result")], finish_reason="stop")
    )
    answer = await guests.completed(scope, runtime.objects)
    if revoke == "retire":
        await guests.retire(scope)
    elif revoke == "replace":
        await runtime.database.save_workspace_reference(
            active[2].scope, {"provider": "lambda", "id": "replacement"}
        )
    else:
        await runtime.database.stop(actor, scope.session_id)
    assert not await runtime.database.save_result(
        scope,
        conversation=answer.conversation,
        output=answer.output,
        workspace=answer.workspace,
        usage=answer.usage,
    )
    async with runtime.database.sessions() as db:
        assert (await db.get(Session, scope.session_id)).conversation is None


@pytest.mark.parametrize("operator_setting", [None, False])
async def test_unready_lambda_chat_never_schedules_central_model(runtime, active, operator_setting):
    runtime.settings.sandbox_provider = "lambda"
    runtime.settings.product_mode = "existing"
    runtime.settings.guest_execution_enabled = operator_setting
    turn = active[1]
    env = await WorkflowEnvironment.start_local(
        plugins=[PydanticAIPlugin()],
        data_converter=DataConverter(
            payload_codec=EncryptedPayloadCodec(runtime.security, runtime.objects),
        ),
    )
    async with env:
        runtime.client = env.client
        async with make_worker(runtime):
            handle = await env.client.start_workflow(
                TurnWorkflow.run, turn.id, id=turn.workflow_id, task_queue=runtime.settings.temporal_queue
            )
            with pytest.raises(WorkflowFailureError):
                await asyncio.wait_for(handle.result(), timeout=45)
        history = await handle.fetch_history()
        names = [
            e.activity_task_scheduled_event_attributes.activity_type.name
            for e in history.events
            if e.HasField("activity_task_scheduled_event_attributes")
        ]
        assert "moyai_guest_launch_v1" in names and "moyai_guest_release_v1" in names
        assert not any("model_request" in name for name in names)
        await Replayer(
            workflows=[TurnWorkflow],
            plugins=[PydanticAIPlugin()],
            interceptors=[ActivityCapacity()],
            data_converter=env.client.data_converter,
        ).replay_workflow(history)


@pytest.mark.parametrize("provider_observation", ["terminated", "unconfirmed", "stopped"])
async def test_first_allocation_retries_only_confirmed_loss_of_an_active_turn(runtime, active, actor, provider_observation):
    prepared = active[2]
    control, vm = AsyncMock(), AsyncMock()
    vm.id = "lambda:us-east-1:recovered-at-boot"
    control.create.side_effect = [WorkspaceUnavailableError("boot failed"), vm]

    async def observe(_name):
        if provider_observation == "stopped":
            await runtime.database.stop(actor, prepared.scope.session_id)
        return provider_observation != "unconfirmed"

    control.launch_terminated.side_effect = observe
    if provider_observation == "terminated":
        assert (await session_computer(runtime, control, prepared)).id == vm.id
        first, second = control.create.await_args_list
        assert second.args == (first.args[0] + ":retry:1",)
        assert (await session_computer(runtime, control, prepared)).id == vm.id
        assert control.create.await_count == 2
    else:
        with pytest.raises(PermissionError if provider_observation == "stopped" else WorkspaceUnavailableError):
            await session_computer(runtime, control, prepared)
        assert control.create.await_count == 1


async def test_stop_during_allocation_reconciles_the_unowned_vm(runtime, active, actor):
    entered, resume = asyncio.Event(), asyncio.Event()
    prepared = active[2]
    vm = AsyncMock()
    vm.id = "lambda:us-east-1:stop-before-attach"

    async def create(name, *, checkpoint):
        entered.set()
        await resume.wait()
        return vm

    control = AsyncMock()
    control.create.side_effect = create
    launch = asyncio.create_task(session_computer(runtime, control, prepared))
    await asyncio.wait_for(entered.wait(), timeout=5)
    await runtime.database.stop(actor, prepared.scope.session_id)
    launch.cancel()
    resume.set()
    with pytest.raises((PermissionError, asyncio.CancelledError)):
        await asyncio.wait_for(launch, timeout=5)
    vm.terminate.assert_awaited_once()
    async with runtime.database.sessions() as db:
        assert (await db.get(Session, prepared.scope.session_id)).workspace is None


async def test_coordinator_settles_a_broker_verified_receipt_without_running_an_agent(
    runtime, active, monkeypatch
):
    """Exercise workflow commands and settlement; this is not provider E2E proof."""
    from pydantic_ai.messages import ModelRequest
    from temporalio import activity

    from moyai.activities import ACTIVITIES
    from moyai.models import Turn

    turn = active[1]
    runtime.settings.sandbox_provider = "lambda"
    runtime.settings.product_mode = "existing"
    guests = runtime.database.guests
    ref = WorkspaceRef(provider="lambda", id="test:session-computer")
    control = AsyncMock()
    control.create.return_value.id = ref.id
    runtime.database.answers.snapshots = AsyncMock()
    runtime.database.answers.snapshots.capture.return_value = "test:checkpoint"

    @activity.defn(name="moyai_guest_launch_v1")
    async def admitted(prepared: PreparedTurn) -> GuestBinding:
        assert prepared.execution == "lambda_guest"
        await session_computer(runtime, control, prepared)
        cred = await guests.start(
            prepared.scope, ref, messages=[ModelRequest.user_text_prompt(prepared.prompt)]
        )
        return GuestBinding(cred.execution_id, cred.incarnation, cred.model_operation_id)

    @activity.defn(name="moyai_guest_observe_v1")
    async def retained(scope: RunScope, probe: bool, renew: bool) -> GuestObservation:
        await guests.bind_model(scope, "b" * 64)
        await guests.publish_model(
            scope, runtime.objects, ModelResponse(parts=[TextPart("Retained answer")], finish_reason="stop")
        )
        assert scope.guest
        return GuestObservation(scope.guest, await guests.completed(scope, runtime.objects))

    @activity.defn(name="moyai_guest_release_v1")
    async def retire(scope: RunScope) -> None:
        binding = await guests.binding_for_cleanup(scope)
        assert binding is not None
        assert await guests.retire(replace(scope, guest=binding)) == ref

    replacements = {
        activity._Definition.must_from_callable(fn).name: fn for fn in (admitted, retained, retire)
    }
    monkeypatch.setattr(
        "moyai.worker.ACTIVITIES",
        [replacements.get(activity._Definition.must_from_callable(fn).name, fn) for fn in ACTIVITIES],
    )
    async with await WorkflowEnvironment.start_local(
        plugins=[PydanticAIPlugin()],
        data_converter=DataConverter(
            payload_codec=EncryptedPayloadCodec(runtime.security, runtime.objects),
        ),
    ) as env:
        runtime.client = env.client
        async with make_worker(runtime):
            handle = await env.client.start_workflow(
                TurnWorkflow.run, turn.id, id=turn.workflow_id, task_queue=runtime.settings.temporal_queue
            )
            assert (await asyncio.wait_for(handle.result(), timeout=45))["status"] == "completed"
        hist = await handle.fetch_history()
        scheduled = [
            e.activity_task_scheduled_event_attributes.activity_type.name
            for e in hist.events
            if e.HasField("activity_task_scheduled_event_attributes")
        ]
        assert (
            scheduled.index("moyai_guest_launch_v1")
            < scheduled.index("moyai_guest_observe_v1")
            < scheduled.index("moyai_save_answer_v1")
            < scheduled.index("moyai_guest_release_v1")
        )
        assert not any("model_request" in n for n in scheduled)
        await Replayer(
            workflows=[TurnWorkflow],
            interceptors=[ActivityCapacity()],
            plugins=[PydanticAIPlugin()],
            data_converter=env.client.data_converter,
        ).replay_workflow(hist)
    async with runtime.database.sessions() as db:
        t = await db.get(Turn, turn.id)
        assert t.result_accepted and runtime.security.unseal(t.result).decode() == "Retained answer"
        assert TypeAdapter(WorkspaceRef).validate_json((await db.get(Session, t.session_id)).workspace) == ref
    control.create.assert_awaited_once()

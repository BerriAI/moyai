"""Guest authority is independent of guest-selected workflow and SDK identities."""

from __future__ import annotations

import asyncio
from dataclasses import replace
from datetime import UTC, datetime, timedelta

import pytest
from pydantic_ai.messages import ModelRequest, ModelResponse, TextPart, ToolCallPart
from pydantic_ai.workspaces import WorkspaceRef
from sqlalchemy import select
from temporalio.exceptions import ApplicationError

from moyai.contracts import NewMessage, NewSession
from moyai.effect_dispatch import dispatch_effect
from moyai.effects import EffectReceipts
from moyai.guest_contracts import GuestAccessDenied, GuestOperationConflict
from moyai.guest_models import GuestExecution, GuestOperation, GuestRun
from moyai.models import Effect, new_id


async def start(runtime, active, *, workspace_reads=False):
    _, _, prepared = active
    workspace = WorkspaceRef(provider="lambda", id="isolated-guest-test")
    await runtime.database.save_workspace_reference(prepared.scope, {
        "provider": workspace.provider, "id": workspace.id,
    })
    credential = await runtime.database.guests.start(
        prepared.scope, workspace, messages=[ModelRequest.user_text_prompt(prepared.prompt)], workspace_reads=workspace_reads,
    )
    scope = await runtime.database.guests.resolve(
        credential.execution_id, credential.token.get_secret_value(), credential.model_operation_id,
    )
    return credential, scope, workspace


async def test_launch_is_idempotent_and_credential_is_sealed(runtime, active):
    credential, scope, workspace = await start(runtime, active)
    repeats = await asyncio.gather(*(
        runtime.database.guests.start(
            active[2].scope, workspace, messages=[ModelRequest.user_text_prompt(active[2].prompt)],
        ) for _ in range(4)
    ))
    assert all(value == credential for value in repeats)
    assert credential.token.get_secret_value() not in repr(credential)
    async with runtime.database.sessions() as db:
        execution = await db.get(GuestExecution, credential.execution_id)
        assert execution is not None
        assert credential.token.get_secret_value() not in execution.credential
        assert execution.token_hash != credential.token.get_secret_value()
        assert len(list(await db.scalars(select(GuestRun)))) == 1
        assert len(list(await db.scalars(select(GuestOperation)))) == 1
    assert replace(scope, guest=None) == active[2].scope


async def test_guest_cannot_rekey_or_change_a_model_operation(runtime, active):
    credential, scope, _ = await start(runtime, active)
    service = runtime.database.guests
    identity = await service.bind_model(scope, "a" * 64)
    assert identity == await service.bind_model(scope, "a" * 64)
    assert credential.model_operation_id in identity
    with pytest.raises(GuestOperationConflict):
        await service.bind_model(scope, "b" * 64)
    for operation in (new_id(), scope.turn_id, "guest-chosen-workflow/activity/1"):
        with pytest.raises(GuestAccessDenied):
            await service.resolve(credential.execution_id, credential.token.get_secret_value(), operation)
    with pytest.raises(GuestAccessDenied):
        await service.resolve(credential.execution_id, "wrong-token" * 5, credential.model_operation_id)
    with pytest.raises(GuestAccessDenied):
        await runtime.database.authorize_scope(replace(scope, model="guest-chosen-model"))


async def test_model_response_issues_stable_tool_and_helper_identities(runtime, active):
    credential, scope, _ = await start(runtime, active)
    service = runtime.database.guests
    await service.bind_model(scope, "a" * 64)
    response = ModelResponse(finish_reason="tool_call", parts=[
        ToolCallPart("delegate_task", {"agent_name": "self", "task": "Read this code."}, tool_call_id="child"),
        ToolCallPart("read_file", {"path": "/workspace/README.md"}, tool_call_id="read"),
    ])
    first = await service.publish_model(scope, runtime.objects, response)
    repeated = await service.publish_model(scope, runtime.objects, response)
    assert first == repeated
    calls = {call.tool_call_id: call for call in first.calls}
    assert calls["child"].kind == "helper"
    tool_scope = await service.resolve(credential.execution_id, credential.token.get_secret_value(), calls["read"].id)
    ref, args = await service.tool(tool_scope)
    assert ref == calls["read"] and args == {"path": "/workspace/README.md"}
    with pytest.raises(GuestOperationConflict):
        await service.bind_model(tool_scope, "a" * 64)
    with pytest.raises(GuestOperationConflict):
        await service.publish_model(scope, runtime.objects, ModelResponse(parts=[TextPart("forged replacement")]))


async def test_racing_publishers_preserve_one_response_and_its_calls(runtime, active):
    _, scope, _ = await start(runtime, active)
    service = runtime.database.guests
    await service.bind_model(scope, "a" * 64)
    provider_time = datetime(2026, 12, 3, tzinfo=UTC)
    response = ModelResponse(
        finish_reason="tool_call", provider_response_id="original-provider-response",
        provider_details={"timestamp": provider_time}, metadata={"source": "retained"},
        parts=[ToolCallPart("delegate_task", {"agent_name": "self", "task": "Help."}, tool_call_id="child")],
    )
    first, second = await asyncio.gather(
        service.publish_model(scope, runtime.objects, response),
        service.publish_model(scope, runtime.objects, replace(
            response, timestamp=response.timestamp + timedelta(seconds=1),
        )),
    )
    assert first == second == await service.result(scope, runtime.objects)
    assert len(first.calls) == 1
    async with runtime.database.sessions() as db:
        assert len(list(await db.scalars(select(GuestOperation)))) == 2
    for changed in (
        replace(response, provider_response_id="another-provider-response"),
        replace(response, finish_reason="stop"),
        replace(response, parts=[
            ToolCallPart("delegate_task", {"agent_name": "self", "task": "Different task."}, tool_call_id="child"),
        ]),
        replace(response, usage=replace(response.usage, output_tokens=response.usage.output_tokens + 1)),
        replace(response, provider_details={"timestamp": provider_time + timedelta(seconds=1)}),
        replace(response, metadata={"source": "changed"}),
    ):
        with pytest.raises(GuestOperationConflict):
            await service.publish_model(scope, runtime.objects, changed)
    assert first == await service.result(scope, runtime.objects)


@pytest.mark.parametrize("changed", [False, True])
async def test_effect_dispatch_requires_the_model_selected_arguments(runtime, active, changed):
    credential, scope, _ = await start(runtime, active)
    service = runtime.database.guests
    await service.bind_model(scope, "a" * 64)
    result = await service.publish_model(scope, runtime.objects, ModelResponse(finish_reason="tool_call", parts=[
        ToolCallPart("shell", {"command": "printf accepted"}, tool_call_id="command"),
    ]))
    operation, = result.calls
    tool_scope = await service.resolve(credential.execution_id, credential.token.get_secret_value(), operation.id)
    args = {"command": "printf changed" if changed else "printf accepted"}
    # A matching effect receipt alone must not override the accepted model call.
    await EffectReceipts(runtime.database).reserve(tool_scope, operation.id, "shell", args)
    calls = 0

    async def execute():
        nonlocal calls
        calls += 1
        return "accepted"

    async def dispatch():
        return await dispatch_effect(
            runtime.database, runtime.objects, tool_scope, identity=operation.id,
            name="shell", args=args, result_type=str, execute=execute,
        )

    if changed:
        with pytest.raises(ApplicationError, match="not repeated"):
            await dispatch()
        async with runtime.database.sessions() as db:
            receipt = await db.get(Effect, operation.id)
            assert receipt is not None and receipt.dispatch_token is None
        assert calls == 0
    else:
        assert await dispatch() == await dispatch() == "accepted"
        assert calls == 1


async def test_helpers_retain_parent_lineage_and_depth(runtime, active):
    credential, scope, _ = await start(runtime, active)
    service = runtime.database.guests
    for depth in range(3):
        await service.bind_model(scope, "a" * 64)
        result = await service.publish_model(scope, runtime.objects, ModelResponse(finish_reason="tool_call", parts=[
            ToolCallPart("delegate_task", {"agent_name": "self", "task": "Help."}, tool_call_id=f"child-{depth}"),
        ]))
        delegate_scope = await service.resolve(
            credential.execution_id, credential.token.get_secret_value(), result.calls[0].id,
        )
        if depth == 2:
            with pytest.raises(GuestOperationConflict):
                await service.helper(delegate_scope)
            break
        task, child = await service.helper(delegate_scope)
        assert (task, child) == await service.helper(delegate_scope)
        assert child.run_id != result.calls[0].run_id and task == "Help."
        scope = await service.resolve(credential.execution_id, credential.token.get_secret_value(), child.id)
    async with runtime.database.sessions() as db:
        assert sorted(await db.scalars(select(GuestRun.depth))) == [0, 1, 2]


@pytest.mark.parametrize("mutation", ["retire", "expire", "incarnation", "protocol", "stop"])
async def test_revocation_fences_entire_helper_tree(runtime, active, actor, mutation):
    credential, scope, workspace = await start(runtime, active)
    service = runtime.database.guests
    await service.bind_model(scope, "a" * 64)
    result = await service.publish_model(scope, runtime.objects, ModelResponse(finish_reason="tool_call", parts=[
        ToolCallPart("delegate_task", {"agent_name": "self", "task": "Help."}, tool_call_id="child"),
    ]))
    delegate_scope = await service.resolve(
        credential.execution_id, credential.token.get_secret_value(), result.calls[0].id,
    )
    _, child = await service.helper(delegate_scope)
    child_scope = await service.resolve(credential.execution_id, credential.token.get_secret_value(), child.id)
    if mutation == "retire":
        await service.retire(scope)
    elif mutation == "stop":
        await runtime.database.stop(actor, scope.session_id)
    else:
        async with runtime.database.sessions.begin() as db:
            row = await db.get(GuestExecution, credential.execution_id)
            assert row is not None
            if mutation == "expire":
                row.expires_at = "2000-01-01T00:00:00+00:00"
            elif mutation == "incarnation":
                row.incarnation = new_id()
            else:
                row.protocol = 100
    for current in (scope, child_scope, delegate_scope):
        with pytest.raises(PermissionError):
            await runtime.database.authorize_scope(current)
        with pytest.raises(PermissionError):
            await service.resolve(
                credential.execution_id, credential.token.get_secret_value(), current.guest.operation_id,
            )
    with pytest.raises(PermissionError):
        await service.start(
            active[2].scope, workspace, messages=[ModelRequest.user_text_prompt(active[2].prompt)],
        )


async def test_late_admitted_model_result_retains_evidence_after_stop(runtime, active, actor):
    credential, scope, _ = await start(runtime, active)
    service = runtime.database.guests
    await service.bind_model(scope, "a" * 64)
    await runtime.database.stop(actor, scope.session_id)
    response = ModelResponse(parts=[TextPart("Already completed.")])
    assert (await service.publish_model(scope, runtime.objects, response)).response
    with pytest.raises(PermissionError):
        await service.resolve(credential.execution_id, credential.token.get_secret_value(), credential.model_operation_id)
    await service.retire(scope)


async def test_parent_advances_only_from_retained_child_result(runtime, active):
    credential, scope, _ = await start(runtime, active)
    service = runtime.database.guests
    await service.bind_model(scope, "a" * 64)
    result = await service.publish_model(scope, runtime.objects, ModelResponse(finish_reason="tool_call", parts=[
        ToolCallPart("delegate_task", {"agent_name": "self", "task": "Help."}, tool_call_id="child"),
    ]))
    with pytest.raises(GuestOperationConflict):
        await service.next_model(scope, runtime.objects)
    delegate = await service.resolve(credential.execution_id, credential.token.get_secret_value(), result.calls[0].id)
    _, child = await service.helper(delegate)
    child_scope = await service.resolve(credential.execution_id, credential.token.get_secret_value(), child.id)
    await service.bind_model(child_scope, "b" * 64)
    await service.publish_model(child_scope, runtime.objects, ModelResponse(
        parts=[TextPart("Saved child answer.")], finish_reason="stop",
    ))
    with pytest.raises(GuestOperationConflict):
        await service.completed(child_scope, runtime.objects)
    assert await service.finish_helper(child_scope, runtime.objects) == "Saved child answer."
    assert await service.finish_helper(child_scope, runtime.objects) == "Saved child answer."
    successors = await asyncio.gather(*(service.next_model(scope, runtime.objects) for _ in range(4)))
    assert all(successor == successors[0] for successor in successors)
    parent_scope = await service.resolve(
        credential.execution_id, credential.token.get_secret_value(), successors[0].id,
    )
    messages, depth = await service.model_input(parent_scope)
    assert depth == 0
    assert messages[-1].parts[0].content == "Saved child answer."
    await service.bind_model(parent_scope, "c" * 64)
    await service.publish_model(parent_scope, runtime.objects, ModelResponse(
        parts=[TextPart("Saved final answer.")], finish_reason="stop",
    ))
    completed = await service.completed(parent_scope, runtime.objects)
    assert completed.output == "Saved final answer."
    assert completed.usage["requests"] == 3
    with pytest.raises(GuestOperationConflict):
        await service.next_model(parent_scope, runtime.objects)
    # Reopening the original parent call does not return the child's latest
    # frontier as if it were a new assignment.
    assert (await service.helper(delegate))[1] == child


@pytest.mark.parametrize("finish_reason", ["length", "content_filter", "error", None])
@pytest.mark.parametrize("target", ["root", "helper"])
async def test_partial_responses_cannot_settle_root_or_helper(runtime, active, finish_reason, target):
    credential, root_scope, _ = await start(runtime, active)
    service = runtime.database.guests
    await service.bind_model(root_scope, "a" * 64)
    scope = root_scope
    if target == "helper":
        result = await service.publish_model(root_scope, runtime.objects, ModelResponse(finish_reason="tool_call", parts=[
            ToolCallPart("delegate_task", {"agent_name": "self", "task": "Help."}, tool_call_id="child"),
        ]))
        delegate = await service.resolve(
            credential.execution_id, credential.token.get_secret_value(), result.calls[0].id,
        )
        _, child = await service.helper(delegate)
        scope = await service.resolve(credential.execution_id, credential.token.get_secret_value(), child.id)
        await service.bind_model(scope, "b" * 64)
    await service.publish_model(scope, runtime.objects, ModelResponse(
        parts=[TextPart("Incomplete answer")], finish_reason=finish_reason,
    ))
    with pytest.raises(GuestOperationConflict):
        if target == "root":
            await service.completed(scope, runtime.objects)
        else:
            await service.finish_helper(scope, runtime.objects)
    with pytest.raises(GuestOperationConflict):
        await service.next_model(root_scope, runtime.objects)


async def test_concurrent_executions_cannot_borrow_each_others_operations(runtime, active, actor):
    first, first_scope, _ = await start(runtime, active)
    session = await runtime.database.create_session(actor, NewSession(visibility="private"))
    turn = await runtime.admission.submit(
        actor, session.id, NewMessage(prompt="A separate task.", request_key="separate"),
    )
    await runtime.database.claim_next()
    prepared = await runtime.admission.prepare(turn.id)
    second, second_scope, _ = await start(runtime, (session, turn, prepared))
    service = runtime.database.guests
    await asyncio.gather(service.bind_model(first_scope, "a" * 64), service.bind_model(second_scope, "b" * 64))
    for credential, foreign in ((first, second), (second, first)):
        with pytest.raises(GuestAccessDenied):
            await service.resolve(
                credential.execution_id, credential.token.get_secret_value(), foreign.model_operation_id,
            )
        with pytest.raises(GuestAccessDenied):
            await service.resolve(
                foreign.execution_id, credential.token.get_secret_value(), foreign.model_operation_id,
            )


async def test_truncated_generation_cannot_issue_helper_authority(runtime, active):
    _, scope, _ = await start(runtime, active)
    service = runtime.database.guests
    await service.bind_model(scope, "a" * 64)
    with pytest.raises(GuestOperationConflict):
        await service.publish_model(scope, runtime.objects, ModelResponse(
            finish_reason="length", parts=[
                ToolCallPart("delegate_task", {"agent_name": "self", "task": "Help."}, tool_call_id="child"),
            ],
        ))
    async with runtime.database.sessions() as db:
        operations = list(await db.scalars(select(GuestOperation)))
    assert len(operations) == 1 and operations[0].kind == "model"


@pytest.mark.parametrize("extra", [{"model": "other"}, {"background": True}, {"resume": "old-child"}])
async def test_guest_helper_cannot_select_detached_or_independent_work(runtime, active, extra):
    credential, scope, _ = await start(runtime, active)
    service = runtime.database.guests
    await service.bind_model(scope, "a" * 64)
    result = await service.publish_model(scope, runtime.objects, ModelResponse(finish_reason="tool_call", parts=[
        ToolCallPart("delegate_task", {"agent_name": "self", "task": "Help.", **extra}, tool_call_id="child"),
    ]))
    delegate = await service.resolve(
        credential.execution_id, credential.token.get_secret_value(), result.calls[0].id,
    )
    with pytest.raises(GuestOperationConflict):
        await service.helper(delegate)


async def test_worker_receipt_poll_is_needed_only_after_a_root_terminal_candidate(runtime, active):
    _, scope, _ = await start(runtime, active)
    guests = runtime.database.guests
    assert not await guests.root_ready(scope)
    await guests.bind_model(scope, 'c' * 64)
    result = await guests.publish_model(scope, runtime.objects, ModelResponse(parts=[
        ToolCallPart('delegate_task', {'agent_name':'self','task':'Help.'}, tool_call_id='help'),
    ], finish_reason='tool_call'))
    assert not await guests.root_ready(scope)
    helper = replace(scope, guest=replace(scope.guest, operation_id=result.calls[0].id))
    _, child = await guests.helper(helper)
    nested = replace(scope, guest=replace(scope.guest, operation_id=child.id))
    await guests.bind_model(nested, 'c' * 64)
    await guests.publish_model(nested, runtime.objects, ModelResponse(parts=[TextPart('helper')], finish_reason='stop'))
    await guests.finish_helper(nested, runtime.objects)
    assert not await guests.root_ready(scope)
    successor = await guests.next_model(scope, runtime.objects)
    final = replace(scope, guest=replace(scope.guest, operation_id=successor.id))
    await guests.bind_model(final, 'd' * 64)
    await guests.publish_model(final, runtime.objects, ModelResponse(parts=[TextPart('finished')], finish_reason='stop'))
    assert await guests.root_ready(scope)

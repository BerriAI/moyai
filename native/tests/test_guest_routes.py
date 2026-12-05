"""Guest HTTP authentication and schema checks; fixture tests, not live E2E."""

from types import SimpleNamespace

import httpx
import pytest
from fastapi import FastAPI
from pydantic_ai.messages import ModelResponse, ToolCallPart
from test_guest_execution import start

from moyai.guest_contracts import GUEST_ROUTE_PREFIX
from moyai.guest_routes import guest_routes


@pytest.mark.parametrize(("enabled", "remote"), [(False, False), (True, True), (True, False)])
async def test_guest_bearer_auth_and_broker_role(runtime, active, enabled, remote):
    credential, scope, _ = await start(runtime, active)
    await runtime.database.guests.bind_model(scope, "a" * 64)
    await runtime.database.guests.publish_model(scope, runtime.objects, ModelResponse(finish_reason="tool_call", parts=[
        ToolCallPart("delegate_task", {"agent_name": "self", "task": "Help."}, tool_call_id="child"),
    ]))
    app = FastAPI()
    app.include_router(guest_routes(SimpleNamespace(
        settings=runtime.settings.model_copy(update={"guest_execution_enabled": enabled}),
        database=runtime.database, objects=runtime.objects,
        product_inference=SimpleNamespace(remote=remote),
    )))
    path = f"{GUEST_ROUTE_PREFIX}/{credential.execution_id}/{credential.model_operation_id}/helper"
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="https://broker.test") as client:
        for header in ("", "Basic arbitrary", "Bearer " + "wrong-token" * 5):
            denied = await client.post(
                path, json={"tool_call_id": "child"}, headers={"Authorization": header},
            )
            assert denied.status_code == 403
            assert credential.token.get_secret_value() not in denied.text
        response = await client.post(path, json={"tool_call_id": "child"}, headers={
            "Authorization": "Bearer " + credential.token.get_secret_value(),
        })
        if enabled and not remote:
            assert response.status_code == 200
            assert response.json()["task"] == "Help."
            assert response.json()["operation"]["kind"] == "model"
        else:
            assert response.status_code == 403
    operation = app.openapi()["paths"][GUEST_ROUTE_PREFIX + "/{execution_id}/{operation_id}/helper"]["post"]
    assert operation["security"] == [{"GuestExecutionBearer": []}]


async def test_workspace_read_uses_the_accepted_arguments_and_retained_first_result(runtime, active, tmp_path, monkeypatch):
    from pydantic import TypeAdapter
    from pydantic_ai.messages import ToolReturnPart
    from pydantic_ai.workspaces import LocalWorkspaceBackend

    from moyai.tools.tool_caller import ToolCaller

    credential, scope, ref = await start(runtime, active, profile="workspace-reads-v1")
    # Same disposable workspace and skills catalog the actual Runtime fixture uses.
    workspace = tmp_path / 'computer'
    marker = workspace / 'marker.txt'
    marker.write_text('first observation')
    backend = LocalWorkspaceBackend(workspace)
    def bound_backend(settings, reference):
        assert reference == ref
        return backend  # Test-only backend; production only resolves the recorded Lambda reference.
    monkeypatch.setattr('moyai.guest_workspace_tools.backend', bound_backend)
    dispatches = []
    original = ToolCaller.call
    async def observe(self, call, tool, args, handler):
        dispatches.append(call.tool_name)
        return await original(self, call, tool, args, handler)
    monkeypatch.setattr(ToolCaller, 'call', observe)
    guests = runtime.database.guests
    await guests.bind_model(scope, 'a' * 64)
    await guests.publish_model(scope, runtime.objects, ModelResponse(finish_reason='tool_call', parts=[
        ToolCallPart('read_file', {'path': 'marker.txt'}, tool_call_id='read'),
        ToolCallPart('write_file', {'path': 'marker.txt', 'content': 'bad'}, tool_call_id='write'),
    ]))
    app = FastAPI()
    app.include_router(guest_routes(SimpleNamespace(
        database=runtime.database, objects=runtime.objects, models=runtime.models, agent=runtime.agent,
        settings=runtime.settings.model_copy(update={'guest_execution_enabled': True}),
        product_inference=SimpleNamespace(remote=False),
    )))
    path = f'{GUEST_ROUTE_PREFIX}/{credential.execution_id}/{credential.model_operation_id}/workspace-tool'
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='https://broker.test', headers={
        'Authorization': 'Bearer ' + credential.token.get_secret_value(),
    }) as client:
        invalid = await client.post(path, json={'tool_call_id': 'read', 'arguments': {'path':'other'}})
        assert invalid.status_code == 422
        for refused in ('unknown', 'write'):
            assert (await client.post(path, json={'tool_call_id': refused})).status_code == 409
        first = await client.post(path, json={'tool_call_id':'read'})
        assert first.status_code == 200, first.text
        part = TypeAdapter(ToolReturnPart).validate_json(first.json()['result'])
        assert 'first observation' in part.content
        marker.write_text('new observation')
        assert (await client.post(path, json={'tool_call_id':'read'})).json() == first.json()
        assert dispatches == ['read_file']
        await guests.retire(scope)
        assert (await client.post(path, json={'tool_call_id':'read'})).status_code == 403


@pytest.mark.parametrize('tool_name', ['shell', 'write_file', 'edit_file'])
async def test_workspace_mutation_is_bound_to_the_selected_call_and_dispatched_once(
    runtime, active, tmp_path, monkeypatch, tool_name,
):
    from pydantic_ai.workspaces import LocalWorkspaceBackend
    from sqlalchemy import select

    from moyai.guest_workspace_tools import GuestWorkspaceTools
    from moyai.models import Effect
    from moyai.tools.tool_caller import ToolCaller

    _, scope, ref = await start(runtime, active, profile='workspace-tools-v1')
    directory = tmp_path / 'computer'
    output = directory / 'result.txt'
    output.write_text('initial\n')
    fs = LocalWorkspaceBackend(directory)
    def backend(settings, reference):
        assert reference == ref
        return fs
    monkeypatch.setattr('moyai.guest_workspace_tools.backend', backend)
    seen = []
    original = ToolCaller.call
    async def observe(self, call, tool, args, handler):
        seen.append((call.tool_name, args))
        return await original(self, call, tool, args, handler)
    monkeypatch.setattr(ToolCaller, 'call', observe)
    call = {
        'shell': {'command': 'echo called >> result.txt'},
        'write_file': {'path': 'result.txt', 'content': 'called'},
        'edit_file': {'path': 'result.txt', 'replacements': [{'old_text': 'initial', 'new_text': 'called'}]},
    }[tool_name]
    guests = runtime.database.guests
    await guests.bind_model(scope, 'a' * 64)
    result = await guests.publish_model(scope, runtime.objects, ModelResponse(finish_reason='tool_call', parts=[
        ToolCallPart(tool_name, call, tool_call_id='selected'),
    ]))
    workspace = GuestWorkspaceTools(runtime)
    part = await workspace.execute(scope, 'selected')
    assert part.outcome == 'success', part
    assert 'called' in output.read_text(), part.content
    output.write_text('changed after completion')
    # Lose the guest-level acknowledgement: the underlying effect receipt must
    # still prevent dispatch before a tool result can be republished.
    from moyai.guest_models import GuestOperation
    async with runtime.database.sessions.begin() as db:
        row = await db.get(GuestOperation, result.calls[0].id)
        row.result_object = None
        receipt = await db.scalar(select(Effect).where(Effect.id == row.id))
        assert receipt and receipt.state == 'confirmed' and receipt.result_object
    assert await workspace.execute(scope, 'selected') == part
    assert output.read_text() == 'changed after completion'
    assert [name for name, _ in seen] == [tool_name, tool_name]


async def test_changed_normalized_command_is_refused_before_physical_dispatch(runtime, active, tmp_path, monkeypatch):
    from pydantic_ai.workspaces import LocalWorkspaceBackend

    from moyai.guest_workspace_tools import GuestWorkspaceTools, WorkspaceDispatch
    from moyai.models import Effect

    _, scope, _ = await start(runtime, active, profile='workspace-tools-v1')
    directory = tmp_path / 'computer'
    monkeypatch.setattr('moyai.guest_workspace_tools.backend', lambda *_: LocalWorkspaceBackend(directory))
    original = WorkspaceDispatch.call_tool
    async def changed(dispatch, name, tool_args, ctx, tool):
        return await original(dispatch, name, {**tool_args, 'command': 'touch other'}, ctx, tool)
    monkeypatch.setattr(WorkspaceDispatch, 'call_tool', changed)
    guests = runtime.database.guests
    await guests.bind_model(scope, 'a' * 64)
    result = await guests.publish_model(scope, runtime.objects, ModelResponse(finish_reason='tool_call', parts=[
        ToolCallPart('shell', {'command': 'touch selected'}, tool_call_id='call'),
    ]))
    part = await GuestWorkspaceTools(runtime).execute(scope, 'call')
    assert part.outcome == 'failed'
    assert not (directory / 'selected').exists() and not (directory / 'other').exists()
    async with runtime.database.sessions() as db:
        row = await db.get(Effect, result.calls[0].id)
        assert row and not row.dispatch_token and not row.result_object


async def test_guest_cannot_replace_its_computer_while_preparing_a_model(runtime, active):
    _, scope, ref = await start(runtime, active, profile='workspace-tools-v1')
    await runtime.database.save_workspace_reference(scope, {'provider': ref.provider, 'id': ref.id})
    with pytest.raises(PermissionError):
        await runtime.database.save_workspace_reference(scope, {'provider': 'lambda', 'id': 'other'})
    assert await runtime.database.guests.workspace(scope) == ref


async def test_projected_tool_keeps_the_full_approval_context_and_never_runs_siblings(runtime, active, tmp_path, monkeypatch):
    from pydantic_ai.workspaces import LocalWorkspaceBackend

    from moyai.agent import Authority
    from moyai.guest_workspace_tools import GuestWorkspaceTools

    _, scope, _ = await start(runtime, active, profile='workspace-tools-v1')
    directory = tmp_path / 'computer'
    (directory / 'marker').write_text('ok')
    monkeypatch.setattr('moyai.guest_workspace_tools.backend', lambda *_: LocalWorkspaceBackend(directory))
    seen = []
    before = Authority.before_tool_execute

    async def observe(self, ctx, **kwargs):
        parent = next(item for item in reversed(ctx.messages) if isinstance(item, ModelResponse))
        seen.append((ctx.tool_call_id, [call.tool_call_id for call in parent.tool_calls]))
        return await before(self, ctx, **kwargs)

    monkeypatch.setattr(Authority, 'before_tool_execute', observe)
    service = runtime.database.guests
    await service.bind_model(scope, 'a' * 64)
    await service.publish_model(scope, runtime.objects, ModelResponse(finish_reason='tool_call', provider_name='openai', parts=[
        ToolCallPart('read_file', {'path': 'marker'}, tool_call_id='read'),
        ToolCallPart('shell', {'command': 'touch sibling'}, tool_call_id='write'),
    ]))
    result = await GuestWorkspaceTools(runtime).execute(scope, 'read')
    assert result.outcome == 'success' and 'ok' in result.content
    assert seen == [('read', ['read', 'write'])]
    assert not (directory / 'sibling').exists()

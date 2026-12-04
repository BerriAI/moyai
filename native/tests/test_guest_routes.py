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

    credential, scope, ref = await start(runtime, active, workspace_reads=True)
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
    path = f'{GUEST_ROUTE_PREFIX}/{credential.execution_id}/{credential.model_operation_id}/workspace-read'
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

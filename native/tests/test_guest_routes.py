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

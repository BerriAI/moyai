"""Broker ownership and delivery fences, separate from real-provider E2E proof."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest
from pydantic_ai.messages import ModelResponse, TextPart
from test_guest_execution import start

from moyai.guest_inference import GuestInference


@pytest.mark.parametrize("revoke", ["stop", "retire"])
async def test_retained_response_survives_revocation_but_is_not_delivered(runtime, active, actor, monkeypatch, revoke):
    _, scope, _ = await start(runtime, active)
    service = runtime.database.guests
    await service.bind_model(scope, "a" * 64)
    entered, release = asyncio.Event(), asyncio.Event()
    # Only the provider wait is controlled. Real DB authorization, encrypted
    # storage, broker ownership and the public request method remain in use.
    inference = GuestInference(SimpleNamespace(
        database=runtime.database, objects=runtime.objects,
        product_inference=SimpleNamespace(track_response=lambda task: task),
    ))

    async def perform(admitted):
        entered.set()
        await release.wait()
        return await service.publish_model(admitted, runtime.objects, ModelResponse(
            parts=[TextPart("Retained provider result")], finish_reason="stop",
        ))

    monkeypatch.setattr(inference, "_perform", perform)
    request = asyncio.create_task(inference.request(scope))
    await entered.wait()
    producer, = inference.pending.values()
    if revoke == "stop":
        await runtime.database.stop(actor, scope.session_id)
    else:
        await service.retire(scope)
    release.set()
    with pytest.raises(PermissionError):
        await request
    assert (await producer).response
    assert not inference.pending


async def test_disconnect_keeps_one_owned_producer_and_reuses_result(runtime, active, monkeypatch):
    _, scope, _ = await start(runtime, active)
    service = runtime.database.guests
    await service.bind_model(scope, "a" * 64)
    entered, release = asyncio.Event(), asyncio.Event()
    inference = GuestInference(SimpleNamespace(
        database=runtime.database, objects=runtime.objects,
        product_inference=SimpleNamespace(track_response=lambda task: task),
    ))
    dispatches = 0

    async def perform(admitted):
        nonlocal dispatches
        dispatches += 1
        entered.set()
        await release.wait()
        return await service.publish_model(admitted, runtime.objects, ModelResponse(
            parts=[TextPart("Retained provider result")], finish_reason="stop",
        ))

    monkeypatch.setattr(inference, "_perform", perform)
    abandoned = asyncio.create_task(inference.request(scope))
    await entered.wait()
    abandoned.cancel()
    with pytest.raises(asyncio.CancelledError):
        await abandoned
    waiting = asyncio.create_task(inference.request(scope))
    release.set()
    result = await waiting
    assert result == await inference.request(scope)
    assert dispatches == 1


async def test_guest_provider_receives_ordinary_private_instructions_and_only_executable_tools(runtime, actor, active, monkeypatch, tmp_path):
    from pydantic_ai.messages import ModelRequest
    from pydantic_ai.models.function import DeltaToolCall, FunctionModel
    from pydantic_ai.workspaces import LocalWorkspaceBackend
    from test_private_instructions import TEXT, save

    from moyai.guest_model_step import request_workspace_model
    from moyai.guest_workspace_tools import GuestWorkspaceTools

    await save(runtime, actor)
    _, scope, reference = await start(runtime, active, profile='workspace-tools-v1')
    workspace = tmp_path / 'computer'
    class BoundWorkspace(LocalWorkspaceBackend):
        @property
        def ref(self):
            return reference
    monkeypatch.setattr('moyai.guest_workspace_tools.backend', lambda *_: BoundWorkspace(workspace))
    observed = []
    async def provider(messages, info):
        observed.append((messages, info))
        yield {0: DeltaToolCall(name="shell", json_args='{"command":"touch should-not-exist"}', tool_call_id="c")}
    runtime.models[scope.model] = FunctionModel(stream_function=provider)
    inputs = [ModelRequest.user_text_prompt('Carry out my task.')]
    response = await request_workspace_model(runtime, GuestWorkspaceTools(runtime), scope, 'workspace-tools-v1', inputs,
                                             depth=0, run_id='trusted-root')
    assert response.tool_calls and response.run_id is None and not (workspace/'should-not-exist').exists()
    assert len(observed) == 1
    messages, info = observed[0]
    assert TEXT in str(messages) and TEXT not in str(inputs)
    names = {tool.name for tool in info.function_tools}
    assert names == {'read_file','write_file','edit_file','list_files','grep','shell','delegate_task'}

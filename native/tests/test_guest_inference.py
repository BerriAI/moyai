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

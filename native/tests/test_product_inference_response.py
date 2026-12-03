"""ASGI response lifecycle regressions; real socket/provider proof is separate."""

import asyncio

import anyio
import pytest
from starlette.requests import ClientDisconnect

from moyai.product_inference_routes import BrokerResponse


async def test_failed_asgi_send_unblocks_full_producer_queue():
    send, receive = anyio.create_memory_object_stream[bytes](16)
    full = asyncio.Event()
    drained = 0

    async def produce():
        nonlocal drained
        connected = True
        async with send:
            for index in range(100):
                if index == 16:
                    full.set()
                if connected:
                    try:
                        await send.send(b"response chunk")
                    except anyio.BrokenResourceError:
                        connected = False
                drained += 1

    owner = asyncio.create_task(produce())
    await asyncio.wait_for(full.wait(), 5)
    assert drained == 16 and not owner.done()
    response = BrokerResponse(receive, owner)

    async def disconnected(message):
        if message["type"] == "http.response.body":
            raise OSError("Socket disconnected")

    async def incoming():
        raise AssertionError("ASGI 2.4 uses failed sends to detect disconnects")

    with pytest.raises(ClientDisconnect):
        await response({"type": "http", "asgi": {"spec_version": "2.4"}}, incoming, disconnected)
    await asyncio.wait_for(owner, 5)
    assert drained == 100

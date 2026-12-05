"""Wire framing regressions; synthetic streams supplement live broker proof."""

import asyncio

import httpx2 as httpx
import pytest
from test_inference_usage import WireStream

from moyai.contracts import RunScope
from moyai.inference_usage import InferenceActivity, ObservedStream, UsageCapture


@pytest.mark.parametrize("ending", [b"\r", b"\n", b"\r\n"])
async def test_terminal_event_is_not_delivered_before_retention(ending, monkeypatch):
    request = httpx.Request("POST", "https://gateway.invalid/v1/chat/completions", json={"stream": True})
    capture = UsageCapture(InferenceActivity(None, RunScope("s", "t", "a", "model"), "run"), "request", request)
    capture.headers(httpx.Response(200, headers={"content-type": "text/event-stream"}))

    async def persist():
        pass

    monkeypatch.setattr(capture, "persist", persist)
    body = b'data: {"choices":[]}' + ending * 2 + b"data: [DONE]" + ending * 2
    stream = ObservedStream(WireStream(body, size=1), capture)
    saving, release = asyncio.Event(), asyncio.Event()

    class Retention:
        def feed(self, chunk):
            pass

        async def save(self):
            saving.set()
            await release.wait()

    stream.result = Retention()
    delivered = bytearray()

    async def consume():
        async for chunk in stream:
            delivered.extend(chunk)

    consumer = asyncio.create_task(consume())
    try:
        await asyncio.wait_for(saving.wait(), 5)
        assert b"data: [DONE]" + ending * 2 not in delivered
    finally:
        release.set()
        await consumer
    assert delivered == body


@pytest.mark.parametrize("streaming", [False, True])
async def test_failure_or_unterminated_event_is_never_acknowledged_as_retained(streaming, monkeypatch):
    request = httpx.Request("POST", "https://gateway.invalid/v1/responses", json={"stream": streaming})
    capture = UsageCapture(InferenceActivity(None, RunScope("s", "t", "a", "model"), "run"), "request", request)
    capture.headers(httpx.Response(200, headers={
        "content-type": "text/event-stream" if streaming else "application/json",
    }))

    async def persist():
        pass

    monkeypatch.setattr(capture, "persist", persist)
    body = b"data: [DONE]" if streaming else b'{"status":"completed"}'
    stream = ObservedStream(WireStream(body, size=1), capture)
    saved = 0

    class Retention:
        def feed(self, chunk):
            pass

        async def save(self):
            nonlocal saved
            saved += 1
            raise OSError("Storage unavailable")

    stream.result = Retention()
    delivered = bytearray()

    async def consume():
        async for chunk in stream:
            delivered.extend(chunk)

    if streaming:
        await consume()
        assert saved == 0
    else:
        with pytest.raises(OSError):
            await consume()
        assert saved == 1 and not delivered

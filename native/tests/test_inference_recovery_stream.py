"""Wire framing regressions; synthetic streams supplement live broker proof."""

import asyncio
import json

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


async def test_anthropic_messages_stream_reports_tokens_and_ends_at_message_stop(monkeypatch):
    request = httpx.Request("POST", "https://gateway.invalid/v1/messages", json={"model": "claude", "stream": True})
    capture = UsageCapture(InferenceActivity(None, RunScope("s", "t", "a", "model"), "run"), "request", request)
    capture.headers(httpx.Response(200, headers={"content-type": "text/event-stream"}))

    async def persist():
        pass

    monkeypatch.setattr(capture, "persist", persist)
    body = b"".join(
        b"event: " + frame["type"].encode() + b"\ndata: " + json.dumps(frame).encode() + b"\n\n" for frame in [
            {"type": "message_start", "message": {"id": "msg_1", "model": "claude-provider", "usage": {
                "input_tokens": 11, "output_tokens": 1,
                "cache_read_input_tokens": 3, "cache_creation_input_tokens": 2,
            }}},
            {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "Private."}},
            {"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 7}},
            {"type": "message_stop"},
        ]
    )

    assert b"".join([chunk async for chunk in ObservedStream(WireStream(body), capture)]) == body

    assert capture.terminal and capture.values["status"] == "completed"
    assert capture.values["provider_scope"] == UsageCapture(
        capture.activity, "other", httpx.Request("POST", "https://gateway.invalid/v1/responses", json={}),
    ).values["provider_scope"]
    assert {key: capture.values.get(key) for key in (
        "response_id", "response_model", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens",
    )} == {
        "response_id": "msg_1", "response_model": "claude-provider", "input_tokens": 11, "output_tokens": 7,
        "cache_read_tokens": 3, "cache_write_tokens": 2,
    }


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

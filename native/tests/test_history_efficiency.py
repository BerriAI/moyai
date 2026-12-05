"""Lossless encoding and public-stream efficiency, independently of LLM quality."""

from __future__ import annotations

from types import SimpleNamespace

from pydantic_ai.messages import (
    FunctionToolCallEvent,
    FunctionToolResultEvent,
    PartDeltaEvent,
    PartEndEvent,
    PartStartEvent,
    TextPart,
    TextPartDelta,
    ThinkingPart,
    ThinkingPartDelta,
    ToolCallPart,
    ToolCallPartDelta,
    ToolReturnPart,
)

from moyai.contracts import RunScope
from moyai.live_events import root_events
from moyai.presentation import public_event


async def test_model_projection_discards_only_events_the_ui_already_hides():
    events = [
        PartStartEvent(index=0, part=ThinkingPart("private reasoning")),
        PartDeltaEvent(index=0, delta=ThinkingPartDelta(content_delta="not public")),
        PartStartEvent(index=1, part=TextPart("Hello")),
        PartDeltaEvent(index=1, delta=TextPartDelta(content_delta=" world")),
        PartEndEvent(index=1, part=TextPart("Hello world")),
        PartStartEvent(index=2, part=ToolCallPart("shell", {}, tool_call_id="call")),
        PartDeltaEvent(index=2, delta=ToolCallPartDelta(args_delta='{"command":"example"}')),
        FunctionToolCallEvent(ToolCallPart("shell", {}, tool_call_id="call")),
        FunctionToolResultEvent(ToolReturnPart("shell", "done", tool_call_id="call")),
    ]

    async def source():
        for event in events:
            yield event

    async def collect(enabled, run_id="turn"):
        ctx = SimpleNamespace(
            run_id=run_id, run_step=1,
            deps=RunScope("session", "turn", "actor", "test", workflow_public_events=enabled),
        )
        return [event async for event in root_events(ctx, source())]

    old, new = await collect(False), await collect(True)
    assert len(new) < len(old)
    assert [value for event in old if (value := public_event(event))] == [
        value for event in new if (value := public_event(event))
    ]
    assert await collect(True, "child-private-run") == []

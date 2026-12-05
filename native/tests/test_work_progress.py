"""Public work presentation checks; actual gateway/UI proof is separate."""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta

from pydantic_ai_harness.step_persistence import RunRecord, StepEvent

from moyai.commentary import Commentary
from moyai.work_progress import TOOL_LIMIT, tools


async def public_parent(runtime, active):
    session, turn, prepared = active
    await Commentary(runtime.database).save(prepared.scope, 1, [{
        "id": "replaced", "text": "Inspecting the parent task.", "phase": "commentary",
        "created_at": "2026-10-17T10:00:00+00:00",
    }])
    await runtime.stores.steps.register_run(RunRecord(run_id=turn.id, agent_name="moyai"))
    return session, turn


def test_tool_lifecycle_is_bounded_and_does_not_invent_success_after_interruption():
    start = datetime(2026, 10, 17, tzinfo=UTC)
    events = [
        StepEvent(
            run_id="root", kind="tool_call_started", step_index=index,
            tool_call_id=f"call-{index}", tool_name="read_file",
            timestamp=start + timedelta(seconds=index),
            metadata={"secret": "private-metadata"},
        ) for index in range(TOOL_LIMIT + 2)
    ]
    events.append(StepEvent(
        run_id="root", kind="tool_call_failed", step_index=TOOL_LIMIT + 1,
        tool_call_id=f"call-{TOOL_LIMIT + 1}", tool_name="read_file",
        error="private-provider-failure",
    ))
    projected, limited = tools(events, terminal=True, secrets=[])
    assert limited and len(projected) == TOOL_LIMIT
    assert projected[-1]["status"] == "failed"
    assert all(item["status"] == "interrupted" for item in projected[:-1])
    assert "private" not in json.dumps(projected)

"""Parent and child overlap through real SDK/Temporal runs; controlled models."""

import json
from dataclasses import asdict

from moyai.contracts import RunScope
from moyai.delegation import InteractiveDelegation


def test_pending_handles_survive_scope_serialization():
    scope = RunScope(
        session_id="parent", turn_id="turn", actor_id="actor", model="test",
        background_delegation=True, background_agents=["child"],
    )
    restored = RunScope(**json.loads(json.dumps(asdict(scope))))
    assert restored.background_agents == ["child"]
    InteractiveDelegation.acknowledge(restored, [{"session_id": "child"}])
    assert restored.background_agents == []


def test_automatic_report_is_bounded_without_mutating_saved_result():
    report = {"session_id": "child", "status": "completed", "output": "evidence " * 2000}
    message = InteractiveDelegation.report_message([report])
    assert "Truncated" in message.parts[0].content
    assert len(message.parts[0].content) < 7000
    assert report["output"] == "evidence " * 2000

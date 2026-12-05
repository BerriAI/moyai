"""Real Temporal/SDK regressions; scripted models are not the live-app demo."""

from __future__ import annotations

import pytest

from moyai.history_handoff import is_turn_run


@pytest.mark.parametrize("run_id,expected", [
    ("turn", True), ("turn:segment:1", True), ("turn:segment:100", True),
    ("turn:segment:0", False), ("other:segment:1", False), ("turn:segment:evil", False),
])
def test_segment_identity_is_scoped_to_its_turn(run_id, expected):
    assert is_turn_run(run_id, "turn") is expected

"""Coverage identities and transport responsiveness, including a saturated timing sink."""

from __future__ import annotations

from types import SimpleNamespace

import pytest
from test_native_performance import stamp

from moyai.reporting.performance_report import cards, timing_view, turn_timing


@pytest.mark.parametrize(("observations", "status", "parent", "prepared", "expected"), [
    ({}, "completed", None, False, "not_instrumented"),
    ({}, "included", "parent", False, "steering_input"),
    ({"received": {"at": stamp(0), "source": "control"}}, "completed", None, False, "control"),
    ({"received": {"at": stamp(0)}}, "failed", None, False, "ended_before_preparation"),
    ({"received": {"at": stamp(0)}}, "failed", None, True, "ended_without_observation"),
    ({"received": {"at": stamp(0)}}, "completed", None, True, "missing_telemetry"),
    ({"received": {"at": stamp(0)}}, "running", None, True, "waiting"),
    ({"dispatch": {"at": stamp(4)}}, "completed", None, True, "missing_start"),
    ({"received": {"at": stamp(4)}, "dispatch": {"at": stamp(0)}}, "completed", None, True, "invalid_timestamps"),
    ({"received": {"at": stamp(0)}, "dispatch": {"at": stamp(4)}}, "completed", None, True, "measured"),
])
def test_every_turn_has_an_exclusive_reason_and_card_counts_reconcile(observations, status, parent, prepared, expected):
    row = turn_timing(timing_view(observations), SimpleNamespace(
        status=status, parent_turn=parent, has_preparation=prepared,
    ))
    assert row["startup_timing_status"] == expected
    for metric in cards([row]).values():
        assert metric["total"] == 1
        assert metric["samples"] + metric["pending"] + metric["missing"] + metric["excluded"] == 1
        assert sum(metric["reasons"].values()) == 1

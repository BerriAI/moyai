"""Timing contracts; real-app/real-gateway proof is documented separately."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

import httpx2
from sqlalchemy import select
from starlette.responses import JSONResponse

from moyai.models import Event
from moyai.performance import PREFIX
from moyai.reporting.analytics import report_range
from moyai.reporting.performance_report import cards, metrics, summarize, timing_view


def stamp(seconds: int) -> str:
    return f"2026-10-16T10:00:{seconds:02d}+00:00"


async def drain(runtime):
    if runtime.database.performance_tasks:
        await asyncio.gather(*runtime.database.performance_tasks)


async def saved(runtime, turn_id, kind):
    async with runtime.database.sessions() as db:
        return await db.scalar(select(Event).where(Event.identity == f"{PREFIX}{kind}:{turn_id}"))


async def test_broker_ingress_is_captured_before_ownership_database_wait(monkeypatch):
    from moyai.product_lifecycle import ProductRoleMiddleware

    clock = {"at": stamp(0)}
    monkeypatch.setattr("moyai.product_lifecycle.now", lambda: clock["at"])

    async def gate(check):
        clock["at"] = stamp(3)
        check()

    monkeypatch.setattr("app.broker_ownership.database", gate)

    async def downstream(scope, receive, send):
        await JSONResponse({"received": scope["state"]["moyai_received_at"]})(scope, receive, send)

    owner = SimpleNamespace(draining=False, tasks=set(), check=lambda: None)
    from moyai.product_quiesce import ProductQuiescence
    life = SimpleNamespace(role="broker", healthy=True, broker=owner)
    life.quiescence = ProductQuiescence(life)
    app = ProductRoleMiddleware(downstream, life)
    async with httpx2.AsyncClient(transport=httpx2.ASGITransport(app=app), base_url="http://broker") as client:
        response = await client.post("/broker/native/v1/responses", headers={"x-moyai-received-at": stamp(9)})
    assert response.json()["received"] == stamp(0) and clock["at"] == stamp(3)
    assert not owner.tasks


def test_breakdown_means_share_a_cohort_and_missing_or_reversed_times_stay_unknown():
    full = timing_view({
        "received": {"at": stamp(0)}, "worker": {"at": stamp(1)},
        "dispatch": {"at": stamp(4), "broker_received_at": stamp(3)},
    })
    partial = timing_view({"received": {"at": stamp(0)}, "dispatch": {"at": stamp(10)}})
    skew = timing_view({
        "received": {"at": stamp(4)}, "worker": {"at": stamp(1)},
        "dispatch": {"at": stamp(3), "broker_received_at": stamp(2)},
    })
    result = metrics([full, partial, skew, timing_view({})])
    assert result["dispatch"] == {
        "samples": 2, "mean_ms": 7000, "p50_ms": 4000, "p95_ms": 10000, "max_ms": 10000,
    }
    assert result["missing_dispatch_samples"] == 2
    breakdown = result["breakdown"]
    assert breakdown["samples"] == 1
    assert sum(breakdown[key]["mean_ms"] for key in (
        "api_to_worker_ms", "worker_to_broker_ms", "broker_to_dispatch_ms",
    )) == breakdown["api_to_dispatch_ms"]["mean_ms"] == 4000
    assert skew["api_to_dispatch_ms"] is None
    assert all(partial[key] is None for key in ("api_to_worker_ms", "worker_to_broker_ms", "broker_to_dispatch_ms"))
    assert result["computer"]["cold"]["mean_ms"] is None


def test_cards_measure_partial_stages_without_changing_the_additive_cohort():
    full = timing_view({
        "received": {"at": stamp(0)}, "worker": {"at": stamp(1)},
        "dispatch": {"at": stamp(4), "broker_received_at": stamp(3)},
    })
    waiting = {**timing_view({
        "received": {"at": stamp(0)}, "worker": {"at": stamp(2)},
        "computer": {"at": stamp(2), "mode": "cold", "status": "pending"},
    }), "_status": "running"}
    historical = {**timing_view({}), "_status": "completed"}
    result = cards([full, waiting, historical])
    assert result["queue"]["samples"] == 2
    assert result["queue"]["mean_ms"] == 1500 and result["queue"]["max_ms"] == 2000
    assert result["startup"]["samples"] == result["broker"]["samples"] == 1
    assert result["startup"]["pending"] == result["startup"]["missing"] == 1
    assert result["computer"]["samples"] == 0
    assert result["computer"]["missing"] == 1  # History has no instrumentation, not a known model-only turn.
    assert result["computer"]["excluded"] == 1
    assert result["computer"]["pending"] == 1  # Historical/model-only turns are not missing computers.
    assert metrics([full, waiting, historical])["breakdown"]["samples"] == 1


def test_cards_keep_zero_measurements_and_do_not_call_reversed_timestamps_waiting():
    zero = timing_view({
        "received": {"at": stamp(0)}, "worker": {"at": stamp(0)},
        "dispatch": {"at": stamp(0), "broker_received_at": stamp(0)},
        "computer": {"at": stamp(0), "finished_at": stamp(0), "mode": "reuse", "status": "ready"},
    })
    invalid = {**timing_view({
        "received": {"at": stamp(4)}, "worker": {"at": stamp(3)},
        "dispatch": {"at": stamp(2), "broker_received_at": stamp(5)},
        "computer": {"at": stamp(4), "finished_at": stamp(1), "mode": "restore", "status": "ready"},
    }), "_status": "running"}
    for metric in cards([zero, invalid]).values():
        assert metric["samples"] == 1 and metric["max_ms"] == metric["mean_ms"] == 0
        assert metric["pending"] == 0 and metric["missing"] == 1


def test_card_trends_use_all_records_and_keep_empty_intervals_as_gaps():
    period = report_range("custom", "2026-10-16", "2026-10-17")
    timing = {str(index): timing_view({
        "received": {"at": stamp(0)}, "worker": {"at": stamp(1)},
        "dispatch": {"at": stamp(4), "broker_received_at": stamp(3)},
    }) for index in range(51)}
    turns = [SimpleNamespace(
        id=str(index), status="completed",
        created_at="2026-10-16T01:00:00+00:00" if index < 50 else "2026-10-16T23:59:59+00:00",
    ) for index in range(51)]
    report = summarize(timing, turns, period)
    assert report["cards"]["startup"]["samples"] == 51  # Not the 50-row UI page.
    assert len(report["trend"]) == 24
    assert report["trend"][0]["startup"]["mean_ms"] is None
    assert report["trend"][1]["startup"]["samples"] == 50
    assert report["trend"][23]["startup"]["samples"] == 1
    assert sum(item["queue"]["samples"] for item in report["trend"]) == 51
    assert all(item["computer"]["mean_ms"] is None for item in report["trend"])
    assert report["trend"][-1]["end"] == period.end.isoformat()


def test_trend_handles_sub_micro_bucket_ranges_without_zero_width_intervals():
    period = report_range("custom", stamp(0), "2026-10-16T10:00:00.000001+00:00")
    turns = [SimpleNamespace(id="one", status="completed", created_at=stamp(0))]
    report = summarize({"one": timing_view({})}, turns, period)
    assert len(report["trend"]) == 1
    assert report["trend"][0]["start"] == period.start.isoformat()
    assert report["trend"][0]["end"] == period.end.isoformat()
    assert report["trend"][0]["startup"]["mean_ms"] is None

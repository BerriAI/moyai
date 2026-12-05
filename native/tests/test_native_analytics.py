"""Pure report semantics and native receipt/privacy tests; not provider E2E."""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from types import SimpleNamespace

import pytest
from pydantic_ai.messages import ToolCallPart
from pydantic_ai.tools import ToolDefinition

from moyai.contracts import Grant, NewMessage, NewSession, RunScope
from moyai.effects import EffectReceipts, effect_id
from moyai.inference_usage import InferenceUsage
from moyai.models import Connection, Session, Turn, new_id
from moyai.pr_publications import PRPublication, creation_receipt
from moyai.reporting.analytics import (
    UsageEvent,
    actual_cost,
    cost_per_merge,
    daily_usage,
    report_range,
    usage_totals,
)
from moyai.reporting.analytics_service import inference_event, unique_publications

START, END = "2026-10-01T00:00:00+00:00", "2026-10-04T00:00:00+00:00"


def test_proven_not_dispatched_ledger_is_not_an_unpriced_http_request():
    row = InferenceUsage(
        id="attempt", turn_id="turn", session_id="session", actor_id="actor", model="model",
        created_at=START, status="not_dispatched", coverage_error="not_dispatched",
        cost_status="missing", cost_usd=None,
    )
    event = inference_event(row)
    assert event.turn_id == "turn" and event.requests == 0 and event.cost is None
    totals = usage_totals([event]).view()
    assert totals["requests"] == totals["priced_requests"] == totals["unpriced_requests"] == 0
    assert totals["cost_usd"] is None
    for uncertain in ("interrupted", "failed", "pending"):
        row.status = uncertain
        assert inference_event(row).requests == 1


def test_utc_presets_match_legacy_calendar_controls_and_rolling_24_hours():
    clock = datetime(2026, 1, 2, 17, 30, tzinfo=UTC)
    week = report_range("7d", clock=clock)
    assert week.start.isoformat() == "2025-12-27T00:00:00+00:00"
    assert week.end.isoformat() == "2026-01-03T00:00:00+00:00"
    assert len(week.dates()) == 7
    day = report_range("24h", clock=clock)
    assert day.start == clock - timedelta(hours=24) and day.end == clock
    assert not day.contains(day.end) and day.contains(day.start)
    custom = report_range("custom", "2026-10-01T01:00:00+01:00", END)
    assert custom.start.isoformat() == START and len(custom.dates()) == 3
    for start, end in ((END, START), (START, START), ("invalid", END), ("2020-01-01", END)):
        with pytest.raises(ValueError):
            report_range("custom", start, end)


@pytest.mark.parametrize("value", ["NaN", "Infinity", "-1", "1e9999", True, None, "not money"])
def test_invalid_or_unreported_cost_never_becomes_zero(value):
    assert actual_cost(value, "actual", "response_usage") is None
    assert actual_cost("10", "missing", "response_usage") is None
    assert actual_cost("10", "actual", None) is None


def test_daily_bins_preserve_unknown_cost_and_explicit_partial_cumulative_values():
    period = report_range("custom", START, END)
    events = [
        UsageEvent("a", "t1", "s", "u", "model-a", datetime(2026, 10, 2, tzinfo=UTC), cost=Decimal("0.1")),
        UsageEvent("b", "t2", "s", "u", "model-a", datetime(2026, 10, 2, tzinfo=UTC)),
        UsageEvent("c", "t3", "s", "u", "model-b", datetime(2026, 10, 3, tzinfo=UTC), cost=Decimal(0)),
    ]
    rows = daily_usage(events, period)
    assert rows[0]["requests"] == 0 and rows[0]["cost_usd"] is None
    assert rows[0]["cumulative_cost_usd"] is None
    assert rows[1]["cost_usd"] == .1 and rows[1]["pricing_status"] == "partial"
    assert rows[2]["cost_usd"] == 0 and rows[2]["pricing_status"] == "priced"
    assert rows[2]["cumulative_cost_usd"] == .1 and rows[2]["cumulative_pricing_status"] == "partial"
    assert rows[2]["models"][0]["cost_usd"] is None
    assert cost_per_merge(usage_totals(events), 1, statuses_complete=True) is None
    assert cost_per_merge(usage_totals([events[2]]), 1, statuses_complete=True) == 0
    assert cost_per_merge(usage_totals([events[0]]), 0, statuses_complete=True) is None


def test_missing_token_observations_are_not_reported_as_zero():
    event = UsageEvent("a", "t", "s", "u", "model", datetime(2026, 10, 2, tzinfo=UTC))
    assert usage_totals([event]).view()["total_tokens"] is None
    assert usage_totals([]).view()["total_tokens"] == 0
    known = UsageEvent("b", "t", "s", "u", "model", event.created_at, total_tokens=0)
    assert usage_totals([known]).view()["total_tokens"] == 0
    partial = usage_totals([event, known]).view()
    assert partial["total_tokens"] == 0 and partial["token_coverage"] == .5


def test_receipt_dedup_enriches_identity_without_changing_original_creation_attribution():
    rows = [
        PRPublication(id="first", actor_id="original", created_at=START, url_key="same", number=1),
        PRPublication(id="repo", actor_id="later", created_at=END, url_key="same", number=1, repository_id=55),
        PRPublication(id="rich", actor_id="later", created_at=END, url_key="same", number=1, repository_id=55, github_id=101),
    ]
    result = unique_publications(rows)
    assert len(result) == 1
    assert result[0].id == "first" and result[0].actor_id == "original" and result[0].created_at == START
    assert result[0].repository_id == 55 and result[0].github_id == 101


def test_creation_requires_exact_tool_grant_structured_receipt_and_matching_repository():
    grant = Grant("a1234567-0000-0000-0000-000000000000", "github", 1, "encrypted", read_only=False)
    scope = RunScope("s", "t", "u", "model", [grant])
    tool = "github_a1234567_create_pull_request"
    args = {"owner": "example", "repo": "synthetic"}
    result = {"id": "123", "url": "https://github.com/example/synthetic/pull/12"}
    receipt = creation_receipt(scope, tool, args, json.dumps(result), START)
    assert receipt and receipt.number == 12 and receipt.github_id == 123
    for name, value in (
        ("shell", result),
        ("attach_session_link", result),
        ("github_a1234567_pull_request_read", result),
        ("github_ffffffff_create_pull_request", result),
        (tool, "Created a pull request: https://github.com/example/synthetic/pull/12"),
        (tool, {**result, "isError": True}),
        (tool, {**result, "number": 13}),
        (tool, {**result, "url": "https://github.com/another/repo/pull/12"}),
        (tool, {**result, "url": "https://github.com@evil.invalid/example/synthetic/pull/12"}),
    ):
        assert creation_receipt(scope, name, args, value, START) is None
    assert creation_receipt(RunScope("s", "t", "u", "m"), tool, args, result, START) is None


async def native_publication(runtime, actor, *, number=1, github_id=101, created_at=START):
    connection = Connection(
        id=new_id(), owner_id=actor.id, kind="github", name="Synthetic GitHub",
        credential=runtime.security.seal(f"synthetic-token-{actor.id}"), read_only=False,
    )
    async with runtime.database.sessions.begin() as db:
        db.add(connection)
    session = await runtime.database.create_session(actor, NewSession(
        title="PRIVATE_TITLE_DO_NOT_EXPORT", visibility="private",
    ))
    turn = await runtime.admission.submit(actor, session.id, NewMessage(
        prompt="PRIVATE_PROMPT_DO_NOT_EXPORT", request_key=new_id(), connections=[connection.id],
    ))
    await runtime.database.claim_next()
    scope = (await runtime.admission.prepare(turn.id)).scope
    name = f"github_{connection.id[:8]}_create_pull_request"
    args = {"owner": "example", "repo": "synthetic"}
    result = {
        "id": github_id, "number": number, "html_url": f"https://github.com/example/synthetic/pull/{number}",
        "base": {"repo": {"id": 55, "full_name": "example/synthetic"}},
        "created_at": created_at,
    }
    ctx = SimpleNamespace(deps=scope, run_id=turn.id)
    call = ToolCallPart(name, args, tool_call_id=f"create-{number}")
    capability = EffectReceipts(runtime.database)
    tool = ToolDefinition(name=name)
    await capability.reserve(scope, effect_id(ctx, call), name, args)
    await capability.after_tool_execute(ctx, call=call, tool_def=tool, args=args, result=result)
    async with runtime.database.sessions.begin() as db:
        publication = await db.get(PRPublication, effect_id(ctx, call))
        publication.created_at = created_at
        (await db.get(Session, session.id)).created_at = created_at
        (await db.get(Turn, turn.id)).created_at = created_at
    return publication, session, turn, connection, ctx, call, tool, args, result


async def ledger(runtime, actor, session, turn, *, timestamp=START, cost="0.1", model="test"):
    identity = new_id()
    async with runtime.database.sessions.begin() as db:
        row = InferenceUsage(
            id=identity, request_key=identity, session_id=session.id, turn_id=turn.id, actor_id=actor.id,
            model=model, provider_scope="synthetic", created_at=timestamp, finished_at=timestamp,
            input_tokens=20, output_tokens=10, total_tokens=30,
            cost_usd=cost, cost_status="actual" if cost is not None else "missing",
            cost_source="response_usage" if cost is not None else None, status="completed",
        )
        db.add(row)
    return row

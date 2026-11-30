"""Calendar host inputs: provider fixtures supplement the actual-app proof."""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock

import pytest
from app import google_calendar_sync as sync
from app.connector_errors import ConnectorError
from test_dot_sync import EMPTY, QUIET, finish, later
from test_personal_dot import observer

from moyai import dot_calendar_sync as calendar
from moyai import dot_sync
from moyai.connection_policy import ConnectionPolicy
from moyai.dot_models import DotDiscoveryTurn
from moyai.dot_status import read
from moyai.models import Connection
from moyai.oauth_models import OAuthCredential

STAMP = datetime(2026, 11, 29, 12, tzinfo=UTC)


def event(start=None, **fields):
    start = start or STAMP + timedelta(hours=2)
    return {
        "id": "event-1", "etag": '"v1"', "summary": "Project review",
        "url": "https://calendar.google.com/calendar/event?eid=synthetic",
        "content": "Review the project", "truncated_fields": [],
        "start": {"dateTime": start.isoformat()},
        "end": {"dateTime": (start + timedelta(hours=1)).isoformat()},
        **fields,
    }


@pytest.fixture
def provider(monkeypatch):
    metadata = {
        "id": "team-calendar", "etag": '"calendar-1"', "summary": "Team",
        "timeZone": "America/Los_Angeles", "accessRole": "owner",
    }
    listing = {"items": [metadata], "coverage": {"complete": True}, "next_arguments": None}
    upcoming = {"items": [event()], "coverage": {"complete": True}, "next_arguments": None,
                "timeZone": "America/Los_Angeles"}

    async def call(name, arguments, token):
        return listing if name == "google_calendar_calendars" else upcoming

    calls = AsyncMock(side_effect=call)
    changes = AsyncMock(return_value=sync.CalendarSyncResult(
        records=[], state=sync.CalendarSyncState(
            calendar_id="team-calendar", sync_token="t1", reconciliation=None,
            initial_time_min=(STAMP - timedelta(days=1)).isoformat(),
        ),
        outcome="reconciled", mode="full", reconciliation="initial", reset_required=True, pages_requested=1,
        coverage=sync.CalendarSyncCoverage(
            calendar_id="team-calendar", enumeration_complete=True, records_truncated=False, complete=True,
            initial_time_min=(STAMP - timedelta(days=1)).isoformat(),
        ),
    ))
    monkeypatch.setattr(calendar.calendar, "call", calls)
    monkeypatch.setattr(calendar.sync, "read_calendar_changes", changes)
    monkeypatch.setattr(dot_sync, "access_token", AsyncMock(return_value="synthetic"))
    return listing, upcoming, changes, calls


async def prepare(provider, *, old=None, stamp=STAMP, reusable=True):
    return await calendar.prepare(
        "synthetic", identity="account", revision=1, stamp=stamp.isoformat(),
        old=old, reusable=reusable, authorize=AsyncMock(),
    )


def unchanged(provider):
    provider[2].return_value = provider[2].return_value.model_copy(update={
        "outcome": "unchanged", "mode": "incremental", "reconciliation": None, "reset_required": False,
    })


async def test_calendar_scope_and_deadline(provider):
    first = await prepare(provider)
    assert first.complete and first.state == "read"
    assert first.next_check_at == (STAMP + timedelta(hours=1)).isoformat()
    assert first.records[0]["calendar_id"] == "team-calendar"
    unchanged(provider)
    second = await prepare(provider, old=first, stamp=STAMP + timedelta(minutes=30))
    assert second.state == "unchanged" and second.records == []
    assert second.baseline_at == first.baseline_at
    assert second.next_check_at == first.next_check_at
    assert second.time_min == first.time_min and second.time_max == first.time_max
    # Time alone invalidates reuse at the exact preparation boundary.
    third = await prepare(provider, old=second, stamp=STAMP + timedelta(hours=1))
    assert third.state == "read" and third.reason == "time_due"
    assert third.records
    assert provider[3].await_count == 5  # list x3, upcoming x2


@pytest.mark.parametrize("change", ["added", "removed", "timezone", "access", "etag"])
async def test_calendar_list_changes_prevent_skip(provider, change):
    first = await prepare(provider)
    unchanged(provider)
    if change == "added":
        provider[0]["items"].append({**provider[0]["items"][0], "id": "second-calendar"})
    elif change == "removed":
        provider[0]["items"].clear()
    else:
        provider[0]["items"][0][{"timezone": "timeZone", "access": "accessRole", "etag": "etag"}[change]] = {
            "timezone": "Europe/Paris", "access": "freeBusyReader", "etag": '"calendar-2"',
        }[change]
    result = await prepare(provider, old=first)
    assert result.state == "read"
    if change == "access":
        assert not result.complete


@pytest.mark.parametrize("partial", ["listing", "window", "sync", "record", "time", "budget"])
async def test_incomplete_reads_cannot_establish_baseline(provider, partial):
    if partial in {"listing", "window"}:
        provider[0 if partial == "listing" else 1]["coverage"]["complete"] = False
    elif partial == "sync":
        result = provider[2].return_value
        provider[2].return_value = result.model_copy(update={"coverage": result.coverage.model_copy(update={"complete": False})})
    elif partial == "record":
        provider[1]["items"][0]["truncated_fields"] = ["description"]
    elif partial == "time":
        provider[1]["items"][0]["start"] = {"dateTime": "2026-11-29T12:00:00"}
    else:
        provider[1]["items"] = [event(id=str(n), description="x" * 1900) for n in range(20)]
    result = await prepare(provider)
    assert not result.complete
    assert result.checkpoint is None and result.next_check_at is None
    assert result.reason == "incomplete"


def test_all_day_dst_and_recurring_instances():
    stamp = datetime(2026, 11, 1, 6, tzinfo=UTC)
    record = {**event(), "start": {"date": "2026-11-02"}, "end": {"date": "2026-11-03"}}
    assert calendar.reconsider_at([record], "America/Los_Angeles", stamp) == datetime(2026, 11, 1, 8, tzinfo=UTC)
    # An already expanded instance is timed as supplied; no RRULE engine.
    instance = event(STAMP + timedelta(minutes=90), recurringEventId="series")
    assert calendar.reconsider_at([instance], "America/Los_Angeles", STAMP) == STAMP + timedelta(minutes=30)
    instance["status"] = "cancelled"
    assert calendar.reconsider_at([instance], "America/Los_Angeles", STAMP) == STAMP + timedelta(hours=3)


def test_url_identity_is_preserved_and_url_less_records_cannot_change_identity():
    original = event(url="https://calendar.google.com/calendar/event?eid=synthetic")
    rows, complete = calendar.bounded_records([original], "a")
    normalized = rows[0]
    assert complete
    assert normalized["url"] == original["url"] and normalized["id"] == original["id"]
    bare = event()
    del bare["url"]
    for identity in ("a", "b"):
        rows, complete = calendar.bounded_records([bare], identity)
        assert rows == [] and not complete


@pytest.mark.parametrize("field", ["id", "etag", "updated", "url", "html_url", "web_url", "permalink"])
def test_oversized_identity_or_version_is_omitted_without_clipping(field):
    rows, complete = calendar.bounded_records([event(**{field: "x" * 2100})], "team-calendar")
    assert rows == [] and not complete


async def calendar_observer(runtime, actor):
    async with runtime.database.sessions.begin() as db:
        account = Connection(
            owner_id=actor.id, kind="google_calendar", name="Test calendar", credential=runtime.security.seal(""),
            read_only=True, enabled=True, shared=False,
            policy=ConnectionPolicy(
                oauth=True, oauth_account="test-account", allowed_tools=["calendars", "events", "event"],
            ).model_dump_json(),
        )
        db.add(account)
        await db.flush()
        db.add(OAuthCredential(connection_id=account.id, encrypted=runtime.security.seal({}), revision=1))
    return await observer(runtime, actor, connection=account, discovery=True)


async def test_accepted_calendar_skip_settles_and_reports_scope(runtime, actor, provider):
    current = datetime.now(UTC)
    provider[1]["items"] = [event(current + timedelta(hours=2))]
    setup = await calendar_observer(runtime, actor)
    result = await dot_sync.prepare(runtime.database, setup[3].scope, include_calendar=True)
    assert not result.skip and "host_calendar_reads" in result.prompt
    await finish(runtime, setup[3])
    unchanged(provider)
    prepared = await later(runtime, actor, setup)
    result = await dot_sync.prepare(runtime.database, prepared.scope, include_calendar=True)
    assert result.skip
    assert await dot_sync.prepare(runtime.database, prepared.scope, include_calendar=True) == result
    assert await runtime.database.save_result(prepared.scope, conversation=EMPTY, output=QUIET, workspace=None, usage={})
    await runtime.database.settle(prepared.scope.turn_id)
    status = await read(runtime.database, actor, None)
    assert status.checks[0].accounts[0].provider == "google_calendar"
    assert status.checks[0].accounts[0].read_status == "unchanged"
    assert "reconsideration deadline" in status.checks[0].explanation


async def test_deadline_crossed_before_publication_rejects_skip(runtime, actor, provider):
    provider[1]["items"] = [event(datetime.now(UTC) + timedelta(hours=2))]
    setup = await calendar_observer(runtime, actor)
    await dot_sync.prepare(runtime.database, setup[3].scope, include_calendar=True)
    await finish(runtime, setup[3])
    unchanged(provider)
    prepared = await later(runtime, actor, setup)
    assert (await dot_sync.prepare(runtime.database, prepared.scope, include_calendar=True)).skip
    async with runtime.database.sessions.begin() as db:
        occurrence = await db.get(DotDiscoveryTurn, prepared.scope.turn_id)
        plan = dot_sync.unpack(runtime.database, occurrence)
        plan.accounts[setup[1].id].next_check_at = (datetime.now(UTC) - timedelta(seconds=1)).isoformat()
        occurrence.sync_probe = runtime.security.seal(plan.model_dump_json())
    with pytest.raises(PermissionError, match="stale"):
        await runtime.database.save_result(prepared.scope, conversation=EMPTY, output=QUIET, workspace=None, usage={})


async def test_failed_calendar_read_falls_back_without_cursor(runtime, actor, provider):
    setup = await calendar_observer(runtime, actor)
    provider[2].side_effect = ConnectorError("Unavailable.", code="transport_error", dispatched=True)
    result = await dot_sync.prepare(runtime.database, setup[3].scope, include_calendar=True)
    assert not result.skip
    host = json.loads(result.prompt)["host_calendar_reads"][setup[1].id]
    assert host["state"] == "unavailable" and not host["complete"]


async def test_old_activity_does_not_add_calendar_io(runtime, actor, provider):
    setup = await calendar_observer(runtime, actor)
    assert await dot_sync.prepare(runtime.database, setup[3].scope) == dot_sync.SyncInput()
    provider[3].assert_not_called()

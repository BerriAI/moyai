"""Host sync contracts through Google's real SDK with an offline HTTP transport."""
from __future__ import annotations

import asyncio
import json
import threading
from datetime import UTC, date, datetime, timedelta, timezone
from typing import cast
from urllib.parse import parse_qs, unquote, urlsplit

import httplib2
import pytest
from app import google_calendar_sync as sync
from app import google_calendar_tools as calendar
from app.connector_errors import ConnectorError
from google.auth.exceptions import GoogleAuthError
from googleapiclient.http import HttpRequest
from pydantic import ValidationError

TOKEN = "synthetic-calendar-access-token"
PRIVATE = "synthetic-private-provider-detail"
INITIAL_TIME_MIN = "2026-11-28T12:00:00+00:00"


@pytest.fixture
def provider():
    class Provider:
        def __init__(self):
            self.responses = []
            self.calls = []
            self.transports = []
            self.sleeps = []

        def add(self, data, *, status=200, headers=None):
            self.responses.append((
                httplib2.Response({"status": str(status), "content-type": "application/json", **(headers or {})}),
                json.dumps(data).encode(),
            ))

        def service(self, token):
            return cast(sync.Service, calendar._service(token, http_factory=Transport, request_builder=Request))

        async def read(self, state=None, *, max_pages=3, token=TOKEN, initial_time_min=INITIAL_TIME_MIN):
            return await sync.read_calendar_changes(
                token, state, initial_time_min=initial_time_min, max_pages=max_pages, service_factory=self.service,
            )

        def query(self, index):
            return parse_qs(urlsplit(self.calls[index]["uri"]).query)

    backend = Provider()

    class Transport(httplib2.Http):
        def __init__(self):
            self.timeout = calendar.TIMEOUT_SECONDS
            self.closed = False
            self.follow_redirects = True
            backend.transports.append(self)

        def request(self, uri, method="GET", body=None, headers=None, **kwargs):
            backend.calls.append({
                "uri": uri, "method": method, "body": body, "headers": headers, "thread": threading.get_ident(),
            })
            response = backend.responses.pop(0)
            if isinstance(response, Exception):
                raise response
            return response

        def close(self):
            self.closed = True

    class Request(HttpRequest):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            self._sleep = backend.sleeps.append
            self._rand = lambda: 0.5

    return backend


def event(**extra):
    return {
        "kind": "calendar#event", "id": "event-1", "etag": '"event-revision"',
        "status": "confirmed", "updated": "2026-11-28T09:00:00Z", "summary": "Planning",
        "start": {"dateTime": "2026-11-28T10:00:00-08:00", "timeZone": "America/Los_Angeles"},
        "end": {"dateTime": "2026-11-28T11:00:00-08:00", "timeZone": "America/Los_Angeles"},
        **extra,
    }


def page(items=(), **extra):
    return {"kind": "calendar#events", "items": list(items), **extra}


def ready(**extra):
    return sync.CalendarSyncState(
        sync_token="sync-1", reconciliation=None, initial_time_min=INITIAL_TIME_MIN, **extra,
    )


async def test_initial_pages_require_final_token_and_report_single_calendar_coverage(provider):
    provider.add(page([event()], nextPageToken="page-2"))
    first = await provider.read(max_pages=1)
    assert first.outcome == "partial" and first.mode == "full" and first.reset_required
    assert first.reconciliation == "initial" and first.state.sync_token is None
    assert first.state.page_token == "page-2" and first.state.changes_seen
    assert not first.coverage.enumeration_complete and not first.coverage.complete
    assert first.coverage.calendar_id == "primary" and not first.coverage.account_complete
    assert first.state.version == 2
    assert first.state.initial_time_min == first.coverage.initial_time_min == INITIAL_TIME_MIN
    assert provider.query(0)["timeMin"] == [INITIAL_TIME_MIN]
    assert first.records[0]["etag"] == '"event-revision"'

    # Rehydrate host storage: the final page cannot forget earlier staged records.
    stored = sync.CalendarSyncState.model_validate_json(first.state.model_dump_json())
    provider.add(page(nextSyncToken="sync-1"))
    final = await provider.read(stored, initial_time_min="2026-11-30T12:00:00+00:00")
    assert final.outcome == "reconciled" and not final.reset_required
    assert final.state.sync_token == "sync-1" and final.state.page_token is None
    assert final.state.reconciliation is None and not final.state.changes_seen
    assert final.coverage.enumeration_complete and final.coverage.complete
    assert not final.coverage.account_complete
    assert provider.query(1)["pageToken"] == ["page-2"]
    assert provider.query(1)["timeMin"] == [INITIAL_TIME_MIN]
    assert final.state.initial_time_min == INITIAL_TIME_MIN
    assert "syncToken" not in provider.query(1)
    assert first.state == stored  # Input state is never modified.


async def test_sdk_query_stays_legal_identical_and_bound_to_calendar(provider, monkeypatch):
    builds = []
    original = calendar.build

    def build(*args, **kwargs):
        builds.append(kwargs)
        return original(*args, **kwargs)

    monkeypatch.setattr(calendar, "build", build)
    calendar_id = "calendar/a?x=1&y=%2F#fragment"
    provider.add(page(nextSyncToken="sync+/=?&one"))
    baseline = await provider.read(sync.CalendarSyncState(calendar_id=calendar_id, page_size=2))
    provider.add(page(nextPageToken="page+/=?&two"))
    provider.add(page(nextSyncToken="sync-2"))
    result = await provider.read(baseline.state)
    assert result.outcome == "unchanged"
    assert result.coverage.calendar_id == calendar_id
    initial = provider.query(0)
    assert initial["singleEvents"] == ["false"]
    assert initial["showDeleted"] == initial["showHiddenInvitations"] == ["true"]
    assert initial["maxResults"] == ["2"] and initial["maxAttendees"] == ["20"]
    assert "nextSyncToken" in initial["fields"][0]
    assert initial["timeMin"] == [INITIAL_TIME_MIN]
    forbidden = {"iCalUID", "orderBy", "privateExtendedProperty", "q", "sharedExtendedProperty",
                 "timeMax", "updatedMin"}
    common = {key: value for key, value in initial.items() if key != "timeMin"}
    for index, call in enumerate(provider.calls):
        query = provider.query(index)
        assert not forbidden & query.keys()
        assert {key: value for key, value in query.items()
                if key not in {"pageToken", "syncToken", "timeMin"}} == common
        assert ("timeMin" in query) == (index == 0)
        uri = urlsplit(call["uri"])
        assert uri.hostname == "www.googleapis.com" and uri.scheme == "https"
        parts = uri.path.split("/")
        assert len(parts) == 6 and parts[-1] == "events"
        assert unquote(parts[-2]) == calendar_id and "x" not in query
        assert call["method"] == "GET" and call["body"] is None
        assert call["headers"]["authorization"] == f"Bearer {TOKEN}" and TOKEN not in call["uri"]
        assert call["thread"] != threading.get_ident()
    assert provider.query(1)["syncToken"] == provider.query(2)["syncToken"] == ["sync+/=?&one"]
    assert provider.query(2)["pageToken"] == ["page+/=?&two"]
    assert all(t.closed and not t.follow_redirects and t.timeout == 20 for t in provider.transports)
    assert all(b["static_discovery"] and not b["cache_discovery"] and b["num_retries"] == 0 for b in builds)
    assert all(b["http"]._max_refresh_attempts == 0 for b in builds)


async def test_full_pages_within_one_call_keep_one_lower_bound_without_an_upper_bound(provider):
    provider.add(page(nextPageToken="second"))
    provider.add(page([event()], nextPageToken="third"))
    provider.add(page(nextSyncToken="complete"))
    result = await provider.read()
    assert result.outcome == "reconciled" and result.state.sync_token == "complete"
    assert result.pages_requested == 3
    assert all(provider.query(i)["timeMin"] == [INITIAL_TIME_MIN] for i in range(3))
    assert all(not {"syncToken", "timeMax", "orderBy"} & provider.query(i).keys() for i in range(3))
    assert result.coverage.initial_time_min == INITIAL_TIME_MIN


async def test_full_lower_bound_is_utc_whole_seconds_from_caller_instant(provider):
    captured = datetime(2026, 11, 1, 12, 30, 45, 123456, tzinfo=timezone(timedelta(hours=-8)))
    provider.add(page(nextSyncToken="complete"))
    result = await provider.read(initial_time_min=(captured - timedelta(days=1)).isoformat())
    assert result.state.initial_time_min == "2026-10-31T20:30:45+00:00"
    assert provider.query(0)["timeMin"] == [result.state.initial_time_min]


async def test_existing_state_can_supply_bound_when_keyword_is_omitted(provider):
    provider.add(page(nextPageToken="full-second"))
    first = await provider.read(max_pages=1)
    provider.add(page(nextSyncToken="complete"))
    final = await sync.read_calendar_changes(TOKEN, first.state, service_factory=provider.service)
    assert final.outcome == "reconciled"
    assert provider.query(1)["timeMin"] == [INITIAL_TIME_MIN]
    provider.add(page(nextSyncToken="next"))
    unchanged = await sync.read_calendar_changes(TOKEN, final.state, service_factory=provider.service)
    assert unchanged.outcome == "unchanged" and "timeMin" not in provider.query(2)
    provider.add({}, status=410)
    provider.add(page(nextSyncToken="replacement"))
    reset = await sync.read_calendar_changes(TOKEN, unchanged.state, service_factory=provider.service)
    assert reset.outcome == "reconciled" and reset.reset_required
    assert provider.query(4)["timeMin"] == [INITIAL_TIME_MIN]


async def test_incremental_changes_survive_resumption_and_empty_last_page(provider):
    provider.add(page([event()], nextPageToken="page-2"))
    first = await provider.read(ready(), max_pages=1)
    assert first.outcome == "partial" and first.state.sync_token == "sync-1"
    assert not first.reset_required and first.state.changes_seen
    provider.add(page(nextSyncToken="sync-2"))
    final = await provider.read(first.state.model_dump())
    assert final.outcome == "changed" and final.records == []
    assert final.state.sync_token == "sync-2" and not final.state.changes_seen
    assert provider.query(1)["syncToken"] == ["sync-1"]
    assert "timeMin" not in provider.query(1)
    provider.add(page(nextSyncToken="sync-3"))
    unchanged = await provider.read(final.state)
    assert unchanged.outcome == "unchanged" and unchanged.state.sync_token == "sync-3"
    assert not unchanged.reset_required


async def test_empty_short_pages_are_not_unchanged_until_all_pages_read(provider):
    provider.add(page(nextPageToken="page-2"))
    first = await provider.read(ready(), max_pages=1)
    assert first.outcome == "partial" and not first.state.changes_seen
    provider.add(page(nextPageToken="page-3"))
    provider.add(page(nextSyncToken="sync-2"))
    final = await provider.read(first.state)
    assert final.outcome == "unchanged" and final.pages_requested == 2
    assert all(provider.query(i)["syncToken"] == ["sync-1"] for i in range(3))


async def test_410_after_a_delta_discards_it_and_reconciles_even_an_empty_calendar(provider):
    provider.add(page([event(id="obsolete-delta")], nextPageToken="page-2"))
    provider.add({"error": {"message": PRIVATE}}, status=410)
    provider.add(page(nextSyncToken="replacement"))
    result = await provider.read(ready(), initial_time_min="2026-11-30T12:00:00+00:00")
    assert result.outcome == "reconciled" and result.mode == "full" and result.reset_required
    assert result.reconciliation == "cursor_expired" and result.records == []
    assert result.state.sync_token == "replacement"
    assert result.pages_requested == 3 and provider.sleeps == []
    assert provider.query(1)["syncToken"] == ["sync-1"] and provider.query(1)["pageToken"] == ["page-2"]
    assert not {"syncToken", "pageToken"} & provider.query(2).keys()
    assert provider.query(2)["timeMin"] == ["2026-11-30T12:00:00+00:00"]
    assert result.state.initial_time_min == result.coverage.initial_time_min == "2026-11-30T12:00:00+00:00"


async def test_410_at_budget_boundary_returns_resumable_reconciliation_not_unchanged(provider):
    provider.add({}, status=410)
    result = await provider.read(
        ready(page_token="page-2", changes_seen=True), max_pages=1, initial_time_min="2026-11-29T12:00:00+00:00",
    )
    assert result.outcome == "partial" and result.reset_required and result.records == []
    assert result.state.sync_token is None and result.state.page_token is None
    assert result.state.reconciliation == "cursor_expired" and not result.state.changes_seen
    assert not result.coverage.enumeration_complete
    assert result.state.initial_time_min == "2026-11-29T12:00:00+00:00"
    provider.add(page([event(id="current")], nextPageToken="full-page-2"))
    partial = await provider.read(
        result.state.model_dump(mode="json"), max_pages=1, initial_time_min="2026-12-01T12:00:00+00:00",
    )
    assert partial.reset_required and partial.outcome == "partial"
    assert "syncToken" not in provider.query(1)
    assert provider.query(1)["timeMin"] == [result.state.initial_time_min]
    provider.add(page(nextSyncToken="replacement"))
    final = await provider.read(partial.state, initial_time_min="2026-12-02T12:00:00+00:00")
    assert final.outcome == "reconciled" and not final.reset_required
    assert final.reconciliation == "cursor_expired" and final.state.sync_token == "replacement"
    assert provider.query(2)["timeMin"] == [result.state.initial_time_min]


async def test_full_sync_410_is_a_failure_not_an_unbounded_recovery_loop(provider):
    provider.add({}, status=410)
    provider.add({"error": {"message": PRIVATE}}, status=410)
    original = ready()
    with pytest.raises(ConnectorError) as caught:
        await provider.read(original, max_pages=5)
    assert caught.value.code == "not_found" and caught.value.status_code == 410
    assert PRIVATE not in str(caught.value) and original.sync_token == "sync-1"
    assert len(provider.calls) == 2 and provider.transports[0].closed


async def test_cancellation_tombstones_masters_and_moved_all_day_instances_are_retained(provider):
    provider.add(page([
        {"id": "deleted-event", "status": "cancelled"},
        event(id="series", recurrence=["RRULE:FREQ=WEEKLY;BYDAY=SA"]),
        event(id="moved", recurringEventId="series", originalStartTime={"date": "2026-11-28"},
              start={"date": "2026-11-29"}, end={"date": "2026-11-30"}),
        {"id": "cancelled-instance", "status": "cancelled", "recurringEventId": "series",
         "originalStartTime": {"date": "2026-12-05"}},
    ], nextSyncToken="sync-2", etag='"collection-revision"'))
    result = await provider.read(ready())
    assert result.outcome == "changed"
    deleted, master, moved, cancelled = result.records
    assert deleted["status"] == "cancelled" and deleted["all_day"] is None
    assert not {"summary", "updated", "etag", "start", "end"} & deleted.keys()
    assert master["recurrence"] == ["RRULE:FREQ=WEEKLY;BYDAY=SA"]
    assert moved["originalStartTime"] == {"date": "2026-11-28"}
    assert moved["all_day"] and moved["end"] == {"date": "2026-11-30"}
    assert cancelled["recurringEventId"] == "series" and "etag" not in cancelled
    assert not result.coverage.single_events and result.coverage.include_cancelled


async def test_full_sync_keeps_ongoing_recurring_master_that_started_before_lower_bound(provider):
    provider.add(page([
        event(id="ongoing-series", start={"dateTime": "2024-01-01T10:00:00Z"},
              end={"dateTime": "2024-01-01T11:00:00Z"}, recurrence=["RRULE:FREQ=WEEKLY"]),
        {"id": "cancelled-exception", "status": "cancelled", "recurringEventId": "ongoing-series",
         "originalStartTime": {"dateTime": "2026-11-30T10:00:00Z"}},
    ], nextSyncToken="complete"))
    result = await provider.read()
    assert result.outcome == "reconciled" and result.coverage.complete
    assert [record["id"] for record in result.records] == ["ongoing-series", "cancelled-exception"]
    assert result.records[0]["recurrence"] == ["RRULE:FREQ=WEEKLY"]
    assert result.records[1]["originalStartTime"] == {"dateTime": "2026-11-30T10:00:00Z"}
    assert provider.query(0)["singleEvents"] == ["false"]


async def test_truncated_record_coverage_survives_later_empty_pages(provider):
    provider.add(page([event(description="d" * 5000, attendeesOmitted=True)], nextPageToken="page-2"))
    first = await provider.read(max_pages=1)
    assert first.state.records_truncated and first.coverage.records_truncated
    assert first.records[0]["truncated_fields"] == ["attendees", "description"]
    provider.add(page(nextSyncToken="sync-1"))
    final = await provider.read(first.state)
    assert final.outcome == "reconciled" and final.coverage.enumeration_complete
    assert final.coverage.records_truncated and not final.coverage.complete


@pytest.mark.parametrize("response", [
    page(),
    page(nextSyncToken=""),
    page(nextSyncToken=None),
    page(nextSyncToken=123),
    page(nextPageToken="   "),
    page(nextSyncToken="s" * 8193),
    page(nextPageToken="p", nextSyncToken="s"),
    page(nextPageToken="repeated"),
    page([event(), event(id="overflow")], nextSyncToken="s"),
    page([{"status": "cancelled"}], nextSyncToken="s"),
    {"kind": "calendar#events", "items": {}, "nextSyncToken": "s"},
    {"kind": "wrong", "nextSyncToken": "s"},
])
async def test_invalid_pages_cannot_advance_a_cursor_or_claim_unchanged(provider, response):
    state = ready(page_size=1, page_token="repeated")
    provider.add(response)
    with pytest.raises(ConnectorError) as caught:
        await provider.read(state)
    assert caught.value.code == "invalid_response"
    assert state.sync_token == "sync-1" and state.page_token == "repeated"
    assert len(provider.calls) == 1 and provider.transports[0].closed


async def test_page_cycle_within_a_batch_fails_closed(provider):
    provider.add(page(nextPageToken="a"))
    provider.add(page(nextPageToken="b"))
    provider.add(page(nextPageToken="a"))
    with pytest.raises(ConnectorError, match="invalid response"):
        await provider.read(ready())
    assert len(provider.calls) == 3


async def test_batch_memory_and_requests_are_bounded_and_final_cursor_is_not_fabricated(provider):
    for index in range(sync.MAX_PAGES):
        provider.add(page([event(id=f"{index}-{n}") for n in range(sync.MAX_PAGE_SIZE)],
                          nextPageToken=f"page-{index + 1}"))
    result = await provider.read(max_pages=sync.MAX_PAGES)
    assert len(result.records) == sync.MAX_PAGES * sync.MAX_PAGE_SIZE
    assert result.outcome == "partial" and result.state.sync_token is None
    assert result.pages_requested == len(provider.calls) == sync.MAX_PAGES
    assert result.state.page_token == f"page-{sync.MAX_PAGES}"


@pytest.mark.parametrize("state", [
    {"calendar_id": ""}, {"page_size": 0}, {"page_size": 101}, {"page_size": True},
    {"version": 1}, {"time_min": "2026-11-28T00:00:00Z"},
    {"sync_token": "s"}, {"reconciliation": None},
    {"changes_seen": True}, {"records_truncated": True, "page_token": "p"},
    {"sync_token": "s", "reconciliation": None}, {"page_token": "p"},
    {"reconciliation": "cursor_expired"},
    {"initial_time_min": "2026-11-28T00:00:00"},
    {"initial_time_min": "2026-11-28T00:00:00.123Z"},
    {"initial_time_min": "2026-11-99T00:00:00Z"},
    {"initial_time_min": "2026-11-28T00:00:00+24:00"},
    {"initial_time_min": 1795900000},
])
async def test_invalid_state_is_rejected_before_transport_creation(provider, state):
    with pytest.raises(ConnectorError) as caught:
        await provider.read(state)
    assert caught.value.code == "invalid_arguments" and caught.value.dispatched is False
    assert not provider.transports


@pytest.mark.parametrize("initial_time_min", [
    None, True, 1795900000, date(2026, 11, 29), datetime(2026, 11, 29, 12),
    datetime(2026, 11, 29, 12, tzinfo=UTC), "2026-11-29T12:00:00",
    "2026-11-29T12:00:00+24:00", "2026-11-99T12:00:00Z", "2026-11-29",
    "2026-11-29T12:00:00." + "1" * 40 + "Z",
])
async def test_invalid_initial_time_is_rejected_before_transport_creation(provider, initial_time_min):
    with pytest.raises(ConnectorError) as caught:
        await provider.read(initial_time_min=initial_time_min)
    assert caught.value.code == "invalid_arguments" and caught.value.dispatched is False
    assert not provider.transports


@pytest.mark.parametrize("budget", [0, 6, True, "2", 1.5])
async def test_invalid_budget_is_rejected_before_transport_creation(provider, budget):
    with pytest.raises(ConnectorError) as caught:
        await provider.read(max_pages=budget)
    assert caught.value.code == "invalid_arguments" and not provider.transports


@pytest.mark.parametrize("token", ["", "  ", None, 1])
async def test_missing_access_token_is_rejected_before_transport_creation(provider, token):
    with pytest.raises(ConnectorError) as caught:
        await provider.read(token=token)
    assert caught.value.code == "unauthorized" and not provider.transports


def test_private_state_is_immutable_and_tokens_are_not_in_repr():
    state = ready(page_token="private-page-token")
    assert "sync-1" not in repr(state) and "private-page-token" not in repr(state)
    with pytest.raises(ValidationError):
        state.calendar_id = "another-calendar"


@pytest.mark.parametrize(("status", "reason", "code", "retryable", "attempts"), [
    (400, "badRequest", "invalid_request", False, 1),
    (401, "authError", "unauthorized", False, 1),
    (403, "forbidden", "forbidden", False, 1),
    (404, "notFound", "not_found", False, 1),
    (429, "rateLimitExceeded", "rate_limited", True, 3),
    (403, "userRateLimitExceeded", "rate_limited", True, 3),
    (503, "backendError", "provider_error", True, 3),
])
async def test_provider_failures_keep_connector_metadata_and_only_sdk_retries(
    provider, status, reason, code, retryable, attempts,
):
    for _ in range(attempts):
        provider.add({"error": {"message": PRIVATE, "errors": [{"reason": reason}]}},
                     status=status, headers={"retry-after": "17"})
    state = ready()
    with pytest.raises(ConnectorError) as caught:
        await provider.read(state)
    error = caught.value
    assert error.code == code and error.retryable is retryable and error.status_code == status
    assert error.retry_after == 17 and error.dispatched
    assert PRIVATE not in str(error) and TOKEN not in str(error)
    assert len(provider.calls) == attempts and len(provider.sleeps) == attempts - 1
    assert all(provider.query(i) == provider.query(0) for i in range(attempts))
    assert state.sync_token == "sync-1" and provider.transports[0].closed


async def test_failed_later_page_returns_no_partial_result_or_advanced_state(provider):
    original = ready()
    provider.add(page([event()], nextPageToken="page-2"))
    provider.add({"error": {"message": PRIVATE}}, status=401)
    with pytest.raises(ConnectorError) as caught:
        await provider.read(original)
    assert caught.value.code == "unauthorized"
    assert original.sync_token == "sync-1" and original.page_token is None
    assert len(provider.calls) == 2 and not provider.sleeps


async def test_transient_recovery_repeats_same_cursor_and_closes_transport(provider):
    provider.add({"error": {"message": PRIVATE}}, status=503)
    provider.add(page(nextSyncToken="sync-2"))
    result = await provider.read(ready())
    assert result.outcome == "unchanged" and result.pages_requested == 1
    assert provider.query(0) == provider.query(1) and len(provider.sleeps) == 1
    assert provider.transports[0].closed


async def test_full_sync_sdk_retry_keeps_captured_lower_bound(provider):
    provider.add({"error": {"message": PRIVATE}}, status=503)
    provider.add(page(nextSyncToken="complete"))
    result = await provider.read()
    assert result.outcome == "reconciled" and result.pages_requested == 1
    assert provider.query(0) == provider.query(1)
    assert provider.query(1)["timeMin"] == [INITIAL_TIME_MIN]
    assert len(provider.sleeps) == 1 and provider.transports[0].closed


@pytest.mark.parametrize(("failure", "code"), [
    (OSError(PRIVATE), "transport_error"),
    (GoogleAuthError(PRIVATE), "unauthorized"),
    (ValueError(PRIVATE), "provider_error"),
])
async def test_transport_and_sdk_failures_are_sanitized(provider, failure, code):
    provider.responses.append(failure)
    with pytest.raises(ConnectorError) as caught:
        await provider.read()
    assert caught.value.code == code and PRIVATE not in str(caught.value)
    assert provider.transports[0].closed


async def test_concurrent_reads_own_independent_transports(provider):
    provider.add(page(nextSyncToken="a"))
    provider.add(page(nextSyncToken="b"))
    results = await asyncio.gather(provider.read(), provider.read())
    assert {result.state.sync_token for result in results} == {"a", "b"}
    assert len(provider.transports) == 2 and all(t.closed for t in provider.transports)

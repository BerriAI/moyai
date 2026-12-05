"""Calendar change probes and time-aware reuse for an admitted attention check.

Google owns recurrence expansion and incremental cursors. This module bounds the
account reads and records when time alone makes the last research stale. The
existing automation still owns when checks run.
"""

from __future__ import annotations

import json
from collections.abc import Awaitable, Callable
from datetime import UTC, date, datetime, time, timedelta
from typing import Literal, cast
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from app import google_calendar_sync as sync
from app import google_calendar_tools as calendar
from pydantic import BaseModel, ConfigDict, Field

from .dot_evidence import IDENTITY_FIELDS, VERSION_FIELDS

MAX_CALENDARS = 4
MAX_EVENTS = 30
WINDOW = timedelta(days=7)
RECHECK_AFTER = timedelta(hours=3)


class CalendarCheckpoint(BaseModel):
    model_config = ConfigDict(extra="forbid")

    # Metadata is compared as well as the set of calendars: timezone/access and
    # a renamed calendar can change the meaning of an otherwise unchanged event.
    calendars: dict[str, dict[str, str | bool]]
    cursors: dict[str, sync.CalendarSyncState]


class CalendarInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    provider: Literal["google_calendar"] = "google_calendar"
    identity: str
    revision: int
    state: Literal["read", "unchanged", "unavailable"]
    checkpoint: CalendarCheckpoint | None = None
    baseline_at: str
    complete: bool = False
    records: list[dict[str, str | int | bool]] = Field(default_factory=list)
    next_check_at: str | None = None
    reason: Literal["initial", "changed", "time_due", "unchanged", "incomplete"] = "initial"
    time_min: str = ""
    time_max: str = ""


def before_deadline(account: CalendarInput, stamp: datetime) -> bool:
    return account.next_check_at is not None and stamp < datetime.fromisoformat(account.next_check_at)


def event_time(value: calendar.EventTime, zone: str) -> datetime:
    """Resolve all-day dates in the calendar zone, never the worker's timezone."""
    if "dateTime" in value:
        result = datetime.fromisoformat(value["dateTime"])
        if result.tzinfo is None:
            raise ValueError("An event timestamp needs an offset.")
        return result.astimezone(UTC)
    if "date" not in value:
        raise ValueError("An event needs a date or timestamp.")
    return datetime.combine(date.fromisoformat(value["date"]), time.min, ZoneInfo(zone)).astimezone(UTC)


def reconsider_at(
    records: list[calendar.CalendarRecord], zone: str, stamp: datetime,
) -> datetime:
    """Revisit at preparation windows, start/end, or the maximum reuse age."""
    deadline = stamp + RECHECK_AFTER
    for record in records:
        if record.get("status") == "cancelled":
            continue
        if "start" not in record or "end" not in record:
            raise ValueError("An active event needs start and end times.")
        start = event_time(record["start"], zone)
        end = event_time(record["end"], zone)
        if end <= start:
            raise ValueError("An event must have a positive interval.")
        for boundary in (start - timedelta(days=1), start - timedelta(hours=1), start, end):
            if stamp < boundary < deadline:
                deadline = boundary
    return deadline


def bounded_records(
    records: list[calendar.CalendarRecord], calendar_id: str,
) -> tuple[list[dict[str, str | int | bool]], bool]:
    result: list[dict[str, str | int | bool]] = []
    complete = True
    for source in records:
        # Preserve canonical provider URLs and existing dismissal identities.
        # Bare event IDs are calendar-local; inventing a new qualified identity
        # here would bypass owner controls saved under the legacy identity.
        if not source.get("url"):
            complete = False
            continue
        record = {**source, "calendar_id": calendar_id}
        complete &= not bool(source["truncated_fields"])
        scalars = {
            key: value for key, value in record.items()
            if isinstance(value, (str, int, bool)) and len(key) <= 100
        }
        if any(isinstance(value, str) and len(value) > 2000 for value in scalars.values()):
            complete = False
        # Identity/version are exact or the row is omitted, not clipped.
        if any(
            isinstance(scalars.get(key), str) and len(str(scalars[key])) > 2000
            for key in (*IDENTITY_FIELDS, *VERSION_FIELDS)
        ):
            continue
        result.append({key: value[:2000] if isinstance(value, str) else value for key, value in scalars.items()})
    return result, complete


async def prepare(
    token: str, *, identity: str, revision: int, stamp: str,
    old: CalendarInput | None, reusable: bool, authorize: Callable[[], Awaitable[None]],
    on_calendars: Callable[[dict[str, dict[str, str | bool]]], Awaitable[None]] | None = None,
) -> CalendarInput:
    captured = datetime.fromisoformat(stamp)
    start = captured.replace(microsecond=0)
    account = CalendarInput(
        identity=identity, revision=revision, state="unavailable", baseline_at=stamp,
        time_min=start.isoformat(), time_max=(start + WINDOW).isoformat(),
    )
    # Reading the list on every check detects additions/removals and permission
    # changes; an event token for one calendar cannot prove account-wide equality.
    listing = cast(calendar.PageResult, await calendar.call("google_calendar_calendars", {
        "page_size": MAX_CALENDARS, "include_hidden": True,
    }, token))
    await authorize()
    complete = listing["coverage"].get("complete") is True
    selected = {
        entry["id"]: {
            key: value for key, value in entry.items()
            if key in {"id", "etag", "summary", "summaryOverride", "timeZone", "accessRole", "primary", "hidden", "selected"}
            and isinstance(value, (str, bool))
        } for entry in listing["items"]
    }
    if on_calendars is not None:
        # Register before reading events so subsequent change hints can be
        # reconciled against the same ordinary provider reads. This callback
        # receives metadata, not sync tokens, and cannot advance the checkpoint.
        await on_calendars(selected)
    previous = old.checkpoint if old is not None and reusable else None
    same_scope = previous is not None and selected == previous.calendars
    equal = complete and same_scope
    cursors: dict[str, sync.CalendarSyncState] = {}
    for calendar_id, metadata in selected.items():
        # A read-only/free-busy calendar cannot prove a complete event scan.
        if metadata.get("accessRole") not in {"owner", "writer", "reader"}:
            complete = equal = False
            continue
        prior = previous.cursors.get(calendar_id) if previous is not None and same_scope else None
        change = await sync.read_calendar_changes(
            token, prior or sync.CalendarSyncState(calendar_id=calendar_id),
            initial_time_min=(start - timedelta(days=1)).isoformat(),
        )
        await authorize()
        complete &= change.coverage.complete
        equal &= change.outcome == "unchanged" and change.coverage.complete
        if change.coverage.complete:
            cursors[calendar_id] = change.state
    if equal and old is not None and before_deadline(old, captured):
        # Rolling the provider token is safe only if this immutable occurrence
        # is subsequently accepted. Keep the original research age/deadline.
        return old.model_copy(update={
            "state": "unchanged", "reason": "unchanged", "records": [],
            "checkpoint": CalendarCheckpoint(calendars=selected, cursors=cursors),
        })

    account.reason = "time_due" if equal else "changed" if old is not None else "initial"
    account.state = "read"
    deadline = captured + RECHECK_AFTER
    size = 0
    for calendar_id, metadata in selected.items():
        if metadata.get("accessRole") not in {"owner", "writer", "reader"}:
            continue
        # A changed recurrence master is not an upcoming instance. Ask Google
        # to expand the fixed window; never implement a recurrence engine here.
        page = cast(calendar.PageResult, await calendar.call("google_calendar_events", {
            "calendar_id": calendar_id, "time_min": account.time_min, "time_max": account.time_max,
            "page_size": MAX_EVENTS, "include_cancelled": True,
        }, token))
        await authorize()
        complete &= page["coverage"].get("complete") is True
        records, bounded = bounded_records(page["items"], calendar_id)
        complete &= bounded
        for record in records:
            length = len(json.dumps(record, ensure_ascii=False))
            if len(account.records) >= MAX_EVENTS or size + length > 16000:
                complete = False
                break
            account.records.append(record)
            size += length
        try:
            zone = page.get("timeZone") or metadata.get("timeZone")
            if not isinstance(zone, str):
                raise TypeError("Calendar timezone is required.")
            deadline = min(deadline, reconsider_at(page["items"], zone, captured))
        except (KeyError, TypeError, ValueError, ZoneInfoNotFoundError):
            complete = False
    account.complete = complete
    account.next_check_at = deadline.isoformat() if complete else None
    account.checkpoint = CalendarCheckpoint(calendars=selected, cursors=cursors) if complete else None
    if not complete:
        account.reason = "incomplete"
    return account

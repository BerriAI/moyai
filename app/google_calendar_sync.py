"""Host-only, bounded Calendar synchronization; persistence belongs to the caller."""
from __future__ import annotations

import asyncio
import re
from collections.abc import Callable, Mapping
from datetime import UTC, datetime
from http.client import HTTPException
from typing import Annotated, Literal, Protocol, cast

import httplib2
from google.auth.exceptions import GoogleAuthError
from googleapiclient.errors import Error as GoogleAPIError
from googleapiclient.errors import HttpError
from pydantic import (
    AwareDatetime,
    BaseModel,
    ConfigDict,
    Field,
    TypeAdapter,
    ValidationError,
    field_validator,
    model_validator,
)

from . import google_calendar_tools as calendar
from .connector_errors import ConnectorError

MAX_PAGES = 5
MAX_PAGE_SIZE = 100
Cursor = Annotated[str, Field(min_length=1, max_length=8192, strict=True)]
Reconciliation = Literal["initial", "cursor_expired"]
Outcome = Literal["partial", "changed", "unchanged", "reconciled"]
_PAGE_BUDGET = TypeAdapter(Annotated[int, Field(ge=1, le=MAX_PAGES, strict=True)])
_TIMESTAMP = TypeAdapter(Annotated[AwareDatetime, Field(strict=True)])
_CURSOR = TypeAdapter(Cursor)
_FIELDS = f"kind,nextPageToken,nextSyncToken,items({calendar._EVENT_FIELDS})"


class SyncModel(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True, revalidate_instances="always")


class CalendarSyncState(SyncModel):
    """Stage with this batch's records, under the host's authorized account.

    Version 2 fixes the full query's caller-supplied lower bound, with
    unexpanded events, cancellations and hidden invitations. The lower
    bound survives full pagination and is omitted on incremental requests.
    Never change calendar_id, page_size or initial_time_min on an existing cursor.
    Tokens are opaque private state, excluded from repr but included in JSON.
    A completed cursor is a candidate until the host accepts all processing.
    """

    version: Literal[2] = 2
    calendar_id: calendar.OpaqueID = "primary"
    page_size: int = Field(default=100, ge=1, le=MAX_PAGE_SIZE)
    initial_time_min: str | None = Field(default=None, max_length=25)
    sync_token: Cursor | None = Field(default=None, repr=False)
    page_token: Cursor | None = Field(default=None, repr=False)
    reconciliation: Reconciliation | None = "initial"
    changes_seen: bool = False
    records_truncated: bool = False

    @field_validator("initial_time_min")
    @classmethod
    def explicit_lower_bound(cls, value: str | None) -> str | None:
        if value is not None:
            if not re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})", value):
                raise ValueError("Use whole-second RFC3339 with an explicit timezone offset.")
            _TIMESTAMP.validate_python(datetime.fromisoformat(value))
        return value

    @model_validator(mode="after")
    def consistent_progress(self) -> CalendarSyncState:
        if (self.sync_token is None) != (self.reconciliation is not None):
            raise ValueError("Full reconciliation has no sync token; incremental reads require one.")
        if self.page_token is None and (self.changes_seen or self.records_truncated):
            raise ValueError("Only a pending page may carry accumulated progress.")
        if self.records_truncated and not self.changes_seen:
            raise ValueError("Truncated records imply observed changes.")
        if self.initial_time_min is None and (
            self.sync_token is not None or self.page_token is not None or self.reconciliation == "cursor_expired"
        ):
            raise ValueError("Existing cursors and reconciliation progress require their full-query lower bound.")
        return self


class CalendarSyncCoverage(SyncModel):
    scope: Literal["single_calendar"] = "single_calendar"
    calendar_id: calendar.OpaqueID
    # Scope of the original full query, not a rolling window or a delta filter.
    initial_time_min: str
    account_complete: Literal[False] = False
    enumeration_complete: bool
    records_truncated: bool
    # Completeness applies only to the chosen calendar and selected record fields.
    complete: bool
    single_events: Literal[False] = False
    include_cancelled: Literal[True] = True
    include_hidden_invitations: Literal[True] = True


class CalendarSyncResult(SyncModel):
    records: list[calendar.CalendarRecord]
    state: CalendarSyncState
    outcome: Outcome
    mode: Literal["full", "incremental"]
    reconciliation: Reconciliation | None
    # Clear this calendar's staging snapshot before applying these records.
    # A full scan is publishable only after outcome="reconciled".
    reset_required: bool
    pages_requested: int
    coverage: CalendarSyncCoverage


class Events(Protocol):
    def list(
        self, *, calendarId: str, maxResults: int, maxAttendees: int,
        singleEvents: bool, showDeleted: bool, showHiddenInvitations: bool,
        pageToken: str | None, syncToken: str | None, timeMin: str | None, fields: str,
    ) -> calendar.Request: ...


class Service(Protocol):
    def events(self) -> Events: ...
    def close(self) -> None: ...


ServiceFactory = Callable[[str], Service]


def _service(access_token: str) -> Service:
    # Same official SDK, token-only authorization and per-call transport as tools.
    # Only the local protocol changes: syncToken or an initial lower bound.
    return cast(Service, calendar._service(access_token))


def _cursor(data: dict[str, object], key: str) -> str | None:
    if key not in data:
        return None
    try:
        value = _CURSOR.validate_python(data[key])
    except ValidationError:
        raise calendar._invalid_response() from None
    if not value.strip():
        raise calendar._invalid_response()
    return value


def _page(value: object, page_size: int) -> tuple[list[calendar.CalendarRecord], str | None, str | None]:
    data = calendar._object(value)
    if data.get("kind") != "calendar#events":
        raise calendar._invalid_response()
    items = data.get("items", [])
    # Never truncate a page and then advance its cursor past unread records.
    if not calendar._is_list(items) or len(items) > page_size:
        raise calendar._invalid_response()
    page_token = _cursor(data, "nextPageToken")
    sync_token = _cursor(data, "nextSyncToken")
    if (page_token is None) == (sync_token is None):
        raise calendar._invalid_response()
    return [calendar._record(item, kind="calendar#event") for item in items], page_token, sync_token


def _read(
    service: Service, state: CalendarSyncState, max_pages: int, fresh_time_min: str,
) -> CalendarSyncResult:
    records: list[calendar.CalendarRecord] = []
    reconciliation = state.reconciliation
    reset_required = reconciliation is not None and state.page_token is None
    seen = {state.page_token} if state.page_token is not None else set[str]()
    changed, truncated = state.changes_seen, state.records_truncated
    outcome: Outcome = "partial"
    pages_requested = 0
    for pages_requested in range(1, max_pages + 1):
        try:
            data = service.events().list(
                calendarId=state.calendar_id, maxResults=state.page_size,
                maxAttendees=calendar.MAX_ATTENDEES, singleEvents=False,
                showDeleted=True, showHiddenInvitations=True,
                # The SDK omits None. timeMin is legal only without syncToken.
                timeMin=state.initial_time_min if state.sync_token is None else None,
                pageToken=state.page_token, syncToken=state.sync_token, fields=_FIELDS,
            ).execute(num_retries=calendar.READ_RETRIES)
        except HttpError as exc:
            # Only an incremental 410 is an expired sync cursor. A 410 during a
            # full scan is surfaced normally; do not create another retry loop.
            if cast(calendar.ErrorResponse, exc.resp).status != 410 or state.sync_token is None:
                raise
            state = CalendarSyncState(
                calendar_id=state.calendar_id, page_size=state.page_size, reconciliation="cursor_expired",
                initial_time_min=fresh_time_min,
            )
            reconciliation = "cursor_expired"
            reset_required = True
            records.clear()  # Earlier incremental pages cannot seed the new snapshot.
            seen.clear()
            changed = truncated = False
            continue  # Recovery consumes the same finite page budget.

        items, page_token, sync_token = _page(data, state.page_size)
        if page_token is not None and page_token in seen:
            raise calendar._invalid_response()
        records.extend(items)
        changed = changed or bool(items)
        truncated = truncated or any(record["truncated_fields"] for record in items)
        if page_token is not None:
            seen.add(page_token)
            state = CalendarSyncState(
                calendar_id=state.calendar_id, page_size=state.page_size,
                initial_time_min=state.initial_time_min,
                sync_token=state.sync_token, page_token=page_token, reconciliation=reconciliation,
                changes_seen=changed, records_truncated=truncated,
            )
        else:
            outcome = "reconciled" if reconciliation is not None else "changed" if changed else "unchanged"
            state = CalendarSyncState(
                calendar_id=state.calendar_id, page_size=state.page_size,
                initial_time_min=state.initial_time_min,
                sync_token=sync_token, reconciliation=None,
            )
            break

    return CalendarSyncResult(
        records=records, state=state, outcome=outcome,
        mode="full" if reconciliation is not None else "incremental",
        reconciliation=reconciliation, reset_required=reset_required, pages_requested=pages_requested,
        coverage=CalendarSyncCoverage(
            calendar_id=state.calendar_id, enumeration_complete=outcome != "partial",
            initial_time_min=state.initial_time_min or fresh_time_min,
            records_truncated=truncated, complete=outcome != "partial" and not truncated,
        ),
    )


def _read_sync(
    access_token: str, state: CalendarSyncState, max_pages: int, fresh_time_min: str,
    service_factory: ServiceFactory,
) -> CalendarSyncResult:
    try:
        service = service_factory(access_token)
        try:
            return _read(service, state, max_pages, fresh_time_min)
        finally:
            service.close()
    except ConnectorError:
        raise
    except HttpError as exc:
        raise calendar._http_error(exc) from None
    except GoogleAuthError:
        raise ConnectorError(
            "Google Calendar authorization failed; reconnect the account.", code="unauthorized", dispatched=False,
        ) from None
    except (OSError, httplib2.HttpLib2Error):
        raise ConnectorError(
            "Google Calendar could not be reached.", code="transport_error", dispatched=True, retryable=True,
        ) from None
    except (GoogleAPIError, ValueError, TypeError, KeyError, HTTPException):
        raise ConnectorError("Google Calendar read failed.", code="provider_error", dispatched=True) from None


async def read_calendar_changes(
    access_token: str, state: CalendarSyncState | Mapping[str, object] | None = None, *,
    initial_time_min: str | None = None, max_pages: int = 3, service_factory: ServiceFactory = _service,
) -> CalendarSyncResult:
    """Read at most max_pages pages for one calendar; never persist or schedule.

    Supply initial_time_min as RFC3339 with a timezone, normally the host's
    captured instant minus one day. It is rounded down to a whole UTC second
    and is an exclusive event-END lower bound, with no upper bound or recurrence
    expansion. Full continuations preserve the stored bound across calls.
    A 410 starts a new full scan using this call's bound and the same remaining
    page budget. Omitting the argument reuses an existing state's bound; a new
    state without a bound is invalid. This helper never reads the clock.

    Stage returned records and state atomically, fenced to the same authorized
    account. Full reads replace a staging snapshot; incremental reads apply
    changes/tombstones. Partial reads never advance sync_token. A final token is
    only a candidate: promote it after accepting complete coverage and successful
    host/model processing. An exception returns no candidate. "unchanged"
    describes event mutations only: the host must evaluate account coverage,
    expanded upcoming events and time-based followups separately.

    Google's sync guide uses an initial-only timeMin:
    https://developers.google.com/workspace/calendar/api/guides/sync
    https://developers.google.com/workspace/calendar/api/v3/reference/events/list
    """
    try:
        validated = CalendarSyncState.model_validate(state if state is not None else {})
        budget = _PAGE_BUDGET.validate_python(max_pages)
        fresh_time_min = validated.initial_time_min
        if initial_time_min is not None:
            if not isinstance(initial_time_min, str) or len(initial_time_min) > 40 or not re.fullmatch(
                r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})", initial_time_min,
            ):
                raise ValueError("Use RFC3339 with an explicit timezone offset.")
            instant = _TIMESTAMP.validate_python(datetime.fromisoformat(initial_time_min))
            fresh_time_min = instant.astimezone(UTC).replace(microsecond=0).isoformat()
        if fresh_time_min is None:
            raise ValueError("A new full scan requires an explicit lower bound.")
        if validated.initial_time_min is None:
            validated = validated.model_copy(update={"initial_time_min": fresh_time_min})
    except (ValueError, OverflowError):
        raise ConnectorError("Invalid Google Calendar sync state or bounds.", code="invalid_arguments",
                             dispatched=False) from None
    if not isinstance(access_token, str) or not access_token.strip():
        raise ConnectorError("Connect Google Calendar before reading it.", code="unauthorized", dispatched=False)
    return await asyncio.to_thread(_read_sync, access_token, validated, budget, fresh_time_min, service_factory)

"""Reviewed Calendar changes through the official SDK, scoped to one event."""
from __future__ import annotations

import asyncio
import re
from collections.abc import Awaitable, Callable
from datetime import date, datetime
from http.client import HTTPException
from typing import Annotated, Any, Literal, Protocol, cast
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import httplib2
from google.auth.exceptions import GoogleAuthError
from googleapiclient.errors import Error as GoogleAPIError
from googleapiclient.errors import HttpError
from pydantic import Field, ValidationError, field_validator, model_validator

from . import google_calendar_tools as calendar
from .connector_errors import ConnectorError
from .connector_schemas import Args

Address = Annotated[str, Field(min_length=3, max_length=254, pattern=r"^[^\s@<>]+@[^\s@<>]+$")]
Audience = Annotated[list[Address], Field(max_length=calendar.MAX_ATTENDEES)]
Summary = Annotated[str, Field(min_length=1, max_length=1000)]
Rule = Annotated[str, Field(max_length=1024, pattern=r"^(RRULE|RDATE|EXDATE|EXRULE)[:;][^\r\n]+$")]
Notification = Literal["all", "externalOnly", "none"]
REVISION = re.compile(r'"[\x21\x23-\x7e\x80-\xff]+"')


class MeetingPeriod(Args):
    """Exclusive end. Use two YYYY-MM-DD dates or two RFC3339 timestamps with offsets."""

    start: str = Field(max_length=40)
    end: str = Field(max_length=40)
    time_zone: str | None = Field(default=None, max_length=128)

    @model_validator(mode="after")
    def validate_period(self) -> MeetingPeriod:
        if self.time_zone:
            try:
                ZoneInfo(self.time_zone)
            except (ValueError, ZoneInfoNotFoundError) as error:
                raise ValueError("Use an IANA time zone.") from error
        if re.fullmatch(r"\d{4}-\d{2}-\d{2}", self.start):
            if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", self.end) or date.fromisoformat(self.end) <= date.fromisoformat(self.start):
                raise ValueError("Use two dates with an exclusive end after the start.")
        else:
            for value in (self.start, self.end):
                if not re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})", value):
                    raise ValueError("Use RFC3339 timestamps with explicit offsets.")
            if datetime.fromisoformat(self.end) <= datetime.fromisoformat(self.start):
                raise ValueError("End must be after start.")
        return self

    def provider_fields(self) -> dict[str, dict[str, str]]:
        key = "dateTime" if "T" in self.start else "date"
        return {name: {key: value, **({"timeZone": self.time_zone} if self.time_zone else {})}
                for name, value in (("start", self.start), ("end", self.end))}


class NewCalendarMeeting(Args):
    summary: Summary
    period: MeetingPeriod
    recurrence: list[Rule] = Field(default_factory=list, max_length=20)
    description: str | None = Field(default=None, max_length=4000)
    location: str | None = Field(default=None, max_length=1000)
    attendees: Audience | None = None

    @field_validator("attendees")
    @classmethod
    def unique_attendees(cls, values: list[str] | None) -> list[str] | None:
        if values and len({v.casefold() for v in values}) != len(values):
            raise ValueError("Each attendee must appear once.")
        return values

    @model_validator(mode="after")
    def recurring_zone(self) -> NewCalendarMeeting:
        if self.recurrence and "T" in self.period.start and not self.period.time_zone:
            raise ValueError("A timed recurring meeting requires its IANA time zone.")
        return self


class CalendarEventCreate(Args):
    calendar_id: calendar.OpaqueID
    send_updates: Notification = Field(description="Google notification recipients: all attendees, external calendar guests only, or none.")

    event_id: str = Field(pattern=r"^[a-f0-9]{32}$", description="Choose a new UUID without hyphens. Keep this ID for verification and retries.")
    meeting: NewCalendarMeeting


TOOLS: dict[str, tuple[str, bool, type[CalendarEventCreate], str]] = {
    "google_calendar_create_event": ("google_calendar", True, CalendarEventCreate, "Propose creating this meeting, with the listed participants and notification policy. The user must approve before dispatch."),
}


class WriteEvents(Protocol):
    def insert(self, **kwargs: Any) -> calendar.Request: ...


def dispatch(change: CalendarEventCreate, token: str, factory: calendar.ServiceFactory) -> dict[str, str]:
    service = factory(token)
    try:
        events = cast(WriteEvents, service.events())
        meeting = change.meeting
        fields = meeting.model_dump(exclude={"period", "attendees", "recurrence"}, exclude_none=True)
        fields.update(meeting.period.provider_fields())
        if meeting.attendees is not None:
            fields["attendees"] = [{"email": email} for email in meeting.attendees]
        if meeting.recurrence:
            fields["recurrence"] = meeting.recurrence
        request = events.insert(calendarId=change.calendar_id, sendUpdates=change.send_updates,
                                body={"id": change.event_id, **fields}, fields="id,etag,status")
        result = request.execute(num_retries=0)
        receipt = {"calendar_id": change.calendar_id, "event_id": change.event_id}
        if (isinstance(result, dict) and result.get("id") == change.event_id and isinstance(result.get("etag"), str)
              and REVISION.fullmatch(result["etag"]) and result.get("status") in {"confirmed", "tentative"}):
            return {**receipt, "etag": result["etag"], "status": result["status"]}
        raise ConnectorError("Google returned an unverified Calendar receipt. Inspect the exact event before retrying.", dispatched=True)
    finally:
        service.close()


async def call(name: str, arguments: dict[str, Any], token: str, *, authorize_dispatch: Callable[[], Awaitable[None]],
               service_factory: calendar.ServiceFactory = calendar._service) -> dict[str, str]:
    try:
        change = TOOLS[name][2].model_validate(arguments)
    except (ValidationError, KeyError):
        raise ConnectorError("Invalid Calendar mutation.", code="invalid_arguments", dispatched=False) from None
    dispatched = False
    try:
        await authorize_dispatch()
        dispatched = True
        return await asyncio.to_thread(dispatch, change, token, service_factory)
    except PermissionError:
        raise
    except HttpError as error:
        status = error.resp.status
        rejected = status in {400, 401, 403, 404, 409, 410, 412, 422, 429}
        message = "The event changed. Read it and obtain a new approval." if status == 412 else "Google Calendar declined the requested operation."
        if dispatched and not rejected:
            message = "Google did not confirm this change. Inspect the exact event before retrying."
        raise ConnectorError(message, code="revision_conflict" if status == 412 else "provider_error",
                             status_code=status, dispatched=dispatched, rejected=rejected) from None
    except (GoogleAuthError, OSError, httplib2.HttpLib2Error, GoogleAPIError, ValueError, TypeError, KeyError, HTTPException):
        raise ConnectorError("Google Calendar could not confirm the operation.", code="transport_error", dispatched=dispatched) from None

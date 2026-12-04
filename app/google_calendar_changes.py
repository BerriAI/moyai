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


class MeetingFields(Args):
    description: str | None = Field(default=None, max_length=4000)
    location: str | None = Field(default=None, max_length=1000)
    attendees: Audience | None = None

    @field_validator("attendees")
    @classmethod
    def unique_attendees(cls, values: list[str] | None) -> list[str] | None:
        if values and len({v.casefold() for v in values}) != len(values):
            raise ValueError("Each attendee must appear once.")
        return values


class CalendarMeetingEdits(MeetingFields):
    summary: Summary | None = None
    period: MeetingPeriod | None = None


class NewCalendarMeeting(MeetingFields):
    summary: Summary
    period: MeetingPeriod
    recurrence: list[Rule] = Field(default_factory=list, max_length=20)

    @model_validator(mode="after")
    def recurring_zone(self) -> NewCalendarMeeting:
        if self.recurrence and "T" in self.period.start and not self.period.time_zone:
            raise ValueError("A timed recurring meeting requires its IANA time zone.")
        return self


def provider_fields(details: NewCalendarMeeting | CalendarMeetingEdits, existing: dict[str, dict[str, Any]]) -> dict[str, Any]:
    fields = details.model_dump(exclude={"period", "attendees"}, exclude_none=True)
    if details.period:
        fields.update(details.period.provider_fields())
    if details.attendees is not None:
        fields["attendees"] = [existing.get(email.casefold(), {"email": email}) for email in details.attendees]
    return fields


class CalendarMutation(Args):
    calendar_id: calendar.OpaqueID
    send_updates: Notification = Field(description="Google notification recipients: all attendees, external calendar guests only, or none.")


class CalendarEventCreate(CalendarMutation):
    event_id: str = Field(pattern=r"^[a-f0-9]{32}$", description="Choose a new UUID without hyphens. Keep this ID for verification and retries.")
    meeting: NewCalendarMeeting


class ReviewedCalendarEvent(CalendarMutation):
    event_id: calendar.OpaqueID
    etag: str = Field(max_length=1024, description="Exact quoted etag from a fresh event read.")
    target: Literal["event", "instance", "series"]
    current_title: str = Field(max_length=1000, description="Current event summary exactly as read. Use an empty string for an untitled event.")
    current_start: str = Field(min_length=1, max_length=40, description="Current start.date or start.dateTime from the exact event.")
    current_attendees: Audience = Field(description="All email addresses on the current meeting, including its organizer if listed as an attendee.")

    @field_validator("etag")
    @classmethod
    def strong_revision(cls, value: str) -> str:
        if not REVISION.fullmatch(value):
            raise ValueError("Use one exact, quoted event revision.")
        return value


class CalendarEventEdit(ReviewedCalendarEvent):
    changes: CalendarMeetingEdits

    @model_validator(mode="after")
    def has_changes(self) -> CalendarEventEdit:
        if not self.changes.model_dump(exclude_none=True):
            raise ValueError("Choose at least one event field to edit.")
        if self.target == "series" and self.changes.period and "T" in self.changes.period.start and not self.changes.period.time_zone:
            raise ValueError("Choose the time zone for the entire series.")
        return self


TOOLS: dict[str, tuple[str, bool, type[CalendarMutation], str]] = {
    "google_calendar_create_event": ("google_calendar", True, CalendarEventCreate, "Propose creating this meeting, with the listed participants and notification policy. The user must approve before dispatch."),
    "google_calendar_edit_event": ("google_calendar", True, CalendarEventEdit, "Propose changing only the specified meeting fields. Read the exact event first. An instance changes only that occurrence; a series changes the recurring master."),
    "google_calendar_cancel_event": ("google_calendar", True, ReviewedCalendarEvent, "Propose cancelling this exact meeting, occurrence, or entire series with the listed recipients. Read its current revision and attendees before requesting approval."),
}


class WriteRequest(calendar.Request, Protocol):
    headers: dict[str, str]


class WriteEvents(Protocol):
    def insert(self, **kwargs: Any) -> WriteRequest: ...
    def patch(self, **kwargs: Any) -> WriteRequest: ...
    def delete(self, **kwargs: Any) -> WriteRequest: ...


def refused(message: str) -> ConnectorError:
    return ConnectorError(message, code="stale_event", dispatched=False)


def preflight(change: ReviewedCalendarEvent, token: str, factory: calendar.ServiceFactory) -> dict[str, dict[str, Any]]:
    service = factory(token)
    try:
        event = service.events().get(calendarId=change.calendar_id, eventId=change.event_id, timeZone=None,
            maxAttendees=calendar.MAX_ATTENDEES + 1,
            fields="id,etag,status,eventType,summary,start(date,dateTime),recurrence,recurringEventId,attendeesOmitted,attendees(email,displayName,optional,resource,responseStatus,comment,additionalGuests)").execute(num_retries=calendar.READ_RETRIES)
        if not isinstance(event, dict) or event.get("id") != change.event_id or event.get("etag") != change.etag:
            raise refused("The event changed. Read it again and review a new proposal.")
        target = "instance" if event.get("recurringEventId") else "series" if event.get("recurrence") else "event"
        if event.get("status") == "cancelled" or event.get("eventType", "default") != "default" or target != change.target:
            raise refused("The selected event does not match the approved meeting or recurrence target.")
        start = event.get("start")
        if (not isinstance(start, dict) or change.current_start != (start.get("dateTime") or start.get("date"))
            or change.current_title != event.get("summary", "")):
            raise refused("The meeting title or start time does not match the review.")
        attendees = event.get("attendees", [])
        if event.get("attendeesOmitted") or not isinstance(attendees, list) or any(
            not isinstance(entry, dict) or not isinstance(entry.get("email"), str) for entry in attendees
        ):
            raise refused("The complete meeting audience could not be verified.")
        recipients = {entry["email"].casefold(): entry for entry in attendees}
        if (len(recipients) != len(attendees) or len(recipients) != len(change.current_attendees)
            or set(recipients) != {email.casefold() for email in change.current_attendees}):
            raise refused("The reviewed attendees do not match the current event.")
        return recipients
    finally:
        service.close()


def dispatch(change: CalendarMutation, token: str, factory: calendar.ServiceFactory, attendees: dict[str, dict[str, Any]]) -> dict[str, str]:
    service = factory(token)
    try:
        events = cast(WriteEvents, service.events())
        params = {"calendarId": change.calendar_id, "sendUpdates": change.send_updates}
        if isinstance(change, CalendarEventCreate):
            body = provider_fields(change.meeting, {})
            if not change.meeting.recurrence:
                body.pop("recurrence", None)
            request = events.insert(**params, body={"id": change.event_id, **body}, fields="id,etag,status")
        elif isinstance(change, CalendarEventEdit):
            request = events.patch(**params, eventId=change.event_id, body=provider_fields(change.changes, attendees), fields="id,etag,status")
        elif isinstance(change, ReviewedCalendarEvent):
            request = events.delete(**params, eventId=change.event_id)
        else:
            raise TypeError("Unknown Calendar mutation.")
        if isinstance(change, ReviewedCalendarEvent):
            request.headers["If-Match"] = change.etag
        result = request.execute(num_retries=0)
        receipt = {"calendar_id": change.calendar_id, "event_id": change.event_id}
        if isinstance(change, ReviewedCalendarEvent) and not isinstance(change, CalendarEventEdit):
            if result in (None, "", b"", {}):
                return {**receipt, "status": "cancelled"}
        elif (isinstance(result, dict) and result.get("id") == change.event_id and isinstance(result.get("etag"), str)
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
        existing = await asyncio.to_thread(preflight, change, token, service_factory) if isinstance(change, ReviewedCalendarEvent) else {}
        await authorize_dispatch()
        dispatched = True
        return await asyncio.to_thread(dispatch, change, token, service_factory, existing)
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

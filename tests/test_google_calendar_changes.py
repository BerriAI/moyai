"""Supplementary Calendar adapter checks over the official SDK and isolated HTTP transport."""
import json
from urllib.parse import parse_qs, unquote, urlsplit

import pytest
import test_google_calendar_tools as calendar_fixtures
from pydantic import ValidationError

from app import google_calendar_changes as changes
from app.connector_errors import ConnectorError

provider = calendar_fixtures.provider
TOKEN = calendar_fixtures.TOKEN

EVENT = "7fabd4aea8e445a49194ecac9a3ec74e"
CAL = "group/calendar@example.test"
ETAG = '"rev-1"'
PERIOD = {"start": "2026-12-15T14:00:00-08:00", "end": "2026-12-15T15:00:00-08:00", "time_zone": "America/Los_Angeles"}
CREATE = {"calendar_id": CAL, "event_id": EVENT, "send_updates": "all", "meeting": {"summary": "Planning", "period": PERIOD, "attendees": ["guest@example.test"]}}
EXISTING = {"calendar_id": CAL, "event_id": "master_20261215", "etag": ETAG, "target": "instance", "send_updates": "externalOnly", "current_attendees": ["guest@example.test"], "current_title": "Planning", "current_start": PERIOD["start"]}
REMOTE = {"id": EXISTING["event_id"], "etag": ETAG, "status": "confirmed", "summary": "Planning", "start": {"dateTime": PERIOD["start"]}, "recurringEventId": "master", "attendees": [{"email": "guest@example.test", "responseStatus": "accepted"}]}


async def authorized():
    pass


async def test_create_confirms_exact_event_and_recipients(provider):
    provider.add({"id": EVENT, "etag": '"created"', "status": "confirmed"})
    receipt = await changes.call("google_calendar_create_event", CREATE, TOKEN, authorize_dispatch=authorized, service_factory=provider.service)
    call, = provider.calls
    assert call["method"] == "POST" and parse_qs(urlsplit(call["uri"]).query)["sendUpdates"] == ["all"]
    assert unquote(urlsplit(call["uri"]).path).endswith(f"/calendars/{CAL}/events")
    body = json.loads(call["body"])
    assert body["id"] == EVENT and body["attendees"] == [{"email": "guest@example.test"}]
    assert body["start"] == {"dateTime": PERIOD["start"], "timeZone": PERIOD["time_zone"]}
    assert receipt == {"calendar_id": CAL, "event_id": EVENT, "etag": '"created"', "status": "confirmed"}


@pytest.mark.parametrize("operation", ["edit", "cancel"])
async def test_conditionally_change_exact_instance(provider, operation):
    provider.add(REMOTE)
    arguments = dict(EXISTING)
    if operation == "edit":
        arguments["changes"] = {"attendees": ["guest@example.test", "new@example.test"], "location": "Room 1"}
        provider.add({**REMOTE, "etag": '"rev-2"'})
    else:
        provider.add(None, status=204)
    await changes.call(f"google_calendar_{operation}_event", arguments, TOKEN, authorize_dispatch=authorized, service_factory=provider.service)
    get, write = provider.calls
    assert get["method"] == "GET" and write["method"] == ("PATCH" if operation == "edit" else "DELETE")
    assert urlsplit(get["uri"]).path == urlsplit(write["uri"]).path and urlsplit(write["uri"]).path.endswith("/master_20261215")
    assert write["headers"]["If-Match"] == ETAG and parse_qs(urlsplit(write["uri"]).query)["sendUpdates"] == ["externalOnly"]
    if operation == "edit":
        assert json.loads(write["body"]) == {"location": "Room 1", "attendees": [*REMOTE["attendees"], {"email": "new@example.test"}]}


@pytest.mark.parametrize("changed", [{"etag": '"new"'}, {"attendeesOmitted": True}, {"recurringEventId": None, "recurrence": ["RRULE:FREQ=WEEKLY"]},
                                     {"attendees": []}, {"summary": "Different meeting"}, {"start": {"date": "2026-12-16"}}])
async def test_stale_or_mismatched_review_performs_only_a_get(provider, changed):
    provider.add({**REMOTE, **changed})
    with pytest.raises(ConnectorError) as error:
        await changes.call("google_calendar_cancel_event", EXISTING, TOKEN, authorize_dispatch=authorized, service_factory=provider.service)
    assert error.value.dispatched is False and [call["method"] for call in provider.calls] == ["GET"]


async def test_revocation_after_preflight_prevents_the_write(provider):
    provider.add(REMOTE)
    async def revoked():
        raise PermissionError("grant withdrawn")
    with pytest.raises(PermissionError):
        await changes.call("google_calendar_cancel_event", EXISTING, TOKEN, authorize_dispatch=revoked, service_factory=provider.service)
    assert [call["method"] for call in provider.calls] == ["GET"]


async def test_provider_revision_race_requires_fresh_review(provider):
    provider.add(REMOTE)
    provider.add({}, status=412)
    with pytest.raises(ConnectorError) as error:
        await changes.call("google_calendar_edit_event", {**EXISTING, "changes": {"location": "Room 2"}},
                           TOKEN, authorize_dispatch=authorized, service_factory=provider.service)
    assert error.value.code == "revision_conflict" and error.value.rejected
    assert [call["method"] for call in provider.calls] == ["GET", "PATCH"] and not provider.sleeps
    assert provider.calls[1]["headers"]["If-Match"] == ETAG


@pytest.mark.parametrize("response,status,uncertain", [({}, 503, True), ({"id": "another", "etag": ETAG, "status": "confirmed"}, 200, True), ({}, 412, False)])
async def test_no_sdk_retry_or_false_confirmation(provider, response, status, uncertain):
    provider.add(response, status=status)
    with pytest.raises(ConnectorError) as error:
        await changes.call("google_calendar_create_event", CREATE, TOKEN, authorize_dispatch=authorized, service_factory=provider.service)
    assert len(provider.calls) == 1 and not provider.sleeps
    assert error.value.receipt(write=True)["outcome_uncertain"] is uncertain


@pytest.mark.parametrize("etag", ["*", 'W/"other"', '"a"\r\nIf-Match:*', '"a", "b"'])
def test_reject_wildcard_or_multiple_revisions(etag):
    with pytest.raises(ValidationError):
        changes.ReviewedCalendarEvent.model_validate({**EXISTING, "etag": etag})

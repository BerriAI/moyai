"""Supplementary Calendar adapter checks over the official SDK and isolated HTTP transport."""
import json
from urllib.parse import parse_qs, unquote, urlsplit

import pytest
import test_google_calendar_tools as calendar_fixtures

from app import google_calendar_changes as changes
from app.connector_errors import ConnectorError

provider = calendar_fixtures.provider
TOKEN = calendar_fixtures.TOKEN

EVENT = "7fabd4aea8e445a49194ecac9a3ec74e"
CAL = "group/calendar@example.test"
ETAG = '"rev-1"'
PERIOD = {"start": "2026-12-15T14:00:00-08:00", "end": "2026-12-15T15:00:00-08:00", "time_zone": "America/Los_Angeles"}
CREATE = {"calendar_id": CAL, "event_id": EVENT, "send_updates": "all", "meeting": {"summary": "Planning", "period": PERIOD, "attendees": ["guest@example.test"]}}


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


@pytest.mark.parametrize("response,status,uncertain", [({}, 503, True), ({"id": "another", "etag": ETAG, "status": "confirmed"}, 200, True), ({}, 412, False)])
async def test_no_sdk_retry_or_false_confirmation(provider, response, status, uncertain):
    provider.add(response, status=status)
    with pytest.raises(ConnectorError) as error:
        await changes.call("google_calendar_create_event", CREATE, TOKEN, authorize_dispatch=authorized, service_factory=provider.service)
    assert len(provider.calls) == 1 and not provider.sleeps
    assert error.value.receipt(write=True)["outcome_uncertain"] is uncertain

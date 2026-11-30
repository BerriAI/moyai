"""Channel contracts through the real Google SDK with offline HTTP transport."""
from __future__ import annotations

import asyncio
import json
import threading
import traceback
from datetime import UTC, datetime, timedelta, timezone
from http.client import BadStatusLine
from typing import cast
from urllib.parse import parse_qs, unquote, urlsplit

import httplib2
import pytest
from app import google_calendar_tools as calendar
from app import google_calendar_watch as channels
from app.connector_errors import ConnectorError
from google.auth.exceptions import GoogleAuthError
from googleapiclient.http import HttpRequest
from pydantic import ValidationError

NOW = datetime(2026, 11, 30, 12, tzinfo=UTC)
EXPIRES = NOW + timedelta(days=1)
CHANNEL = "96ded1ca-bbf2-4aac-bfe1-ae1baa780c51"
RESOURCE = "synthetic-opaque-resource"
TOKEN = "synthetic-access-token"
VERIFIER = "synthetic-channel-verifier"
PRIVATE = "synthetic-private-provider-detail"
ADDRESS = "https://calendar-callback.example.test/push"


def millis(value):
    return int(value.timestamp() * 1000)


def result(**extra):
    return {
        "kind": "api#channel", "id": CHANNEL, "resourceId": RESOURCE,
        "expiration": str(millis(EXPIRES)), "token": VERIFIER,
        "resourceUri": f"https://www.googleapis.com/calendar/v3/calendars/{PRIVATE}/events",
        **extra,
    }


@pytest.fixture(autouse=True)
def clock(monkeypatch):
    monkeypatch.setattr(channels, "_now", lambda: NOW)


@pytest.fixture
def provider():
    class Provider:
        def __init__(self):
            self.responses = []
            self.calls = []
            self.transports = []
            self.sleeps = []
            self.retries = []
            self.on_request = None
            self.lock = threading.Lock()

        def add(self, data, *, status=200, headers=None):
            self.responses.append((
                httplib2.Response({"status": str(status), "content-type": "application/json", **(headers or {})}),
                b"" if data is None else json.dumps(data).encode(),
            ))

        def service(self, token):
            return cast(channels.Service, calendar._service(token, http_factory=Transport, request_builder=Request))

        async def watch(self, **overrides):
            args = {
                "access_token": TOKEN, "calendar_id": "primary", "channel_id": CHANNEL,
                "channel_token": VERIFIER, "address": ADDRESS, "expires_at": EXPIRES,
                "service_factory": self.service,
            }
            return await channels.watch(**(args | overrides))

        async def stop(self, **overrides):
            args = {"access_token": TOKEN, "channel_id": CHANNEL,
                    "resource_id": RESOURCE, "service_factory": self.service}
            return await channels.stop(**(args | overrides))

    backend = Provider()

    class Transport(httplib2.Http):
        def __init__(self):
            self.timeout = calendar.TIMEOUT_SECONDS
            self.closed = False
            self.follow_redirects = True
            backend.transports.append(self)

        def request(self, uri, method="GET", body=None, headers=None, **kwargs):
            with backend.lock:
                backend.calls.append({
                    "uri": uri, "method": method, "body": body, "headers": headers, "thread": threading.get_ident(),
                })
                if backend.on_request:
                    backend.on_request()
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

        def execute(self, http=None, num_retries=0):
            backend.retries.append(num_retries)
            return super().execute(http=http, num_retries=num_retries)

    return backend


async def test_watch_uses_official_sdk_private_token_only_transport_and_exact_body(provider, monkeypatch):
    builds = []
    original = calendar.build

    def build(*args, **kwargs):
        builds.append(kwargs)
        return original(*args, **kwargs)

    monkeypatch.setattr(calendar, "build", build)
    calendar_id = "calendar/a?x=1&y=%2F#fragment"
    provider.add(result())
    watched = await provider.watch(calendar_id=calendar_id)
    assert watched == channels.WatchResult(channel_id=CHANNEL, resource_id=RESOURCE, expires_at=EXPIRES)
    assert set(watched.model_dump()) == {"channel_id", "resource_id", "expires_at"}
    call, = provider.calls
    uri = urlsplit(call["uri"])
    assert uri.scheme == "https" and uri.hostname == "www.googleapis.com"
    parts = uri.path.split("/")
    assert len(parts) == 7 and parts[-2:] == ["events", "watch"]
    assert unquote(parts[-3]) == calendar_id
    assert parse_qs(uri.query) == {"alt": ["json"]}
    assert call["method"] == "POST"
    assert json.loads(call["body"]) == {
        "id": CHANNEL, "token": VERIFIER, "type": "web_hook",
        "address": ADDRESS, "expiration": str(millis(EXPIRES)),
    }
    assert call["headers"]["authorization"] == f"Bearer {TOKEN}"
    assert all(value not in call["uri"] for value in (TOKEN, VERIFIER))
    assert call["thread"] != threading.get_ident()
    assert provider.retries == [0] and not provider.sleeps
    transport, = provider.transports
    assert transport.closed and not transport.follow_redirects and transport.timeout == 20
    build_args, = builds
    assert build_args["static_discovery"] and not build_args["cache_discovery"] and build_args["num_retries"] == 0
    authorized = build_args["http"]
    assert authorized._max_refresh_attempts == 0 and authorized._refresh_status_codes == ()
    assert authorized.credentials.refresh_token is None and authorized.credentials.scopes is None
    assert authorized.credentials.token == TOKEN


async def test_watch_accepts_shorter_expiry_and_normalizes_request_to_utc_milliseconds(provider):
    requested = (EXPIRES + timedelta(microseconds=123456)).astimezone(timezone(timedelta(hours=-8)))
    actual = EXPIRES - timedelta(hours=1)
    provider.add(result(expiration=millis(actual)))
    watched = await provider.watch(expires_at=requested)
    assert watched.expires_at == actual and watched.expires_at.tzinfo == UTC
    assert json.loads(provider.calls[0]["body"])["expiration"] == str(millis(EXPIRES) + 123)


async def test_request_limits_are_inclusive_and_token_echo_optional(provider):
    data = result(expiration=str(millis(NOW + channels.MAX_LIFETIME)))
    del data["token"]
    provider.add(data)
    watched = await provider.watch(channel_token="v" * 256, expires_at=NOW + channels.MAX_LIFETIME)
    assert watched.expires_at == NOW + channels.MAX_LIFETIME
    assert len(json.loads(provider.calls[0]["body"])["token"]) == 256


@pytest.mark.parametrize("overrides", [
    {"channel_id": ""}, {"channel_id": "not-a-uuid"}, {"channel_id": "x" * 65},
    {"channel_id": CHANNEL.replace("-", "")}, {"channel_id": "{" + CHANNEL + "}"},
    {"channel_id": 1}, {"channel_id": CHANNEL + "\n"},
    {"channel_token": ""}, {"channel_token": "v" * 257}, {"channel_token": None},
    {"channel_token": " space"}, {"channel_token": "a\r\nb"}, {"channel_token": "é"},
    {"address": "http://example.test/push"}, {"address": "https:///push"},
    {"address": "//example.test/push"}, {"address": "https://user:password@example.test"},
    {"address": "https://example.test/push#fragment"}, {"address": "https://example.test:invalid/push"},
    {"address": "https://example.test:65536/push"}, {"address": "https://example.test:0/push"},
    {"address": "https://example.test\\@elsewhere.test/push"}, {"address": "https://example.test/\n"},
    {"address": "https://example.test/" + "x" * 2048}, {"address": None},
    {"calendar_id": ""}, {"calendar_id": "c" * 1025}, {"calendar_id": None},
    {"expires_at": NOW}, {"expires_at": NOW - timedelta(seconds=1)},
    {"expires_at": NOW + channels.MAX_LIFETIME + timedelta(milliseconds=1)},
    {"expires_at": EXPIRES.replace(tzinfo=None)}, {"expires_at": EXPIRES.isoformat()},
    {"expires_at": float("inf")}, {"expires_at": None},
])
async def test_invalid_watch_arguments_fail_safely_before_transport(provider, overrides):
    with pytest.raises(ConnectorError) as caught:
        await provider.watch(**overrides)
    assert caught.value.code == "invalid_arguments" and caught.value.dispatched is False
    assert not provider.calls and not provider.transports
    text = "".join(traceback.format_exception(caught.value))
    assert TOKEN not in text and VERIFIER not in text and ADDRESS not in text


@pytest.mark.parametrize("access_token", ["", "  ", None, 1])
@pytest.mark.parametrize("operation", ["watch", "stop"])
async def test_missing_oauth_token_fails_before_transport(provider, access_token, operation):
    with pytest.raises(ConnectorError) as caught:
        await getattr(provider, operation)(access_token=access_token)
    assert caught.value.code == "unauthorized" and caught.value.dispatched is False
    assert not provider.transports


@pytest.mark.parametrize("data", [
    [], None, {"kind": "api#channel"},
    result(kind="unexpected"), result(id="ba8fe29b-d9bb-43db-8572-07c5b201e7e3"),
    result(id=CHANNEL.upper()), result(token="wrong"), result(token=None),
    result(resourceId=None), result(resourceId=""), result(resourceId=" \n"),
    result(resourceId="a b"), result(resourceId="r" * 1025), result(resourceId=1),
    result(expiration=None), result(expiration=""), result(expiration=True),
    result(expiration=millis(EXPIRES) + 0.5), result(expiration=float("inf")),
    result(expiration="1" * 16), result(expiration="１２３"), result(expiration="-1"),
    result(expiration=str(millis(NOW))), result(expiration=str(millis(EXPIRES) + 1)),
    {key: value for key, value in result().items() if key != "expiration"},
])
async def test_invalid_watch_response_is_uncertain_creation_without_retry(provider, data):
    provider.add(data)
    with pytest.raises(ConnectorError) as caught:
        await provider.watch()
    error = caught.value
    assert error.code == "invalid_response" and error.dispatched
    assert error.receipt(write=True)["outcome_uncertain"] and not error.retryable
    assert len(provider.calls) == 1 and provider.retries == [0] and not provider.sleeps
    assert provider.transports[0].closed
    text = "".join(traceback.format_exception(error))
    assert all(value not in text for value in (TOKEN, VERIFIER, PRIVATE, RESOURCE))


async def test_response_expiry_is_checked_at_completion_not_only_before_dispatch(provider, monkeypatch):
    provider.on_request = lambda: monkeypatch.setattr(channels, "_now", lambda: EXPIRES)
    provider.add(result())
    with pytest.raises(ConnectorError) as caught:
        await provider.watch()
    assert caught.value.code == "invalid_response" and caught.value.receipt(write=True)["outcome_uncertain"]


async def test_result_is_frozen_roundtrips_and_omits_secrets_from_repr(provider):
    provider.add(result())
    watched = await provider.watch()
    assert channels.WatchResult.model_validate_json(watched.model_dump_json()) == watched
    assert all(value not in repr(watched) for value in (TOKEN, VERIFIER, PRIVATE, RESOURCE))
    assert all(value not in watched.model_dump_json() for value in (TOKEN, VERIFIER, PRIVATE))
    with pytest.raises(ValidationError):
        watched.resource_id = "replacement"


@pytest.mark.parametrize(("status", "reason", "code", "retryable", "rejected"), [
    (400, "badRequest", "invalid_request", False, True),
    (401, "authError", "unauthorized", False, True),
    (403, "forbidden", "forbidden", False, True),
    (404, "notFound", "not_found", False, True),
    (410, "gone", "not_found", False, True),
    (429, "rateLimitExceeded", "rate_limited", True, True),
    (403, "userRateLimitExceeded", "rate_limited", True, True),
    (408, "timeout", "provider_error", False, False),
    (503, "backendError", "provider_error", False, False),
])
async def test_watch_errors_never_retry_and_distinguish_rejection_from_uncertain_creation(
    provider, status, reason, code, retryable, rejected,
):
    provider.add({"error": {"message": f"{PRIVATE} {VERIFIER}", "errors": [{"reason": reason}]}},
                 status=status, headers={"retry-after": "17"})
    with pytest.raises(ConnectorError) as caught:
        await provider.watch()
    error = caught.value
    assert (error.code, error.retryable, error.rejected) == (code, retryable, rejected)
    assert error.dispatched and error.status_code == status and error.retry_after == 17
    assert error.receipt(write=True)["outcome_uncertain"] is (not rejected)
    assert len(provider.calls) == 1 and provider.retries == [0] and not provider.sleeps
    assert provider.transports[0].closed
    assert all(value not in repr(error.receipt(write=True)) for value in (PRIVATE, TOKEN, VERIFIER, RESOURCE))


@pytest.mark.parametrize(("failure", "code"), [
    (OSError(PRIVATE), "transport_error"),
    (TimeoutError(PRIVATE), "transport_error"),
    (httplib2.ServerNotFoundError(PRIVATE), "transport_error"),
    (GoogleAuthError(PRIVATE), "unauthorized"),
    (ValueError(PRIVATE), "provider_error"),
    (BadStatusLine(PRIVATE), "provider_error"),
])
async def test_transport_failure_retains_pending_creation_and_sanitizes_traceback(provider, failure, code):
    provider.responses.append(failure)
    with pytest.raises(ConnectorError) as caught:
        await provider.watch()
    error = caught.value
    assert error.code == code and error.dispatched and not error.retryable and not error.rejected
    assert error.receipt(write=True)["outcome_uncertain"]
    assert len(provider.calls) == 1 and not provider.sleeps and provider.transports[0].closed
    assert PRIVATE not in "".join(traceback.format_exception(error))


async def test_service_build_failure_is_not_dispatched_and_closes_transport(provider, monkeypatch):
    def fail(*args, **kwargs):
        raise OSError(PRIVATE)

    monkeypatch.setattr(calendar, "build", fail)
    with pytest.raises(ConnectorError) as caught:
        await provider.watch()
    assert caught.value.code == "transport_error" and caught.value.dispatched is False
    assert caught.value.retryable and not caught.value.receipt(write=True)["outcome_uncertain"]
    assert not provider.calls and provider.transports[0].closed


async def test_sdk_request_build_failure_closes_transport_without_dispatch(provider, monkeypatch):
    class Events:
        def watch(self, **kwargs):
            raise ValueError(PRIVATE)

    def service(token):
        sdk = provider.service(token)
        monkeypatch.setattr(sdk, "events", lambda: Events())
        return sdk

    with pytest.raises(ConnectorError) as caught:
        await provider.watch(service_factory=service)
    assert caught.value.code == "provider_error" and caught.value.dispatched is False
    assert not provider.calls and provider.transports[0].closed


@pytest.mark.parametrize("status", [200, 204, 404, 410])
async def test_stop_exact_channel_and_resource_is_idempotent(provider, status):
    provider.add(None if status < 300 else {"error": {"message": PRIVATE}}, status=status)
    assert await provider.stop() is None
    call, = provider.calls
    assert urlsplit(call["uri"]).path == "/calendar/v3/channels/stop"
    assert call["method"] == "POST"
    assert json.loads(call["body"]) == {"id": CHANNEL, "resourceId": RESOURCE}
    assert call["headers"]["authorization"] == f"Bearer {TOKEN}"
    assert all(value not in call["uri"] for value in (RESOURCE, TOKEN))
    assert provider.retries == [0] and not provider.sleeps and provider.transports[0].closed


@pytest.mark.parametrize(("status", "code", "retryable"), [
    (401, "unauthorized", False), (403, "forbidden", False),
    (429, "rate_limited", True), (503, "provider_error", True),
])
async def test_stop_does_not_swallow_auth_or_transient_failures(provider, status, code, retryable):
    provider.add({"error": {"message": PRIVATE}}, status=status)
    with pytest.raises(ConnectorError) as caught:
        await provider.stop()
    assert caught.value.code == code and caught.value.retryable is retryable
    assert caught.value.status_code == status and caught.value.dispatched
    assert PRIVATE not in str(caught.value)
    assert len(provider.calls) == 1 and not provider.sleeps and provider.transports[0].closed


@pytest.mark.parametrize("overrides", [
    {"channel_id": "invalid"}, {"resource_id": ""}, {"resource_id": " "},
    {"resource_id": "r" * 1025}, {"resource_id": "a\r\nb"}, {"resource_id": None},
])
async def test_stop_validates_before_transport(provider, overrides):
    with pytest.raises(ConnectorError) as caught:
        await provider.stop(**overrides)
    assert caught.value.code == "invalid_arguments" and caught.value.dispatched is False
    assert not provider.transports


async def test_concurrent_calls_own_their_transports(provider):
    provider.add(result())
    provider.add(None, status=204)
    # Each transport is created in a worker. Matching by method avoids relying on
    # thread scheduling order for the synthetic responses.
    def select_response():
        if provider.calls[-1]["uri"].split("?")[0].endswith("/stop"):
            provider.responses.sort(key=lambda response: response[0].status != 204)
        else:
            provider.responses.sort(key=lambda response: response[0].status != 200)

    provider.on_request = select_response
    watched, stopped = await asyncio.gather(provider.watch(), provider.stop())
    assert watched.channel_id == CHANNEL and stopped is None
    assert len(provider.transports) == 2 and provider.transports[0] is not provider.transports[1]
    assert all(transport.closed for transport in provider.transports)


async def test_sync_callback_can_arrive_before_watch_response_without_host_state_mutation(provider):
    pending = {"channel_id": CHANNEL, "received_sync": False}

    def callback():
        assert pending["channel_id"] == CHANNEL
        assert "watch_result" not in pending
        pending["received_sync"] = True

    provider.on_request = callback
    provider.add(result())
    pending["watch_result"] = await provider.watch()
    assert pending["received_sync"]


async def test_default_transport_blocks_httplib2_bad_status_line_post_replay(monkeypatch):
    """Exercise the real httplib2 loop below the SDK, with only the socket mocked."""
    attempts = []
    transports = []
    original_http = channels._http

    def http():
        transport = original_http()
        transports.append(transport)
        return transport

    def connect(self):
        self.sock = object()

    def close(self):
        self.sock = None

    def request(self, method, url, body=None, headers=None, **kwargs):
        attempts.append((method, url, body))

    def response(self):
        # httplib2 normally sends the POST again after this exception.
        raise BadStatusLine(PRIVATE)

    monkeypatch.setattr(channels, "_http", http)
    connection = httplib2.HTTPSConnectionWithTimeout
    monkeypatch.setattr(connection, "connect", connect)
    monkeypatch.setattr(connection, "close", close)
    monkeypatch.setattr(connection, "request", request)
    monkeypatch.setattr(connection, "getresponse", response)
    with pytest.raises(ConnectorError) as caught:
        await channels.watch(TOKEN, calendar_id="primary", channel_id=CHANNEL,
                             channel_token=VERIFIER, address=ADDRESS, expires_at=EXPIRES)
    assert caught.value.code == "transport_error" and caught.value.dispatched and not caught.value.retryable
    assert caught.value.receipt(write=True)["outcome_uncertain"]
    assert len(attempts) == 1 and attempts[0][0] == "POST"
    transport, = transports
    assert transport.timeout == 20 and not transport.follow_redirects and not transport.connections
    assert all(value not in "".join(traceback.format_exception(caught.value)) for value in (PRIVATE, TOKEN, VERIFIER))

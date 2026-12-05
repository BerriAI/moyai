"""Actual Google SDK over synthetic HTTP; supplementary to parent actual-app proof."""
from __future__ import annotations

import asyncio
import json
import logging
import ssl
import subprocess
import sys
import threading
import traceback
from datetime import UTC, datetime, timedelta
from http.client import BadStatusLine
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import httplib2
import pytest
from app import gmail_tools as gmail
from app import gmail_watch as watches
from app.connector_errors import ConnectorError
from googleapiclient.discovery import build
from googleapiclient.http import HttpRequest
from pydantic import ValidationError

NOW = datetime(2026, 11, 30, 12, tzinfo=UTC)
EXPIRATION = str(int((NOW + timedelta(days=7)).timestamp() * 1000))
EMAIL = "synthetic-mailbox@example.com"
HISTORY = "9007199254740993123"
TOKEN = "synthetic-private-access-token"
TOPIC = "projects/synthetic-project/topics/mailbox-changes"
PRIVATE = "synthetic-private-provider-detail"


def profile_data(**extra):
    return {"emailAddress": EMAIL, "historyId": HISTORY, "messagesTotal": 3, **extra}


def watch_data(**extra):
    return {"historyId": HISTORY, "expiration": EXPIRATION, **extra}


@pytest.fixture(autouse=True)
def clock(monkeypatch):
    monkeypatch.setattr(watches, "_now", lambda: NOW)


@pytest.fixture
def provider(monkeypatch):
    class Provider:
        def __init__(self):
            self.responses = []
            self.calls = []
            self.transports = []
            self.builds = []
            self.retries = []
            self.sleeps = []
            self.lock = threading.Lock()

        def add(self, data, *, status=200, headers=None):
            self.responses.append((
                httplib2.Response({"status": str(status), "content-type": "application/json", **(headers or {})}),
                data if isinstance(data, bytes) else json.dumps(data).encode(),
            ))

        def service(self, token):
            return watches._service(token, http_factory=Transport)

        async def profile(self, **kwargs):
            return await watches.profile(**{"access_token": TOKEN, "service_factory": self.service, **kwargs})

        async def watch(self, **kwargs):
            return await watches.watch(**{
                "access_token": TOKEN, "topic_name": TOPIC, "service_factory": self.service, **kwargs,
            })

    backend = Provider()

    class Transport(httplib2.Http):
        def __init__(self):
            self.closed = False
            self.follow_redirects = True
            self.timeout = gmail.HTTP_TIMEOUT_SECONDS
            backend.transports.append(self)

        def request(self, uri, method="GET", body=None, headers=None, **kwargs):
            with backend.lock:
                backend.calls.append({
                    "uri": uri, "method": method, "body": body, "headers": headers,
                    "thread": threading.get_ident(),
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

        def execute(self, http=None, num_retries=0):
            backend.retries.append(num_retries)
            return super().execute(http=http, num_retries=num_retries)

    def sdk(*args, **kwargs):
        backend.builds.append(kwargs)
        return build(*args, **kwargs, requestBuilder=Request)

    monkeypatch.setattr(gmail, "build", sdk)
    return backend


def assert_safe(error, caplog):
    rendered = repr(error) + repr(error.receipt(write=True)) + "".join(traceback.format_exception(error))
    assert all(value not in rendered + caplog.text for value in (TOKEN, EMAIL, TOPIC, PRIVATE))


async def test_profile_reads_exact_mailbox_identity_with_token_only_private_transport(provider):
    provider.add(profile_data())
    result = await provider.profile()
    assert isinstance(result, watches.ProfileResult)
    assert result.email_address == EMAIL and result.history_id == HISTORY
    assert set(result.model_dump()) == {"email_address", "history_id"}
    call, = provider.calls
    uri = urlsplit(call["uri"])
    assert uri.scheme == "https" and uri.hostname == "gmail.googleapis.com"
    assert uri.path == "/gmail/v1/users/me/profile" and call["method"] == "GET" and call["body"] is None
    assert parse_qs(uri.query) == {"alt": ["json"], "fields": ["emailAddress,historyId"]}
    assert call["headers"]["authorization"] == f"Bearer {TOKEN}"
    assert all(value not in call["uri"] for value in (EMAIL, TOKEN))
    assert call["thread"] != threading.get_ident() and provider.retries == [gmail.READ_RETRIES]
    transport, = provider.transports
    assert transport.closed and not transport.follow_redirects and transport.timeout == 15
    options, = provider.builds
    assert options["static_discovery"] and not options["cache_discovery"] and options["num_retries"] == 0
    authorized = options["http"]
    assert authorized._max_refresh_attempts == 0 and authorized._refresh_status_codes == ()
    assert authorized.credentials.scopes == [gmail.SCOPE]
    assert authorized.credentials.token == TOKEN and authorized.credentials.refresh_token is None


async def test_watch_all_mailbox_changes_uses_exact_post_and_returns_provider_expiry(provider):
    provider.add(watch_data())
    result = await provider.watch()
    assert isinstance(result, watches.WatchResult)
    assert result.history_id == HISTORY and result.expires_at == NOW + timedelta(days=7)
    assert result.expires_at.tzinfo == UTC
    assert set(result.model_dump()) == {"history_id", "expires_at"}
    call, = provider.calls
    assert urlsplit(call["uri"]).path == "/gmail/v1/users/me/watch" and call["method"] == "POST"
    assert json.loads(call["body"]) == {"topicName": TOPIC}  # No label filters or stop request.
    assert parse_qs(urlsplit(call["uri"]).query) == {"alt": ["json"], "fields": ["historyId,expiration"]}
    assert call["headers"]["authorization"] == f"Bearer {TOKEN}"
    assert provider.retries == [0] and not provider.sleeps and provider.transports[0].closed
    assert all(value not in call["uri"] for value in (TOKEN, TOPIC, EMAIL))


async def test_results_are_frozen_private_in_repr_and_json_roundtrip(provider):
    provider.add(profile_data())
    provider.add(watch_data())
    for result in (await provider.profile(), await provider.watch()):
        assert type(result).model_validate_json(result.model_dump_json()) == result
        assert all(value not in repr(result) for value in (HISTORY, EMAIL, TOKEN))
        with pytest.raises(ValidationError):
            result.history_id = "123"


@pytest.mark.parametrize("topic_name", [
    "", None, 1, "https://pubsub.googleapis.com/projects/synthetic-project/topics/updates",
    "projects/123456789/topics/updates", "projects/short/topics/updates",
    "projects/-invalid/topics/updates", "projects/invalid-/topics/updates",
    "projects/" + "a" * 31 + "/topics/updates", "projects/synthetic-project/topics/",
    "projects/synthetic-project/topics/ab", "projects/synthetic-project/topics/goog-reserved",
    "projects/synthetic-project/topics/0updates", "projects/synthetic-project/topics/" + "a" * 256,
    "projects/synthetic-project/topics/a/b", "projects/synthetic-project/topics/a?b",
    "projects/synthetic-project/topics/mail changes", "projects/synthetic-project/topics/mail\n",
    "projects/synthetic-project/topics/évents",
])
async def test_invalid_topic_fails_before_transport_without_echo(provider, topic_name, caplog):
    with pytest.raises(ConnectorError) as caught:
        await provider.watch(topic_name=topic_name)
    assert caught.value.code == "invalid_arguments" and caught.value.dispatched is False
    assert not provider.transports and not provider.calls
    assert_safe(caught.value, caplog)


async def test_legal_pubsub_topic_characters_and_maximum_length_are_preserved_in_body(provider):
    for topic_id in ("a.b_~+%2F-z", "a" * 255):
        topic = f"projects/synthetic-project/topics/{topic_id}"
        provider.add(watch_data())
        await provider.watch(topic_name=topic)
        assert json.loads(provider.calls[-1]["body"]) == {"topicName": topic}


@pytest.mark.parametrize("access_token", ["", " ", None, 3, "a\nb", "a b", "é", "x" * 16385])
@pytest.mark.parametrize("operation", ["profile", "watch"])
async def test_invalid_token_is_not_dispatched(provider, access_token, operation, caplog):
    with pytest.raises(ConnectorError) as caught:
        await getattr(provider, operation)(access_token=access_token)
    assert caught.value.code == "authentication_required" and caught.value.dispatched is False
    assert not provider.transports and not provider.calls
    assert_safe(caught.value, caplog)


@pytest.mark.parametrize("history_id", ["", None, True, 123, "1.5", "1e3", "-1", " 1", "１２３", "9" * 41])
@pytest.mark.parametrize("operation", ["profile", "watch"])
async def test_history_ids_remain_exact_bounded_decimal_strings(provider, history_id, operation, caplog):
    provider.add((profile_data if operation == "profile" else watch_data)(historyId=history_id))
    with pytest.raises(ConnectorError) as caught:
        await getattr(provider, operation)()
    assert caught.value.code == "invalid_response" and caught.value.dispatched
    assert not caught.value.retryable and len(provider.calls) == 1 and provider.transports[0].closed
    assert_safe(caught.value, caplog)


@pytest.mark.parametrize("email", [
    "", None, 123, "missing-at", "@example.com", "owner@", "owner@localhost",
    " owner@example.com", "owner@example.com\n", "Owner<owner@example.com>", "x" * 255 + "@example.com",
])
async def test_invalid_profile_email_is_sanitized(provider, email, caplog):
    provider.add(profile_data(emailAddress=email))
    with pytest.raises(ConnectorError) as caught:
        await provider.profile()
    assert caught.value.code == "invalid_response" and provider.transports[0].closed
    assert_safe(caught.value, caplog)


@pytest.mark.parametrize("expiration", [
    None, "", True, int(EXPIRATION), float(EXPIRATION), "NaN", "inf", "-1", "１２３",
    "1" * 17, str(int(NOW.timestamp() * 1000)),
    str(int((NOW + watches.MAX_LIFETIME).timestamp() * 1000) + 1),
])
async def test_bad_expiry_is_uncertain_creation_never_fabricated_or_retried(provider, expiration, caplog):
    provider.add(watch_data(expiration=expiration))
    with pytest.raises(ConnectorError) as caught:
        await provider.watch()
    assert caught.value.code == "invalid_response" and caught.value.dispatched
    assert caught.value.receipt(write=True)["outcome_uncertain"] and not caught.value.retryable
    assert len(provider.calls) == 1 and not provider.sleeps and provider.transports[0].closed
    assert_safe(caught.value, caplog)


async def test_expiration_bound_allows_clock_skew_but_preserves_exact_milliseconds(provider):
    expiration = NOW + watches.MAX_LIFETIME
    provider.add(watch_data(expiration=str(int(expiration.timestamp() * 1000))))
    assert (await provider.watch()).expires_at == expiration
    provider.add(watch_data(expiration=str(int(NOW.timestamp() * 1000) + 123)))
    assert (await provider.watch()).expires_at == NOW + timedelta(milliseconds=123)


@pytest.mark.parametrize("operation", ["profile", "watch"])
@pytest.mark.parametrize("data", [None, [], {}, b"not json", {"historyId": HISTORY}])
async def test_malformed_provider_response_returns_only_safe_error(provider, operation, data, caplog):
    provider.add(data)
    with pytest.raises(ConnectorError) as caught:
        await getattr(provider, operation)()
    assert caught.value.dispatched and not caught.value.retryable
    assert len(provider.calls) == 1 and provider.transports[0].closed
    assert_safe(caught.value, caplog)


@pytest.mark.parametrize(("status", "reason", "code", "retryable", "rejected"), [
    (400, "badRequest", "invalid_request", False, True),
    (401, "authError", "authentication_required", False, True),
    (403, "forbidden", "access_denied", False, True),
    (404, "notFound", "not_found", False, True),
    (429, "rateLimitExceeded", "rate_limited", True, True),
    (403, "userRateLimitExceeded", "rate_limited", True, True),
    (408, "timeout", "provider_error", False, False),
    (503, "backendError", "provider_error", False, False),
])
async def test_watch_is_single_attempt_and_safe_rejection_differs_from_uncertain_failure(
    provider, status, reason, code, retryable, rejected, caplog,
):
    provider.add({"error": {"message": PRIVATE, "errors": [{"reason": reason}]}},
                 status=status, headers={"retry-after": "17"})
    with pytest.raises(ConnectorError) as caught:
        await provider.watch()
    error = caught.value
    assert (error.code, error.retryable, error.rejected) == (code, retryable, rejected)
    assert error.status_code == status and error.retry_after == 17 and error.dispatched
    assert error.receipt(write=True)["outcome_uncertain"] is (not rejected)
    assert len(provider.calls) == 1 and provider.retries == [0] and not provider.sleeps
    assert provider.transports[0].closed
    assert_safe(error, caplog)


@pytest.mark.parametrize(("status", "reason", "attempts", "code"), [
    (401, "authError", 1, "authentication_required"),
    (403, "forbidden", 1, "access_denied"),
    (403, "userRateLimitExceeded", 3, "rate_limited"),
    (429, "rateLimitExceeded", 3, "rate_limited"),
    (503, "backendError", 3, "provider_error"),
])
async def test_profile_has_existing_bounded_sdk_read_retries(provider, status, reason, attempts, code, caplog):
    for _ in range(attempts):
        provider.add({"error": {"message": PRIVATE, "errors": [{"reason": reason}]}}, status=status)
    with pytest.raises(ConnectorError) as caught:
        await provider.profile()
    assert caught.value.code == code and caught.value.dispatched
    assert len(provider.calls) == attempts and len(provider.sleeps) == attempts - 1
    assert provider.retries == [gmail.READ_RETRIES] and provider.transports[0].closed
    assert_safe(caught.value, caplog)


@pytest.mark.parametrize("failure", [
    TimeoutError(PRIVATE), ConnectionResetError(PRIVATE),
    ssl.SSLError(PRIVATE), httplib2.ServerNotFoundError(PRIVATE),
])
async def test_profile_transport_recovery_has_no_raw_exception_in_sdk_logs(provider, failure, caplog):
    caplog.set_level(logging.WARNING, logger="googleapiclient.http")
    provider.responses.append(failure)
    provider.add(profile_data())
    assert (await provider.profile()).history_id == HISTORY
    assert len(provider.calls) == 2 and len(provider.sleeps) == 1 and PRIVATE not in caplog.text
    assert provider.transports[0].closed


@pytest.mark.parametrize("data", [
    PRIVATE.encode(),
    {"error": {"message": PRIVATE}},
    {"error": {"errors": [{"reason": PRIVATE}]}},
    {"error": {"errors": [{"reason": [PRIVATE]}]}},
    {"error": {"errors": [{"reason": "rateLimitExceeded"}], "message": PRIVATE * 1000}},
])
@pytest.mark.parametrize("operation", ["profile", "watch"])
async def test_sdk_cannot_log_sensitive_403_body_or_reason(provider, data, operation, caplog):
    provider.add(data, status=403)
    with pytest.raises(ConnectorError) as caught:
        await getattr(provider, operation)()
    assert caught.value.code == "access_denied" and len(provider.calls) == 1
    assert_safe(caught.value, caplog)


@pytest.mark.parametrize("failure", [TimeoutError(PRIVATE), OSError(PRIVATE), RuntimeError(PRIVATE)])
async def test_ambiguous_watch_transport_failure_is_not_retryable(provider, failure, caplog):
    provider.responses.append(failure)
    with pytest.raises(ConnectorError) as caught:
        await provider.watch()
    assert caught.value.dispatched and not caught.value.retryable and not caught.value.rejected
    assert caught.value.receipt(write=True)["outcome_uncertain"]
    assert len(provider.calls) == 1 and not provider.sleeps and provider.transports[0].closed
    assert_safe(caught.value, caplog)


async def test_failed_sdk_build_closes_transport_and_is_not_dispatched(provider, monkeypatch, caplog):
    def fail(*args, **kwargs):
        raise OSError(PRIVATE)

    monkeypatch.setattr(gmail, "build", fail)
    with pytest.raises(ConnectorError) as caught:
        await provider.watch()
    assert caught.value.dispatched is False and caught.value.retryable
    assert not provider.calls and provider.transports[0].closed
    assert_safe(caught.value, caplog)


async def test_concurrent_profile_calls_own_transports(provider):
    provider.add(profile_data())
    provider.add(profile_data())
    results = await asyncio.gather(provider.profile(), provider.profile())
    assert all(result.history_id == HISTORY for result in results)
    assert len(provider.transports) == 2 and all(transport.closed for transport in provider.transports)
    assert provider.transports[0] is not provider.transports[1]


async def test_default_watch_transport_blocks_httplib2_hidden_post_replay(monkeypatch, caplog):
    attempts = []

    def connect(self):
        self.sock = object()

    def close(self):
        self.sock = None

    def request(self, method, url, body=None, headers=None, **kwargs):
        attempts.append((method, url, body))

    def response(self):
        raise BadStatusLine(PRIVATE)

    connection = httplib2.HTTPSConnectionWithTimeout
    monkeypatch.setattr(connection, "connect", connect)
    monkeypatch.setattr(connection, "close", close)
    monkeypatch.setattr(connection, "request", request)
    monkeypatch.setattr(connection, "getresponse", response)
    with pytest.raises(ConnectorError) as caught:
        await watches.watch(TOKEN, topic_name=TOPIC)
    assert caught.value.dispatched and not caught.value.retryable
    assert caught.value.receipt(write=True)["outcome_uncertain"]
    assert len(attempts) == 1 and attempts[0][0] == "POST"
    assert json.loads(attempts[0][2]) == {"topicName": TOPIC}
    assert_safe(caught.value, caplog)


def test_import_is_standalone_without_native_runtime():
    source = Path(__file__).resolve().parents[2]
    result = subprocess.run([
        sys.executable, "-c",
        ("import sys; import app.gmail_watch; "
        "assert not any(name == 'moyai' or name.startswith('moyai.') for name in sys.modules); "
        "assert not hasattr(app.gmail_watch, 'stop')"),
    ], check=False, cwd=source, capture_output=True, text=True, timeout=20)
    assert result.returncode == 0, result.stderr

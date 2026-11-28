"""Real Google SDK over fixture transport; these are not actual-app E2E tests."""
import json
import threading
from urllib.parse import parse_qs, urlsplit

import httplib2
import pytest
from app import gmail_sync as sync
from app import gmail_tools as gmail
from app.connector_errors import ConnectorError
from googleapiclient.discovery import build
from googleapiclient.http import HttpRequest


class Transport:
    def __init__(self, responses):
        self.responses = list(responses)
        self.requests = []
        self.closed = False
        self.sleeps = []

    def request(self, uri, method="GET", body=None, headers=None, **kwargs):
        parsed = urlsplit(uri)
        self.requests.append({
            "method": method, "host": parsed.hostname, "path": parsed.path,
            "query": parse_qs(parsed.query), "body": body, "thread": threading.get_ident(),
        })
        assert self.responses, "Unexpected provider request"
        response = self.responses.pop(0)
        if isinstance(response, Exception):
            raise response
        status, payload = response if isinstance(response, tuple) else (200, response)
        return httplib2.Response({"status": str(status), "retry-after": "17"}), json.dumps(payload).encode()

    def close(self):
        self.closed = True


@pytest.fixture
def provider():
    class Provider:
        def __call__(self, *responses):
            self.transport = Transport(responses)
            return self.transport

        def service(self, token):
            transport = self.transport

            class Request(HttpRequest):
                def __init__(self, *args, **kwargs):
                    super().__init__(*args, **kwargs)
                    self._sleep = transport.sleeps.append
                    self._rand = lambda: 0.5

            return build(
                "gmail", "v1", http=transport, static_discovery=True,
                cache_discovery=False, num_retries=0, requestBuilder=Request,
            )

        async def probe(self, **kwargs):
            return await sync.probe("synthetic-token", service_factory=self.service, **kwargs)

    return Provider()


def complete_cursor(history_id="100"):
    return sync.GmailCursor(history_id=history_id, coverage_complete=True)


async def test_first_probe_captures_only_profile_checkpoint_before_full_scan(provider):
    history_id = "9007199254740993123"
    transport = provider({"historyId": history_id, "emailAddress": "private-profile-value"})
    result = await provider.probe()
    assert result == {
        "status": "full_sync_required", "reason": "missing_cursor",
        "start_history_id": None, "checkpoint_history_id": None,
        "scan_start_history_id": history_id,
        "coverage": {
            "baseline_complete": False, "history_complete": False,
            "pages_read": 0, "records_seen": 0, "has_more": None,
        },
    }
    assert "private-profile-value" not in json.dumps(result)
    assert len(transport.requests) == 1
    request = transport.requests[0]
    assert request["path"] == "/gmail/v1/users/me/profile"
    assert request["query"]["fields"] == ["historyId"]
    assert request["method"] == "GET" and request["body"] is None
    assert request["host"] == "gmail.googleapis.com"
    assert request["thread"] != threading.get_ident() and transport.closed


async def test_incomplete_baseline_never_uses_empty_history_to_skip_work(provider):
    transport = provider({"historyId": "120"})
    result = await provider.probe(cursor=sync.GmailCursor(history_id="100"))
    assert result["status"] == "full_sync_required"
    assert result["reason"] == "incomplete_baseline"
    assert result["start_history_id"] == "100" and result["scan_start_history_id"] == "120"
    assert result["checkpoint_history_id"] is None
    assert not result["coverage"]["baseline_complete"]
    assert not result["coverage"]["history_complete"]
    assert len(transport.requests) == 1 and transport.requests[0]["path"].endswith("/profile")


async def test_complete_empty_history_is_a_single_read_unchanged_gate(provider):
    transport = provider({"historyId": "100"})
    cursor = complete_cursor()
    result = await provider.probe(cursor=cursor)
    assert result["status"] == "unchanged" and result["reason"] == "no_changes"
    assert result["checkpoint_history_id"] == "100" and result["scan_start_history_id"] is None
    assert result["coverage"] == {
        "baseline_complete": True, "history_complete": True,
        "pages_read": 1, "records_seen": 0, "has_more": False,
    }
    assert len(transport.requests) == 1 and transport.requests[0]["path"].endswith("/history")
    assert cursor.history_id == "100"  # No persistence or mutation in the adapter.


@pytest.mark.parametrize("change_type", ["messagesAdded", "messagesDeleted", "labelsAdded", "labelsRemoved"])
async def test_all_history_types_trigger_discovery_without_reading_mail_content(provider, change_type):
    transport = provider({
        "historyId": "120", "history": [
            {"id": "110", change_type: [{"message": {"id": "private-message", "snippet": "private content"}}]},
        ],
    })
    result = await provider.probe(cursor=complete_cursor())
    assert result["status"] == "changed"
    assert result["checkpoint_history_id"] == "120" and result["coverage"]["records_seen"] == 1
    assert "private" not in json.dumps(result)
    assert transport.requests[0]["query"] == {
        "startHistoryId": ["100"], "maxResults": ["100"],
        "fields": [sync.HISTORY_FIELDS], "alt": ["json"],
    }
    assert transport.closed


async def test_pagination_pins_original_cursor_and_empty_last_page_keeps_changed_state(provider):
    start = "9007199254740993123"
    checkpoint = "9007199254740993199"
    transport = provider(
        {"historyId": checkpoint, "nextPageToken": "page-a"},
        {"historyId": checkpoint, "history": [{"id": "9007199254740993133"}], "nextPageToken": "page-b"},
        {"historyId": checkpoint},
    )
    result = await provider.probe(cursor=complete_cursor(start), page_size=1)
    assert result["status"] == "changed" and result["checkpoint_history_id"] == checkpoint
    assert result["coverage"]["history_complete"] and result["coverage"]["records_seen"] == 1
    assert result["coverage"]["pages_read"] == 3 and result["coverage"]["has_more"] is False
    assert [r["query"].get("pageToken") for r in transport.requests] == [None, ["page-a"], ["page-b"]]
    assert all(r["query"]["startHistoryId"] == [start] for r in transport.requests)
    assert all(r["query"]["maxResults"] == ["1"] for r in transport.requests)
    assert all(r["method"] == "GET" and r["body"] is None for r in transport.requests)
    assert all(r["host"] == "gmail.googleapis.com" for r in transport.requests)
    assert all(r["path"] == "/gmail/v1/users/me/history" for r in transport.requests)
    assert all(r["thread"] != threading.get_ident() for r in transport.requests)
    assert transport.closed


async def test_history_advance_without_visible_records_is_conservatively_changed(provider):
    provider({"historyId": "120"})
    result = await provider.probe(cursor=complete_cursor())
    assert result["status"] == "changed" and result["checkpoint_history_id"] == "120"


@pytest.mark.parametrize("has_changes", [False, True])
async def test_budget_exhaustion_never_advances_cursor_or_claims_unchanged(provider, has_changes):
    transport = provider({
        "historyId": "120", "history": [{"id": "110"}] if has_changes else [],
        "nextPageToken": "private-page-token",
    })
    result = await provider.probe(cursor=complete_cursor(), max_pages=1)
    assert result["status"] == "incomplete" and result["reason"] == "page_limit"
    assert result["checkpoint_history_id"] is None
    assert result["scan_start_history_id"] is None
    assert result["coverage"]["has_more"] and not result["coverage"]["history_complete"]
    assert "private-page-token" not in json.dumps(result)
    assert len(transport.requests) == 1 and transport.closed


@pytest.mark.parametrize("tokens", [["a", "a"], ["a", "b", "a"]])
async def test_page_token_cycles_are_incomplete_without_continuation(provider, tokens):
    transport = provider(*[{"historyId": "120", "nextPageToken": token} for token in tokens])
    result = await provider.probe(cursor=complete_cursor(), max_pages=10)
    assert result["status"] == "incomplete" and result["reason"] == "page_token_cycle"
    assert result["checkpoint_history_id"] is None
    assert not result["coverage"]["history_complete"] and result["coverage"]["has_more"]
    assert len(transport.requests) == len(tokens)


@pytest.mark.parametrize("prior_page", [False, True])
async def test_stale_history_on_any_page_requires_full_reconciliation(provider, prior_page):
    pages = [{"historyId": "120", "history": [{"id": "110"}], "nextPageToken": "a"}] if prior_page else []
    transport = provider(
        *pages, (404, {"error": {"message": "synthetic-token private-mail-content"}}),
        {"historyId": "150"},
    )
    result = await provider.probe(cursor=complete_cursor())
    assert result["status"] == "full_sync_required" and result["reason"] == "stale_history"
    assert result["start_history_id"] == "100" and result["scan_start_history_id"] == "150"
    assert result["checkpoint_history_id"] is None
    assert not result["coverage"]["history_complete"] and result["coverage"]["has_more"] is None
    assert result["coverage"]["pages_read"] == int(prior_page)
    assert "synthetic-token" not in json.dumps(result) and "private-mail" not in json.dumps(result)
    assert len(transport.requests) == 2 + int(prior_page) and transport.closed
    assert transport.requests[-1]["path"].endswith("/profile")


async def test_replay_from_pre_scan_checkpoint_keeps_concurrent_mail_changes(provider):
    # Simulate mail arriving after the profile read and during the host's full scan.
    transport = provider({"historyId": "100"})
    initial = await provider.probe()
    assert initial["checkpoint_history_id"] is None and transport.closed
    cursor = complete_cursor(initial["scan_start_history_id"])
    transport = provider({"historyId": "120", "history": [{"id": "110"}]})
    result = await provider.probe(cursor=cursor)
    assert result["status"] == "changed" and result["checkpoint_history_id"] == "120"
    assert transport.requests[0]["query"]["startHistoryId"] == ["100"]
    # No post-scan profile read can jump the cursor over change 110.
    assert len(transport.requests) == 1


@pytest.mark.parametrize("payload", [
    {}, {"historyId": 100}, {"historyId": True}, {"historyId": "x"},
    {"historyId": "1" * 41}, {"historyId": "99"},
    {"historyId": "120", "history": None},
    {"historyId": "120", "history": {}},
    {"historyId": "120", "history": [{}]},
    {"historyId": "120", "history": [{"id": 110}]},
    {"historyId": "120", "history": [{"id": "100"}]},
    {"historyId": "120", "history": [{"id": "121"}]},
    {"historyId": "120", "history": [{"id": "115"}, {"id": "110"}]},
    {"historyId": "120", "history": [{"id": "110"}, {"id": "110"}]},
    {"historyId": "120", "nextPageToken": None},
    {"historyId": "120", "nextPageToken": 1},
    {"historyId": "120", "nextPageToken": "x" * 4097},
])
async def test_invalid_history_is_sanitized_and_never_an_unchanged_result(provider, payload):
    transport = provider(payload)
    with pytest.raises(ConnectorError) as caught:
        await provider.probe(cursor=complete_cursor())
    assert caught.value.code == "invalid_response"
    assert transport.closed


@pytest.mark.parametrize("payload", [
    {"historyId": "120", "history": [{"id": "110"}, {"id": "115"}]},
    {"historyId": "119"},
])
async def test_each_page_validates_size_and_nondecreasing_checkpoint(provider, payload):
    transport = provider({"historyId": "120", "nextPageToken": "a"}, payload)
    with pytest.raises(ConnectorError) as caught:
        await provider.probe(cursor=complete_cursor(), page_size=1)
    assert caught.value.code == "invalid_response" and transport.closed


@pytest.mark.parametrize("history_id", [None, 100, "private-profile-content"])
async def test_bad_profile_checkpoint_is_not_a_reconciliation_cursor(provider, history_id):
    transport = provider({"historyId": history_id})
    with pytest.raises(ConnectorError) as caught:
        await provider.probe()
    assert caught.value.code == "invalid_response"
    assert "private-profile" not in str(caught.value) and transport.closed


@pytest.mark.parametrize("arguments", [
    {"max_pages": 0}, {"max_pages": 11}, {"max_pages": True}, {"max_pages": "3"},
    {"page_size": 0}, {"page_size": 501}, {"page_size": True}, {"page_size": 1.5},
    {"cursor": {"history_id": 100, "coverage_complete": True}},
    {"cursor": {"history_id": "100", "coverage_complete": "true"}},
    {"cursor": {"history_id": "../private", "coverage_complete": True}},
    {"cursor": {"history_id": "100", "userId": "other-account"}},
    {"cursor": sync.GmailCursor.model_construct(history_id="private-invalid-history", coverage_complete=True)},
])
async def test_invalid_inputs_are_rejected_before_constructing_the_service(provider, arguments):
    def unexpected_service(_):
        pytest.fail("Invalid arguments must not construct a service")

    with pytest.raises(ConnectorError) as caught:
        await sync.probe("synthetic-token", service_factory=unexpected_service, **arguments)
    assert caught.value.code == "invalid_arguments" and caught.value.dispatched is False
    assert caught.value.__suppress_context__ and "private" not in str(caught.value)


@pytest.mark.parametrize("token", ["", None, 123])
async def test_missing_token_is_rejected_before_io(token):
    def unexpected_service(_):
        pytest.fail("Missing credentials must not construct a service")

    with pytest.raises(ConnectorError) as caught:
        await sync.probe(token, service_factory=unexpected_service)
    assert caught.value.code == "authentication_required" and caught.value.dispatched is False


@pytest.mark.parametrize(("status", "code", "retryable"), [
    (400, "invalid_request", False), (401, "authentication_required", False),
    (403, "access_denied", False), (429, "rate_limited", True),
    (503, "provider_error", True),
])
async def test_errors_use_provider_conventions_and_existing_sdk_retry_budget(provider, status, code, retryable):
    attempts = 1 + gmail.READ_RETRIES if retryable else 1
    transport = provider(*[(status, {"error": {"message": "synthetic-token private content"}})] * attempts)
    with pytest.raises(ConnectorError) as caught:
        await provider.probe(cursor=complete_cursor())
    error = caught.value
    assert error.code == code and error.retryable is retryable
    assert error.status_code == status and error.retry_after == 17
    assert error.__suppress_context__ and error.__cause__ is None
    assert "synthetic-token" not in json.dumps(error.receipt())
    assert "private content" not in json.dumps(error.receipt())
    assert len(transport.requests) == attempts and len(transport.sleeps) == attempts - 1
    assert transport.closed


async def test_profile_404_is_a_provider_failure_not_stale_history(provider):
    transport = provider((404, {"error": {"message": "private profile details"}}))
    with pytest.raises(ConnectorError) as caught:
        await provider.probe()
    assert caught.value.code == "not_found" and caught.value.status_code == 404
    assert len(transport.requests) == 1 and transport.closed


async def test_retry_preserves_history_page_and_start_cursor(provider):
    transport = provider(
        {"historyId": "120", "history": [{"id": "110"}], "nextPageToken": "a"},
        (403, {"error": {"errors": [{"reason": "userRateLimitExceeded"}]}}),
        {"historyId": "120"},
    )
    result = await provider.probe(cursor=complete_cursor())
    assert result["status"] == "changed" and result["coverage"]["pages_read"] == 2
    assert transport.requests[1]["query"] == transport.requests[2]["query"]
    assert transport.requests[2]["query"]["startHistoryId"] == ["100"]
    assert transport.requests[2]["query"]["pageToken"] == ["a"]
    assert transport.sleeps == [1.0]


async def test_auth_failure_after_transient_failure_stops_sdk_retries(provider):
    transport = provider(
        (503, {"error": {"message": "private"}}),
        (401, {"error": {"message": "private"}}),
    )
    with pytest.raises(ConnectorError) as caught:
        await provider.probe(cursor=complete_cursor())
    assert caught.value.code == "authentication_required" and not caught.value.retryable
    assert len(transport.requests) == 2 and transport.sleeps == [1.0] and transport.closed


async def test_transport_failure_is_sanitized_after_sdk_retries(provider):
    transport = provider(*[TimeoutError("synthetic-token private content")] * (gmail.READ_RETRIES + 1))
    with pytest.raises(ConnectorError) as caught:
        await provider.probe(cursor=complete_cursor())
    assert caught.value.code == "provider_unavailable" and caught.value.retryable
    assert "synthetic-token" not in str(caught.value) and "private content" not in str(caught.value)
    assert len(transport.requests) == gmail.READ_RETRIES + 1 and transport.closed


@pytest.mark.parametrize("failure_location", ["build", "close"])
async def test_unexpected_sdk_failures_never_leak_credentials(failure_location, provider):
    transport = provider({"historyId": "100"})

    def service(token):
        if failure_location == "build":
            raise RuntimeError("synthetic-token private content")
        result = provider.service(token)

        def fail_close():
            raise RuntimeError("synthetic-token private content")

        result.close = fail_close
        return result

    with pytest.raises(ConnectorError) as caught:
        await sync.probe("synthetic-token", service_factory=service)
    assert caught.value.code == "provider_error"
    assert caught.value.__suppress_context__
    assert "synthetic-token" not in str(caught.value) and "private content" not in str(caught.value)
    assert len(transport.requests) == int(failure_location == "close")


def test_default_service_reuses_readonly_transport_without_refresh_or_redirects():
    first, second = sync._service("synthetic-one"), sync._service("synthetic-two")
    try:
        assert first._http is not second._http
        assert first._http.credentials.scopes == [gmail.SCOPE]
        assert first._http.credentials.refresh_token is None
        assert first._http.http.timeout == gmail.HTTP_TIMEOUT_SECONDS
        assert first._http.http.follow_redirects is False
        assert first._http._refresh_status_codes == ()
        assert first._http._max_refresh_attempts == 0
    finally:
        first.close()
        second.close()

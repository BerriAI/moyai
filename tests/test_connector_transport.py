"""Official httplib2 extension-point regressions; no live-provider proof."""

import httplib2
import pytest

from app.connector_transport import AllowanceHttp, transport_allowance


def test_implicit_retry_cannot_send_again_even_on_a_replacement_connection(monkeypatch):
    wire_calls = []

    def wire_request(self, *args, **kwargs):
        wire_calls.append(True)

    def retrying_transport(self, uri, method, body, headers, redirections, connection_type):
        assert redirections == 0
        first = object.__new__(connection_type)
        first.request("GET", "/")
        # A socket retry can allocate a new connection object. The allowance
        # must be attached to this HTTP request, not just the first socket.
        replacement = object.__new__(connection_type)
        with pytest.raises(ConnectionError, match="cannot retry"):
            replacement.request("GET", "/")
        return httplib2.Response({"status": "200"}), b"{}"

    monkeypatch.setattr(httplib2.HTTPSConnectionWithTimeout, "request", wire_request)
    monkeypatch.setattr(httplib2.Http, "request", retrying_transport)
    with transport_allowance(30):
        http = AllowanceHttp(timeout=15)
        http.request("https://example.test/first")
        http.request("https://example.test/next-page")
    assert wire_calls == [True, True]

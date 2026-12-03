"""Shared connector failure contracts; fixture coverage supplements actual-app proof."""

import asyncio
import json
from datetime import UTC, datetime, timedelta
from email.utils import format_datetime

import httpx
import httpx2
import pytest
from app.connector_errors import ConnectorError
from app.connectors import Connectors
from fastmcp.client.client import CallToolResult
from fastmcp.exceptions import McpError
from pydantic_ai.exceptions import ModelRetry, ToolFailed
from pydantic_ai.mcp import MCPToolset
from pydantic_ai.tools import ToolDefinition
from pydantic_ai.toolsets import CombinedToolset, FunctionToolset
from test_mcp_availability import authorized, context

from moyai.connection_availability import (
    FAILURE_METADATA,
    AvailableConnectionToolset,
    DiscoveryBudget,
    configure_connector_mcp,
    provider_failure,
    retry_after,
)
from moyai.connection_catalog import ConnectionDefinitionChanged


@pytest.mark.parametrize("http", [httpx, httpx2])
@pytest.mark.parametrize(("status", "code"), [
    (401, "reconnect_required"), (403, "access_denied"), (429, "rate_limited"),
    (408, "provider_http_error"), (503, "provider_http_error"),
])
def test_http_failure_has_safe_categories_and_never_certifies_a_write_unsent(http, status, code):
    error = http.HTTPStatusError(
        "secret body", request=http.Request("POST", "https://private.example/tool"),
        response=http.Response(status, headers={"retry-after": "9"}),
    )
    failure = provider_failure(error, phase="dispatch")
    assert failure is not None and failure.code == code
    receipt = failure.receipt(write=True, source_id="source", phase="dispatch")
    assert receipt["outcome"] == "unknown" and receipt["retryable"] is False
    assert receipt["retry_after_seconds"] == 9
    assert "secret" not in json.dumps(receipt) and "private.example" not in json.dumps(receipt)
    before = provider_failure(error, phase="reconstruction")
    assert before is not None and before.receipt(write=True)["outcome_uncertain"] is False


def test_local_and_unclassified_connector_errors_are_not_provider_outages():
    for error in [
        ConnectorError("local validation"),
        ConnectorError("revoked", code="access_changed", dispatched=False, origin="authority"),
        PermissionError("revoked"),
        ValueError("bug"),
    ]:
        assert provider_failure(error, phase="listing") is None
    remote = ConnectorError("safe provider message", origin="provider")
    assert provider_failure(remote, phase="listing") is remote


def test_schema_change_uses_connector_metadata_and_sdk_terminal_failure():
    failure = ConnectionDefinitionChanged("The selected tool definition changed.")
    assert isinstance(failure, ToolFailed)
    assert failure.message == str(failure)
    assert provider_failure(failure, phase="reconstruction") is failure
    receipt = failure.receipt(write=True)
    assert receipt["code"] == "schema_changed" and receipt["dispatched"] is False
    assert receipt["outcome_uncertain"] is False


def test_protocol_model_retry_preserves_write_uncertainty_and_mixed_fatal_groups():
    protocol = McpError(code=-32603, message="private upstream details")
    retry = ModelRetry("private upstream details")
    retry.__cause__ = protocol
    failure = provider_failure(retry, phase="dispatch")
    assert failure is not None and failure.code == "provider_protocol_error"
    assert failure.receipt(write=True)["outcome"] == "unknown"
    assert "private" not in str(failure)
    retry.__cause__ = ExceptionGroup("mixed", [protocol, PermissionError("revoked")])
    assert provider_failure(retry, phase="dispatch") is None
    assert provider_failure(ModelRetry("fix tool arguments"), phase="dispatch") is None
    assert provider_failure(ToolFailed("local failure"), phase="dispatch") is None


@pytest.mark.parametrize("service", ["github", "linear", "slack", "notion"])
async def test_harness_mcp_completed_error_uses_failed_mode_and_safe_typed_cause(service, monkeypatch):
    from moyai.connections import SERVICES

    native = configure_connector_mcp(SERVICES[service](
        auth="fixture-token", include_instructions=False,
    ).get_toolset())
    leaves = []
    native.apply(leaves.append)
    leaf = next(item for item in leaves if isinstance(item, MCPToolset))

    async def enter(self):
        return self

    async def exit(self, *args):
        return None

    async def call(**kwargs):
        assert kwargs["raise_on_error"] is False
        return CallToolResult(
            content=[], structured_content={"secret": "provider-private-body"}, meta=None, is_error=True,
        )

    monkeypatch.setattr(MCPToolset, "__aenter__", enter)
    monkeypatch.setattr(MCPToolset, "__aexit__", exit)
    monkeypatch.setattr(leaf.client, "call_tool", call)
    ctx = context()
    tool = leaf.tool_for_tool_def(ToolDefinition(name="write"), ctx=ctx)
    with pytest.raises(ToolFailed) as caught:
        await leaf.call_tool("write", {}, ctx, tool)
    assert "provider-private-body" not in str(caught.value)
    failure = provider_failure(caught.value, phase="dispatch")
    assert failure is not None and failure.origin == "provider"
    assert failure.receipt(write=True)["outcome"] == "unknown"


@pytest.mark.parametrize("http", [httpx, httpx2])
def test_github_http_rate_limit_is_distinct_from_permission_denial(http):
    error = http.HTTPStatusError(
        "private body", request=http.Request("GET", "https://api.github.com/repos/example/project"),
        response=http.Response(403, headers={"retry-after": "11"}),
    )
    failure = provider_failure(error, phase="dispatch")
    assert failure.code == "rate_limited" and failure.retryable and failure.retry_after == 11


def test_group_with_one_refused_leaf_cannot_clear_an_uncertain_write():
    failure = provider_failure(ExceptionGroup("provider teardown", [
        ConnectorError("Refused.", dispatched=False, origin="provider", status_code=401),
        httpx.ReadTimeout("private details"),
    ]), phase="dispatch")
    assert failure is not None and failure.status_code == 401
    assert failure.receipt(write=True)["outcome"] == "unknown"
    assert not failure.rejected and failure.dispatched is None


def test_retry_after_accepts_http_date_and_rejects_nonfinite_or_invalid_values():
    future = format_datetime(datetime.now(UTC) + timedelta(seconds=40), usegmt=True)
    delay = retry_after(future)
    assert delay is not None and 38 <= delay <= 40
    for value in ["NaN", "inf", "garbage", None]:
        assert retry_after(value) is None
    assert retry_after("-3") is None


async def test_source_startup_is_concurrent_bounded_and_keeps_healthy_tools():
    started, closed = [], []
    budget = DiscoveryBudget(source_seconds=0.04, total_seconds=0.06)

    class Waiting(FunctionToolset):
        async def __aenter__(self):
            started.append(asyncio.current_task())
            await asyncio.sleep(5)
            return self

    class Healthy(FunctionToolset):
        async def __aenter__(self):
            self.owner = asyncio.current_task()
            return self

        async def __aexit__(self, *args):
            assert asyncio.current_task() is self.owner
            closed.append(True)

    healthy = Healthy()
    healthy.add_function(lambda: "fresh healthy result", name="read_healthy",
                         metadata={"annotations": {"readOnlyHint": True}})
    sources = [
        AvailableConnectionToolset(Waiting(), str(index), f"source_{index}", authorized, budget)
        for index in range(8)
    ]
    sources.append(AvailableConnectionToolset(healthy, "healthy", "healthy", authorized, budget))
    async with CombinedToolset(sources) as tools:
        available = await asyncio.wait_for(tools.get_tools(context()), timeout=1)
        assert len(started) == 8 and len(set(started)) == 8
        assert set(available) == {"read_healthy", *(f"source_{i}_connection_unavailable" for i in range(8))}
        assert await tools.call_tool("read_healthy", {}, context(), available["read_healthy"]) == "fresh healthy result"
        status = available["source_0_connection_unavailable"]
        assert status.tool_def.metadata[FAILURE_METADATA]["code"] == "discovery_deadline"
    assert len(closed) == 2


async def test_discovery_budget_is_shared_across_phases_and_sources():
    budget = DiscoveryBudget(source_seconds=0.2, total_seconds=0.02)
    with pytest.raises(ConnectorError, match="available time") as caught:
        async with budget.limit("first"):
            await asyncio.sleep(1)
    assert caught.value.code == "discovery_deadline"
    with pytest.raises(ConnectorError):
        async with budget.limit("second"):
            pytest.fail("The exhausted total budget cannot reset for a new source.")
    internal_timeout = TimeoutError("provider timeout")
    with pytest.raises(TimeoutError) as caught:
        async with DiscoveryBudget().limit("third"):
            raise internal_timeout
    assert caught.value is internal_timeout


@pytest.mark.parametrize("status", [400, 401, 403, 408, 409, 429, 500])
async def test_canonical_http_status_alone_cannot_settle_a_write(monkeypatch, status):
    original = httpx.AsyncClient
    transport = httpx.MockTransport(lambda request: httpx.Response(status, json={"error": "test"}))
    monkeypatch.setattr("app.connectors.httpx.AsyncClient", lambda **kwargs: original(transport=transport))
    with pytest.raises(ConnectorError) as caught:
        await Connectors.__new__(Connectors).request("POST", "https://provider.example/write")
    receipt = caught.value.receipt(write=True)
    assert receipt["outcome"] == "unknown" and receipt["retryable"] is False
    assert caught.value.origin == "provider"

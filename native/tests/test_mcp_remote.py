"""Remote MCP endpoints cannot redirect credentials or rebind into private networks."""

import asyncio
import socket
from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import httpx2
import pytest
from cryptography.fernet import Fernet
from fastapi import HTTPException
from pydantic import ValidationError
from pydantic_ai.exceptions import ApprovalRequired
from pydantic_ai.toolsets import CombinedToolset, FunctionToolset
from test_connection_catalog import context

from moyai.connections import connection_tools
from moyai.contracts import Grant
from moyai.mcp_remote import (
    BoundedMCPStream,
    MCPHTTPTransport,
    MCPResponseBudget,
    OptionalMCPToolset,
    RemoteMCPConfig,
    remote_mcp_toolset,
    validate_mcp_endpoint,
)
from moyai.security import Security


@pytest.mark.parametrize("url", [
    "file:///tmp/mcp", "https://user:password@example.com/mcp",
    "https://example.com/mcp?token=secret", "https://example.com/mcp#fragment",
    "https://example.com/\nmcp", "https://example.com\\@localhost/mcp", "https:///mcp",
])
def test_mcp_endpoint_rejects_ambiguous_or_credential_bearing_urls(url):
    with pytest.raises(ValidationError):
        RemoteMCPConfig(url=url)


@pytest.mark.parametrize("url", [
    "http://example.com/mcp", "http://example.com:0/mcp", "https://127.0.0.1/mcp", "https://[::1]/mcp",
])
def test_mcp_private_or_plaintext_endpoint_requires_exact_operator_origin(url):
    config = RemoteMCPConfig(url=url)
    with pytest.raises(ValueError):
        validate_mcp_endpoint(config, [])
    parsed = httpx2.URL(url)
    approved = str(parsed.copy_with(path="", query=None, fragment=None))
    assert validate_mcp_endpoint(config, [approved])
    with pytest.raises(ValueError):
        validate_mcp_endpoint(config, ["https://other.example.com"])
    with pytest.raises(ValueError):
        validate_mcp_endpoint(config, [str(parsed.copy_with(port=12345, path=""))])


async def test_mcp_dns_is_pinned_with_original_host_and_tls_identity(monkeypatch):
    loop = asyncio.get_running_loop()

    async def addresses(host, port, **kwargs):
        assert (host, port) == ("gateway.example.com", 443)
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port))]

    monkeypatch.setattr(loop, "getaddrinfo", addresses)
    transport = MCPHTTPTransport(RemoteMCPConfig(url="https://gateway.example.com/mcp"), [])
    await transport.transport.aclose()
    observed = []

    async def upstream(request):
        observed.append(request)
        return httpx2.Response(200, json={"ok": True})

    transport.transport = httpx2.MockTransport(upstream)
    async with httpx2.AsyncClient(transport=transport) as client:
        await client.post("https://gateway.example.com/mcp", headers={"authorization": "Bearer test-token"})
    assert len(observed) == 1
    assert observed[0].url.host == "93.184.216.34"
    assert observed[0].headers["host"] == "gateway.example.com"
    assert observed[0].extensions["sni_hostname"] == "gateway.example.com"
    assert observed[0].headers["authorization"] == "Bearer test-token"


@pytest.mark.parametrize("addresses,error", [
    (["127.0.0.1"], PermissionError), (["169.254.169.254"], PermissionError),
    (["::1"], PermissionError), (["::ffff:127.0.0.1"], PermissionError),
    (["93.184.216.34", "10.0.0.1"], PermissionError), ([], httpx2.ConnectError),
])
async def test_mcp_dns_denies_private_mixed_and_empty_answers(monkeypatch, addresses, error):
    async def resolve(host, port, **kwargs):
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, port)) for ip in addresses]

    monkeypatch.setattr(asyncio.get_running_loop(), "getaddrinfo", resolve)
    transport = MCPHTTPTransport(RemoteMCPConfig(url="https://gateway.example.com/mcp"), [])
    await transport.transport.aclose()
    calls = []
    transport.transport = httpx2.MockTransport(lambda request: calls.append(request) or httpx2.Response(200))
    async with httpx2.AsyncClient(transport=transport) as client:
        with pytest.raises(error):
            await client.get("https://gateway.example.com/mcp")
    assert calls == []


async def test_mcp_rechecks_destination_on_each_request_and_authority_after_dns(monkeypatch):
    lookups, sends = [], []
    allowed = True

    async def resolve(host, port, **kwargs):
        nonlocal allowed
        lookups.append(host)
        if len(lookups) == 2:
            allowed = False
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", port))]

    async def authorize():
        if not allowed:
            raise PermissionError("Connection revoked during DNS lookup")

    monkeypatch.setattr(asyncio.get_running_loop(), "getaddrinfo", resolve)
    transport = MCPHTTPTransport(RemoteMCPConfig(url="https://gateway.example.com/mcp"), [], authorize)
    await transport.transport.aclose()
    transport.transport = httpx2.MockTransport(lambda request: sends.append(request) or httpx2.Response(200))
    async with httpx2.AsyncClient(transport=transport) as client:
        await client.get("https://gateway.example.com/mcp")
        with pytest.raises(PermissionError, match="revoked"):
            await client.get("https://gateway.example.com/mcp")
        with pytest.raises(PermissionError, match="configured origin"):
            await client.get("https://attacker.example.com/mcp")
    assert len(sends) == 1
    assert lookups == ["gateway.example.com", "gateway.example.com"]


@pytest.mark.parametrize("separate_responses", [False, True])
async def test_mcp_response_bound_counts_all_stream_chunks(monkeypatch, separate_responses):
    monkeypatch.setattr("moyai.mcp_remote.MAX_MCP_RESPONSE_BYTES", 8)
    closed = []

    class Chunks(httpx2.AsyncByteStream):
        def __init__(self, chunks):
            self.chunks = chunks

        async def __aiter__(self):
            for chunk in self.chunks:
                yield chunk

        async def aclose(self):
            closed.append(True)

    budget = MCPResponseBudget()
    streams = [
        BoundedMCPStream(Chunks(chunks), budget)
        for chunks in ([[b"12345"], [b"67890"]] if separate_responses else [[b"12345", b"67890"]])
    ]
    try:
        with pytest.raises(httpx2.ReadError, match="size limit"):
            for stream in streams:
                _ = [chunk async for chunk in stream]
    finally:
        for stream in streams:
            await stream.aclose()
    assert len(closed) == len(streams)


async def test_mcp_factory_cannot_enable_redirects_or_inherit_proxy_credentials():
    tools = remote_mcp_toolset(
        RemoteMCPConfig(url="https://gateway.example.com/mcp"), "", [], identity="configured",
    )
    factory = tools.client.transport.httpx_client_factory
    async with factory(follow_redirects=True) as client:
        assert not client.follow_redirects
        assert not client.trust_env
        assert client.headers["accept-encoding"] == "identity"


async def test_mcp_rejects_compressed_responses_before_decoding():
    transport = MCPHTTPTransport(
        RemoteMCPConfig(url="http://127.0.0.1:12345/mcp"), ["http://127.0.0.1:12345"],
    )
    await transport.transport.aclose()
    transport.transport = httpx2.MockTransport(lambda request: httpx2.Response(
        200, headers={"content-encoding": "gzip"}, stream=httpx2.ByteStream(b"untrusted-compressed-data"),
    ))
    async with httpx2.AsyncClient(transport=transport) as client:
        with pytest.raises(httpx2.ReadError, match="uncompressed"):
            await client.get("http://127.0.0.1:12345/mcp")


@pytest.mark.parametrize("stage", ["get_tools", "call_tool"])
@pytest.mark.parametrize("error,isolated", [
    (httpx2.ConnectError("private endpoint/token"), True),
    (TimeoutError("private timeout"), True),
    (httpx2.ProxyError("egress denied"), False),
    (ExceptionGroup("proxy", [httpx2.ReadError("upstream"), httpx2.ProxyError("denied")]), False),
    (HTTPException(401, "local session expired"), False),
    (ExceptionGroup("private", [httpx2.ReadError("secret"), TimeoutError()]), True),
    (PermissionError("revoked"), False), (HTTPException(403, "revoked"), False),
    (ValueError("bad configuration"), False), (RuntimeError("bug"), False),
    (asyncio.CancelledError(), False),
    (ExceptionGroup("mixed", [httpx2.ReadError("secret"), PermissionError("revoked")]), False),
])
async def test_optional_mcp_only_isolates_remote_discovery_errors(monkeypatch, stage, error, isolated):
    provider, healthy = FunctionToolset(), FunctionToolset()
    provider.add_function(lambda: "remote", name="remote")
    healthy.add_function(lambda: "healthy", name="healthy")
    failing = AsyncMock(side_effect=error)
    monkeypatch.setattr(provider, stage, failing)
    ctx = context()
    optional = OptionalMCPToolset(provider, "source", "mcp_source", AsyncMock())
    tools = CombinedToolset([optional, healthy]) if isolated else optional
    async with tools:
        if isolated and stage != "call_tool":
            definitions = await tools.get_tools(ctx)
            assert set(definitions) == {"healthy", "mcp_source_connection_unavailable"}
            assert await tools.call_tool("healthy", {}, ctx, definitions["healthy"]) == "healthy"
            status = definitions["mcp_source_connection_unavailable"]
            result = await tools.call_tool(status.tool_def.name, {}, ctx, status)
            assert "private" not in str(status.tool_def) + result and "secret" not in result
            assert "No fresh source result" in result
            await tools.get_tools(ctx)
        else:
            with pytest.raises(type(error)) as caught:
                definitions = await tools.get_tools(ctx)
                await tools.call_tool("remote", {}, ctx, definitions["remote"])
            assert caught.value is error
    failing.assert_awaited_once()


@pytest.mark.parametrize("kind", ["mcp", "github", "slack", "linear", "notion"])
async def test_mcp_recorded_status_does_not_probe_and_recovery_keeps_policy(monkeypatch, kind):
    security = Security(Fernet.generate_key())
    grant = Grant("abcdefgh-source", kind, 1, security.seal("test"), read_only=False, policy={
        "allowed_tools": ["read", "write"], "mcp": {"url": "https://example.com/mcp"} if kind == "mcp" else None,
    })
    factory_path = "moyai.mcp_remote.remote_mcp_toolset"
    if kind != "mcp":
        factory_path = f"pydantic_ai_harness.{kind}._capability.MCPToolset"
    ctx, authorize = context(grants=[grant]), AsyncMock()
    monkeypatch.setattr("moyai.runtime.current", lambda: SimpleNamespace(
        database=SimpleNamespace(authorize_scope=authorize),
        settings=SimpleNamespace(mcp_allowed_origins=[]),
    ))
    provider = remote_mcp_toolset(
        RemoteMCPConfig(url="https://example.com/mcp"), "", [], identity="remote",
    )
    # Keep the installed MCP/FastMCP startup and exception wrapping real.
    requests = []

    async def offline(request):
        requests.append(request)
        raise httpx2.ConnectError("private endpoint/token", request=request)

    provider.client.transport.httpx_client_factory = lambda **kwargs: httpx2.AsyncClient(
        transport=httpx2.MockTransport(offline),
    )
    factory = Mock(side_effect=AssertionError("Recorded status must not construct MCP"))
    monkeypatch.setattr(factory_path, lambda *args, **kwargs: provider)
    source = connection_tools(security).get_toolset()
    tools = await source.for_run(ctx)
    async with tools:
        tools = await tools.for_run_step(ctx)
        definitions = await tools.get_tools(ctx)
    status = definitions[f"{kind}_abcdefgh_connection_unavailable"]
    assert status.tool_def.kind == "function" and not status.tool_def.defer_loading
    assert len(requests) == 1
    monkeypatch.setattr(factory_path, factory)
    tools = await (connection_tools(security).get_toolset() if kind == "mcp" else source).for_run(ctx)
    async with tools:
        tools = await tools.for_run_step(ctx)
        assert "did not retry" in await tools.call_tool(status.tool_def.name, {}, ctx, status)
        authorize.side_effect = PermissionError("revoked")
        with pytest.raises(PermissionError, match="revoked"):
            await tools.call_tool(status.tool_def.name, {}, ctx, status)
        with pytest.raises(PermissionError, match="revoked"):
            await tools.get_tools(ctx)
    factory.assert_not_called()
    authorize.side_effect = None
    recovered = FunctionToolset()
    recovered.add_function(lambda: "fresh", name="read", metadata={"annotations": {"readOnlyHint": True}})
    recovered.add_function(lambda: "saved", name="write")
    recovered.add_function(lambda: "hidden", name="excluded")
    monkeypatch.setattr(factory_path, lambda *args, **kwargs: recovered)
    ctx = replace(ctx, deps=replace(ctx.deps, turn_id="recovered"))
    tools = await source.for_run(ctx)
    async with tools:
        tools = await tools.for_run_step(ctx)
        definitions = await tools.get_tools(ctx)
        assert set(definitions) == {f"{kind}_abcdefgh_read", f"{kind}_abcdefgh_write"}
        write = definitions[f"{kind}_abcdefgh_write"]
        with pytest.raises(ApprovalRequired):
            await tools.call_tool(write.tool_def.name, {}, ctx, write)
        assert await tools.call_tool(write.tool_def.name, {}, replace(ctx, tool_call_approved=True), write) == "saved"
        assert await tools.call_tool(f"{kind}_abcdefgh_read", {}, ctx, definitions[f"{kind}_abcdefgh_read"]) == "fresh"
        authorize.side_effect = [None, PermissionError("revoked after dispatch")]
        with pytest.raises(PermissionError, match="revoked after dispatch"):
            await tools.call_tool(f"{kind}_abcdefgh_read", {}, ctx, definitions[f"{kind}_abcdefgh_read"])

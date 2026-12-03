"""A missing optional source must not erase local tools or expand provider authority."""

import asyncio
import json
import socket
from dataclasses import replace
from types import SimpleNamespace

import httpx2
import pytest
from cryptography.fernet import Fernet
from fastapi import HTTPException
from pydantic_ai import RunContext, RunUsage
from pydantic_ai.exceptions import ToolFailed
from pydantic_ai.models.test import TestModel
from pydantic_ai.toolsets import CombinedToolset, FunctionToolset

from moyai.connection_availability import AvailableConnectionToolset, DiscoveryBudget
from moyai.connections import connection_tools
from moyai.contracts import Grant, RunScope
from moyai.mcp_remote import RemoteMCPConfig, remote_mcp_toolset, unavailable_mcp_tools
from moyai.security import Security


def context(grants=()):
    return RunContext(
        deps=RunScope("session", "turn", "actor", "model", list(grants)),
        model=TestModel(), usage=RunUsage(),
    )


async def authorized():
    pass


def guard(tools):
    return AvailableConnectionToolset(tools, "source", "mcp_source", authorized, DiscoveryBudget())


async def test_closed_socket_preserves_healthy_and_local_tools():
    # A bound, non-listening socket deterministically refuses real SDK connections.
    with socket.socket() as refused:
        refused.bind(("127.0.0.1", 0))
        origin = f"http://127.0.0.1:{refused.getsockname()[1]}"
        offline = guard(remote_mcp_toolset(
            RemoteMCPConfig(url=f"{origin}/mcp"), "", [origin], identity="offline",
        ))
        healthy = FunctionToolset()
        healthy.add_function(lambda: "fresh healthy evidence", name="other_source")
        local = FunctionToolset()
        local.add_function(lambda: "saved historical evidence", name="memory_read")
        ctx = context()
        async with CombinedToolset([offline, guard(healthy), local]) as tools:
            available = await tools.get_tools(ctx)
            assert set(available) == {"mcp_source_connection_unavailable", "other_source", "memory_read"}
            assert await tools.call_tool("other_source", {}, ctx, available["other_source"]) == "fresh healthy evidence"
            assert await tools.call_tool("memory_read", {}, ctx, available["memory_read"]) == "saved historical evidence"
            status = available["mcp_source_connection_unavailable"]
            assert not status.tool_def.defer_loading
            result = await tools.call_tool(status.tool_def.name, {}, ctx, status)
            assert "historical" in result["instruction"]
        assert offline.unavailable is not None


@pytest.mark.parametrize("stage", ["enter", "list", "call"])
@pytest.mark.parametrize("error", [
    PermissionError("revoked"),
    HTTPException(403, "revoked"),
    asyncio.CancelledError(),
    ValueError("invalid schema"),
    RuntimeError("programming bug"),
    ExceptionGroup("mixed", [httpx2.ConnectError("offline"), PermissionError("revoked")]),
    BaseExceptionGroup("cancelled", [httpx2.ConnectError("offline"), asyncio.CancelledError()]),
])
async def test_authority_cancellation_and_programming_errors_propagate(stage, error):
    class Provider(FunctionToolset):
        async def __aenter__(self):
            if stage == "enter":
                raise error
            return await super().__aenter__()

        async def get_tools(self, ctx):
            if stage == "list":
                raise error
            return await super().get_tools(ctx)

        async def call_tool(self, *args):
            raise error

    provider = Provider()
    provider.add_function(lambda: "unreachable", name="read")
    with pytest.raises(type(error)) as caught:
        async with guard(provider) as tools:
            available = await tools.get_tools(context())
            await tools.call_tool("read", {}, context(), available["read"])
    assert caught.value is error


@pytest.mark.parametrize("stage", ["enter", "list", "call"])
@pytest.mark.parametrize("error", [
    TimeoutError("secret in upstream timeout"),
    httpx2.ReadError("secret in upstream body"),
    httpx2.HTTPStatusError(
        "secret in upstream authentication failure",
        request=httpx2.Request("POST", "https://private.example/mcp"),
        response=httpx2.Response(401),
    ),
    ExceptionGroup("private message", [httpx2.ConnectError("secret"), TimeoutError("secret")]),
])
async def test_availability_errors_are_sanitized_and_never_retried(stage, error):
    calls, exits = [], []

    class Provider(FunctionToolset):
        async def __aenter__(self):
            if stage == "enter":
                calls.append("enter")
                raise error
            return await super().__aenter__()

        async def __aexit__(self, *args):
            exits.append(True)
            return await super().__aexit__(*args)

        async def get_tools(self, ctx):
            if stage == "list":
                calls.append("list")
                raise error
            return await super().get_tools(ctx)

        async def call_tool(self, *args):
            calls.append("call")
            raise error

    provider = Provider()
    provider.add_function(lambda: None, name="write")
    async with guard(provider) as tools:
        available = await tools.get_tools(context())
        if stage == "call":
            with pytest.raises(ToolFailed) as caught:
                await tools.call_tool("write", {}, context(), available["write"])
            assert json.loads(str(caught.value))["outcome"] == "unknown"
            assert "secret" not in str(caught.value)
        else:
            status = available["mcp_source_connection_unavailable"]
            assert "secret" not in status.tool_def.description
            result = await tools.call_tool(status.tool_def.name, {}, context(), status)
            assert "secret" not in json.dumps(result) and "private.example" not in json.dumps(result)
            await tools.get_tools(context())
    assert calls == [stage]
    assert bool(exits) is (stage != "enter")


async def test_catalog_status_reconstructs_without_probe_rechecks_authority_and_recovers(monkeypatch):
    security = Security(Fernet.generate_key())
    grant = Grant("abcdefgh-source", "mcp", 1, security.seal("test-only"), policy={
        "allowed_tools": ["read"], "require_approval": True, "mcp": {"url": "https://example.com/mcp"},
    })
    ctx = context([grant])
    available, revoked = False, False
    probes, sends = [], []

    async def authorize(scope):
        if revoked:
            raise PermissionError("revoked")

    monkeypatch.setattr("moyai.runtime.current", lambda: SimpleNamespace(
        database=SimpleNamespace(authorize_scope=authorize),
        settings=SimpleNamespace(mcp_allowed_origins=[]),
    ))

    class Provider(FunctionToolset):
        async def __aenter__(self):
            probes.append(True)
            if not available:
                raise httpx2.ConnectError("secret endpoint detail")
            return await super().__aenter__()

    def provider(*args, **kwargs):
        tools = Provider()

        @tools.tool_plain(metadata={"annotations": {"readOnlyHint": True}})
        async def read() -> str:
            sends.append(True)
            return "fresh evidence"

        tools.add_function(lambda: None, name="write")
        # Server-provided metadata cannot forge our top-level status marker.
        tools.add_function(lambda: None, name="connection_unavailable",
                           metadata={"meta": {"moyai_mcp_unavailable": grant.id}})
        return tools

    monkeypatch.setattr("moyai.mcp_remote.remote_mcp_toolset", provider)
    source = connection_tools(security).get_toolset()

    async def discover(current):
        tools = await source.for_run(current)
        await tools.__aenter__()
        await tools.for_run_step(current)
        return tools, await tools.get_tools(current)

    tools, definitions = await discover(ctx)
    await tools.__aexit__(None, None, None)
    status_name = "mcp_abcdefgh_connection_unavailable"
    assert set(definitions) == {status_name}  # Host status survives the provider allowlist.
    status = definitions[status_name]
    assert status.tool_def.kind == "function" and not status.tool_def.defer_loading
    for _ in range(2):
        tools, definitions = await discover(ctx)
        result = await tools.call_tool(status_name, {}, ctx, definitions[status_name])
        assert "No fresh source result" in result["instruction"]
        await tools.__aexit__(None, None, None)
    assert len(probes) == 1 and sends == []

    tools, definitions = await discover(ctx)
    revoked = True
    with pytest.raises(PermissionError, match="revoked"):
        await tools.call_tool(status_name, {}, ctx, definitions[status_name])
    await tools.__aexit__(None, None, None)
    with pytest.raises(PermissionError, match="revoked"):
        await discover(ctx)

    revoked, available = False, True
    next_ctx = replace(ctx, deps=replace(ctx.deps, turn_id="next-turn"))
    tools, definitions = await discover(next_ctx)
    assert set(definitions) == {"mcp_abcdefgh_read"}
    result = await tools.call_tool("mcp_abcdefgh_read", {}, next_ctx, definitions["mcp_abcdefgh_read"])
    await tools.__aexit__(None, None, None)
    # Discovery and execution own separate SDK contexts; status reads never probe.
    assert result == "fresh evidence" and sends == [True] and len(probes) == 3


async def test_recorded_legacy_mcp_status_reconstructs_without_provider_access(monkeypatch):
    security = Security(Fernet.generate_key())
    grant = Grant("abcdefgh-legacy", "mcp", 1, security.seal("test-only"), policy={
        "mcp": {"url": "https://example.com/mcp"},
    })
    ctx = context([grant])
    checks = []

    async def authorize(scope):
        checks.append(scope.turn_id)

    def no_provider(*args, **kwargs):
        pytest.fail("Reconstructing an old recorded status must not reconnect.")

    monkeypatch.setattr("moyai.runtime.current", lambda: SimpleNamespace(
        database=SimpleNamespace(authorize_scope=authorize),
    ))
    monkeypatch.setattr("moyai.mcp_remote.remote_mcp_toolset", no_provider)
    legacy = unavailable_mcp_tools(grant.id, "mcp_abcdefgh", authorized)
    name = "mcp_abcdefgh_connection_unavailable"
    recorded = (await legacy.get_tools(ctx))[name].tool_def
    assert recorded.metadata["moyai_mcp_unavailable"] == grant.id
    source = connection_tools(security).get_toolset()
    tools = await source.for_run(ctx)
    async with tools:
        await tools.for_run_step(ctx)
        restored = await tools.get_tool_for_tool_def(recorded, ctx)
        assert restored.tool_def == recorded
        result = await tools.call_tool(name, {}, ctx, restored)
    assert "No fresh source result" in result
    assert checks

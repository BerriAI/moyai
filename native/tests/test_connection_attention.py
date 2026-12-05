"""Disposable PostgreSQL lifecycle/dispatch tests; external providers are substituted."""

from __future__ import annotations

import json
import os
from contextlib import asynccontextmanager
from types import SimpleNamespace
from uuid import uuid4

import pytest
import test_google_attention as enrollment
from mcp.types import Tool as MCPTool
from mcp.types import ToolAnnotations
from sqlalchemy import text

from moyai import connection_attention_discovery
from moyai.contracts import NewMessage, NewSession
from moyai.gateway_config import GatewayCapability, GatewayDiscovery

pytestmark = pytest.mark.skipif(not os.getenv("MOYAI_TEST_POSTGRES"), reason="Disposable local PostgreSQL required.")
admitted_product = enrollment.admitted_product
automations = enrollment.automations
canonical_connections = enrollment.canonical_connections
google = enrollment.google


@pytest.fixture
def remote_reads(connected, monkeypatch):
    state = SimpleNamespace(reads=["read_item", "read_other"], failure=False, during=None, calls=0)

    async def list_tools():
        state.calls += 1
        # A real competing source writer must acquire the fence while discovery
        # is in progress: neither CRUD nor toggle may hold it over provider I/O.
        async with connected.product.source.begin() as db:
            await db.execute(text("SET LOCAL lock_timeout='500ms'"))
            await db.execute(text("SELECT pg_advisory_xact_lock(726941,'moyai'::regnamespace::oid::int)"))
        if state.during is not None:
            await state.during()
        if state.failure:
            raise RuntimeError("provider exception with synthetic-private-token")
        return [
            *(MCPTool(name=name, inputSchema={"type": "object"}, annotations=ToolAnnotations(readOnlyHint=True))
              for name in state.reads),
            MCPTool(name="write_item", inputSchema={"type": "object"}, annotations=ToolAnnotations(readOnlyHint=False)),
            MCPTool(name="unknown", inputSchema={"type": "object"}),
        ]

    @asynccontextmanager
    async def remote(*_args, **_kwargs):
        yield SimpleNamespace(list_tools=list_tools)

    monkeypatch.setattr(connection_attention_discovery, "remote_mcp_toolset", remote)

    async def gateway_discovery(_self):
        return GatewayDiscovery(
            mcp=GatewayCapability(status="ready", count=len(state.reads) + 2),
            skills=GatewayCapability(status="disabled"),
        )

    monkeypatch.setattr("moyai.gateway.GatewayClient.discover", gateway_discovery)
    return state


def native_input(kind, **policy):
    return {
        "kind": kind, "name": "Synthetic personal account", "credential": "synthetic-private-token",
        "read_only": False, "enabled": True, "shared": False,
        "policy": {
            "use_proactively": True, "require_approval": True,
            **({"mcp": {"url": "https://mcp.example.test/tools"}} if kind == "mcp" else
               {"gateway": {"url": "https://gateway.example.test", "skills": False, "mcp": True}}),
            **policy,
        },
    }


async def native_connect(ctx, kind, **policy):
    response = await ctx.client.post("/api/connections", json=native_input(kind, **policy))
    assert response.status_code == 200, response.text
    assert "synthetic-private-token" not in response.text
    return response.json()


async def ordinary_scope(ctx, identity):
    session = await ctx.product.database.create_session(ctx.product.actor, NewSession(visibility="private"))
    turn = await ctx.product.database.admission.submit(ctx.product.actor, session.id, NewMessage(
        prompt="An ordinary explicitly approved action", request_key=uuid4().hex, connections=[identity],
    ))
    await ctx.product.database.claim_batch(20)
    return (await ctx.product.database.admission.prepare(turn.id)).scope


async def personal_slack(ctx, *, epoch="first"):
    from app.connection_authority import new_credentials

    encrypted = ctx.product.adapter.legacy_security.encrypt(json.dumps(new_credentials({
        "access_token": f"synthetic-personal-slack-{epoch}", "user_id": "USYNTHETIC", "team_id": "TSYNTHETIC",
    })))
    async with ctx.product.source.begin() as db:
        await db.execute(text(
            "INSERT INTO moyai.personal_slack_grants(owner_id,encrypted,revision) VALUES (:owner,:encrypted,:revision) "
            "ON CONFLICT(owner_id) DO UPDATE SET encrypted=excluded.encrypted,revision=excluded.revision"
        ), {"owner": ctx.product.user_id, "encrypted": encrypted, "revision": epoch})
    async with ctx.product.database.sessions() as db:
        grants = await ctx.product.database.resolve_grants(db, ctx.product.user_id, ["slack"])
    return next(grant for grant in grants if (grant.policy.get("product") or {}).get("personal_owner"))

"""Gateway contract and authority tests; real-app proof is recorded separately."""

import io
import zipfile
from typing import Any

import httpx2
import pytest
from fastapi import HTTPException
from test_native_settings import client_for
from test_product_skill_catalog import product as product  # noqa: PLC0414
from test_product_skill_catalog import skill_product as skill_product  # noqa: PLC0414

from moyai.contracts import NewMessage, NewSession, PreparedTurn
from moyai.gateway import GatewayClient, gateway_client, unpack_skill
from moyai.gateway_config import (
    GatewayCapability,
    GatewayConfig,
    GatewayDiscovery,
    GatewaySkill,
)
from moyai.models import User
from moyai.runtime import Runtime


def discovery(**kwargs):
    return GatewayDiscovery(
        skills=GatewayCapability(status="ready", count=1),
        mcp=GatewayCapability(status="unavailable"),
        skill_catalog=[GatewaySkill(name="incident-review", description="Review an incident", version="1.0.0")],
        **kwargs,
    )


async def connect(runtime, actor, monkeypatch, *, shared=False, read_only=True, allowed_tools=None, require_approval=True):
    async def discover():
        return discovery()

    def client(*args, **kwargs):
        instance = GatewayClient(*args, **kwargs)
        monkeypatch.setattr(instance, "discover", discover)
        return instance

    monkeypatch.setattr("moyai.gateway.GatewayClient", client)
    async with client_for(runtime, actor) as client:
        result = await client.post("/api/connections", json={
            "name": "Engineering gateway", "kind": "litellm", "credential": "test-gateway-key",
            "shared": shared, "read_only": read_only,
            "policy": {"gateway": {"url": "https://gateway.example.com/prefix/v1"},
                       "allowed_tools": allowed_tools, "require_approval": require_approval},
        })
        assert result.status_code == 200, result.text
        return result.json()


@pytest.mark.parametrize(("url", "root"), [
    ("https://gateway.example.com", "https://gateway.example.com"),
    ("https://gateway.example.com/v1/", "https://gateway.example.com"),
    ("https://gateway.example.com/prefix/v1", "https://gateway.example.com/prefix"),
])
def test_normalizes_one_gateway_root_without_losing_prefix(url, root):
    assert GatewayConfig(url=url).url == root


async def test_discovery_is_independent_and_only_reads_metadata(monkeypatch):
    calls = []
    async def request(self, method, path, **kwargs):
        calls.append((method, path))
        req = httpx2.Request(method, self.config.url + path)
        raise httpx2.HTTPStatusError("private provider error", request=req, response=httpx2.Response(403, request=req))
    monkeypatch.setattr(GatewayClient, "request", request)
    result = await GatewayClient(GatewayConfig(url="https://example.com", mcp=False), "secret", []).discover()
    assert result.skills.status == "unauthorized" and result.skill_catalog == []
    assert result.mcp.status == "disabled"
    assert calls == [("GET", "/skill-hub/skills")]
    assert "secret" not in result.model_dump_json()


@pytest.mark.parametrize("files", [
    {"../SKILL.md": "bad"}, {"SKILL.md": "ok", "/etc/passwd": "bad"},
    {"SKILL.md": "ok", "references/../../bad": "bad"}, {"README.md": "missing"},
    {"SKILL.md": "x" * 450_001}, {"SKILL.md": b"\xff"},
])
def test_archives_are_bounded_and_cannot_escape(files):
    content = io.BytesIO()
    with zipfile.ZipFile(content, "w") as archive:
        for path, value in files.items():
            archive.writestr(path, value)
    with pytest.raises(HTTPException):
        unpack_skill(content.getvalue())


async def gateway_turn(runtime: Runtime, actor: User, connection_id: str, *, prompt: str = "Inspect the hub.") -> PreparedTurn:
    session = await runtime.database.create_session(actor, NewSession(visibility="private"))
    turn = await runtime.admission.submit(actor, session.id, NewMessage(
        prompt=prompt, request_key="gateway-regression", connections=[connection_id],
    ))
    await runtime.database.claim_next()
    return await runtime.admission.prepare(turn.id)


def stub_gateway_client(monkeypatch: pytest.MonkeyPatch, **methods: Any) -> None:
    def client(*args: Any, **kwargs: Any) -> GatewayClient:
        instance = gateway_client(*args, **kwargs)
        for name, method in methods.items():
            monkeypatch.setattr(instance, name, method)
        return instance

    monkeypatch.setattr("moyai.gateway.gateway_client", client)
    monkeypatch.setattr("moyai.gateway_tools.gateway_client", client)


@pytest.mark.parametrize(("case", "requests", "count"), [
    ("complete", 10, 1000), ("overflow", 10, 0), ("repeated-offset", 1, 0),
    ("duplicate-name", 2, 0), ("oversized-page", 1, 0),
])
async def test_discovery_bounds_pagination_and_never_releases_partial_catalogs(
    monkeypatch: pytest.MonkeyPatch, case: str, requests: int, count: int,
) -> None:
    client = GatewayClient(GatewayConfig(url="https://gateway.example.com", mcp=False), "synthetic-key", [])
    offsets: list[int] = []

    async def request(method: str, path: str, **kwargs: Any) -> httpx2.Response:
        assert (method, path) == ("GET", "/skill-hub/skills")
        params = kwargs["params"]
        assert params["limit"] == 100 and params["query"] == ""
        offset = params["offset"]
        offsets.append(offset)
        size = 101 if case == "oversized-page" else 100
        start = 0 if case == "duplicate-name" else offset
        next_offset = offset + 100
        if (case == "complete" and offset == 900) or (case == "duplicate-name" and offset):
            next_offset = None
        elif case == "repeated-offset":
            next_offset = offset
        return httpx2.Response(200, json={
            "skills": [{"name": f"skill-{start + index}", "description": None} for index in range(size)],
            "next_offset": next_offset,
        }, request=httpx2.Request(method, client.config.url + path))

    monkeypatch.setattr(client, "request", request)
    result = await client.discover()
    assert len(offsets) == requests
    assert result.skills.status == ("ready" if count else "error")
    assert result.skills.count == len(result.skill_catalog) == count
    assert result.mcp.status == "disabled"
    if count:
        assert result.skill_catalog[-1].name == "skill-999"
        assert all(skill.description == "" for skill in result.skill_catalog)

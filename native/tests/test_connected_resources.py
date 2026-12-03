"""Resource adapter invariants; synthetic responses are unit evidence only."""

from dataclasses import replace
from types import SimpleNamespace
from uuid import uuid4

import httpx2 as httpx
import pytest
from fastapi import HTTPException

from moyai.connected_apps.contracts import Binding
from moyai.connected_apps.resources import GatewayResources, MCPDefinition, ResourceExecution
from moyai.effects import EffectReceipts
from moyai.preferences.general_preferences import (
    general_preferences,
    instruction_owner,
    save_scoped_preferences,
    scoped_preferences,
)
from moyai.private_instructions import preferences_for_user
from moyai.product_grant import ProductGrant


async def test_gateway_agent_operations_visible_and_mcp_catalog_deferred(runtime, active):
    from pydantic_ai import RunContext
    from pydantic_ai.models.test import TestModel
    from pydantic_ai.toolsets import AbstractToolset
    from pydantic_ai.usage import RunUsage

    from moyai.connected_apps.tools import capability

    _, _, prepared = active
    item = MCPDefinition(server_id="server", name="read", input_schema={"type": "object"}, read_only=True)

    async def catalog(operation, payload, *, grant):
        assert operation == "catalog" and payload == {}
        return {"tools": [item.model_dump()], "agents": [], "notices": []}

    runtime.database.connected = SimpleNamespace(call=catalog)
    tools = capability(runtime.database).get_toolset()
    assert isinstance(tools, AbstractToolset)
    ctx = RunContext(deps=prepared.scope, model=TestModel(), usage=RunUsage())
    tools = await tools.for_run(ctx)
    async with tools:
        tools = await tools.for_run_step(ctx)
        definitions = await tools.get_tools(ctx)
    assert definitions[item.tool_name].tool_def.defer_loading is True
    for name in ("gateway_agents_list", "gateway_agent_describe", "gateway_agent_send"):
        assert definitions[name].tool_def.defer_loading is not True
    assert definitions["gateway_agent_send"].tool_def.kind == "unapproved"
    assert definitions["gateway_agents_list"].tool_def.kind != "unapproved"


async def test_gateway_effect_reservation_allows_only_one_physical_attempt(runtime, active, monkeypatch):
    _, _, prepared = active
    binding = Binding(session_id=uuid4(), grant_id=uuid4(), context_id="a" * 64, revision=1)
    scope = replace(prepared.scope, product_grant=ProductGrant(prepared.scope.actor_id, "authority", binding))
    tool = MCPDefinition(server_id="server", name="write", input_schema={"type": "object"}, read_only=False)
    resources = GatewayResources(SimpleNamespace(runtime=runtime))
    sent = []

    async def tools(_binding):
        return [tool]

    async def request(_binding, method, path, **kwargs):
        assert kwargs["scope"] == scope
        sent.append((method, path, kwargs["body"]))
        # A lost reply must leave the permanent dispatch reservation intact.
        raise httpx.ReadError("Synthetic lost acknowledgement")

    monkeypatch.setattr(resources, "tools", tools)
    monkeypatch.setattr(resources, "request", request)
    call = ResourceExecution(
        scope=scope, tool_name=tool.tool_name, effect_id="e" * 64,
        arguments={"value": "test"}, definition=tool.fingerprint,
    )
    with pytest.raises(HTTPException) as absent:
        await resources.execute(call)
    assert absent.value.status_code == 409 and sent == []
    await EffectReceipts(runtime.database).reserve(scope, call.effect_id, tool.tool_name, call.arguments)
    with pytest.raises(httpx.ReadError):
        await resources.execute(call)
    with pytest.raises(HTTPException) as repeated:
        await resources.execute(call)
    assert repeated.value.status_code == 409 and len(sent) == 1


async def test_failed_gateway_read_does_not_leave_an_uncertain_write_receipt(runtime, active, monkeypatch):
    from pydantic_ai.tools import ToolDefinition
    from sqlalchemy import select

    from moyai.connected_apps.protocol import GatewayUnavailable
    from moyai.effects import requires_receipt
    from moyai.models import Effect

    _, _, prepared = active
    binding = Binding(session_id=uuid4(), grant_id=uuid4(), context_id="a" * 64, revision=1)
    scope = replace(prepared.scope, product_grant=ProductGrant(prepared.scope.actor_id, "authority", binding))
    read = MCPDefinition(server_id="server", name="read", input_schema={"type": "object"}, read_only=True)
    write = MCPDefinition(server_id="server", name="write", input_schema={"type": "object"}, read_only=False)
    resources = GatewayResources(SimpleNamespace(runtime=runtime))

    async def tools(_binding):
        return [read, write]

    async def request(_binding, method, path, **kwargs):
        assert kwargs["scope"] == scope
        return httpx.Response(200, json={"isError": kwargs["body"]["name"] == "read", "content": []})

    monkeypatch.setattr(resources, "tools", tools)
    monkeypatch.setattr(resources, "request", request)
    assert not requires_receipt(ToolDefinition(
        name=read.tool_name, metadata={"annotations": {"readOnlyHint": True}},
    ))
    assert requires_receipt(ToolDefinition(name=write.tool_name))
    read_call = ResourceExecution(
        scope=scope, tool_name=read.tool_name, effect_id="c" * 64,
        arguments={"path": "missing"}, definition=read.fingerprint,
    )
    with pytest.raises(GatewayUnavailable):
        await resources.execute(read_call)
    async with runtime.database.sessions() as db:
        assert await db.scalar(select(Effect.id).where(Effect.session_id == scope.session_id)) is None
    write_call = ResourceExecution(
        scope=scope, tool_name=write.tool_name, effect_id="d" * 64,
        arguments={"path": "new"}, definition=write.fingerprint,
    )
    await EffectReceipts(runtime.database).reserve(scope, write_call.effect_id, write_call.tool_name, write_call.arguments)
    assert await resources.execute(write_call) == {"response": {"isError": False, "content": []}}


async def test_changed_tool_definition_cannot_reuse_an_approval(runtime, active, monkeypatch):
    _, _, prepared = active
    binding = Binding(session_id=uuid4(), grant_id=uuid4(), context_id="b" * 64, revision=1)
    scope = replace(prepared.scope, product_grant=ProductGrant(prepared.scope.actor_id, "authority", binding))
    original = MCPDefinition(server_id="server", name="read", input_schema={"type": "object"}, read_only=True)
    changed = original.model_copy(update={"read_only": False})
    resources = GatewayResources(SimpleNamespace(runtime=runtime))

    async def tools(_binding):
        return [changed]

    monkeypatch.setattr(resources, "tools", tools)
    call = ResourceExecution(
        scope=scope, tool_name=original.tool_name, effect_id="f" * 64,
        arguments={}, definition=original.fingerprint,
    )
    await EffectReceipts(runtime.database).reserve(scope, call.effect_id, call.tool_name, call.arguments)
    with pytest.raises(HTTPException) as denied:
        await resources.execute(call)
    assert denied.value.status_code == 409


async def test_preferences_do_not_follow_a_user_into_another_gateway_context(runtime, actor):
    from moyai.models import User

    first, second = "a" * 64, "b" * 64
    document = {"private_instructions": {
        "revision": 1,
        "sealed": runtime.security.seal({
            "owner_id": instruction_owner(actor.id, first), "text": "Private instructions for team A.",
        }),
    }, "general": {"connection_ids": ["team-a-account"]}}
    raw = save_scoped_preferences("{}", document, first)
    # Copying ciphertext is insufficient to move the protected context.
    copied = save_scoped_preferences(raw, document, second)
    assert general_preferences(
        scoped_preferences(copied, second), security=runtime.security,
        owner_id=instruction_owner(actor.id, second),
    )["personal_instructions"] == ""
    async with runtime.database.sessions.begin() as db:
        (await db.get(User, actor.id)).preferences = raw
    runtime.settings.gateway_connection_mode = "connected"
    binding = Binding(session_id=uuid4(), grant_id=uuid4(), context_id=first, revision=1)
    actor.product_grant = ProductGrant(actor.id, "authority", binding)
    first_view = await preferences_for_user(runtime.database, actor)
    assert first_view.personal_instructions == "Private instructions for team A."
    assert first_view.connection_ids == ["team-a-account"]
    actor.product_grant = ProductGrant(actor.id, "authority", binding.model_copy(update={"context_id": second}))
    second_view = await preferences_for_user(runtime.database, actor)
    assert second_view.personal_instructions == "" and second_view.connection_ids is None

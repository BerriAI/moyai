"""Skills Hub operations share MCP's deferred search, grants and write receipts."""

from __future__ import annotations

import hashlib
import io
import json
import re
import zipfile
from typing import TYPE_CHECKING, Annotated, Any
from uuid import uuid4

import httpx
import httpx2
from fastapi import HTTPException
from pydantic import BaseModel, Field
from pydantic_ai import RunContext, Tool
from pydantic_ai.exceptions import ToolFailed
from pydantic_ai.toolsets import AbstractToolset, CombinedToolset, DynamicToolset, FunctionToolset

from .connection_policy import PROHIBITED_TOOLS, ConnectionPolicy
from .contracts import Grant, RunScope
from .gateway import GatewayClient, gateway_client, unpack_skill
from .mcp_remote import remote_mcp_toolset

if TYPE_CHECKING:
    from .database import Database


class _ServerTool(BaseModel):
    name: str = Field(min_length=1)
    description: str | None = None
    inputSchema: dict[str, Any]
    mcp_info: dict[str, Any] | None = None


class _ToolListing(BaseModel):
    tools: list[_ServerTool]


async def mcp_tool_previews(client: GatewayClient) -> list[tuple[str, str | None, str | None]]:
    """What Settings lists for a Gateway sign-in: the MCP tools the agent is offered, each with its server.

    LiteLLM names a tool's server in `mcp_info`: the `alias` people see, else its `server_name`.
    """
    catalog = _ToolListing.model_validate_json((await client.request("GET", "/mcp-rest/tools/list")).content)
    return [
        (entry.name, entry.description, (info := entry.mcp_info or {}).get("alias") or info.get("server_name"))
        for entry in catalog.tools if entry.name not in PROHIBITED_TOOLS
    ]


def _mcp_tool(client: GatewayClient, definition: _ServerTool) -> Tool[RunScope]:
    server_id = (definition.mcp_info or {}).get("server_id")
    name = definition.name
    # The approved tool identity includes its upstream server even if names collide or change.
    identity = hashlib.sha256(json.dumps([server_id, name]).encode()).hexdigest()[:12]
    label = re.sub(r"[^A-Za-z0-9_-]", "_", name)[:31]

    async def invoke(**arguments: Any) -> Any:
        try:
            response = await client.request("POST", "/mcp-rest/tools/call", json={
                "server_id": server_id, "name": name, "arguments": arguments,
            })
            return response.json()
        except (httpx.HTTPError, httpx2.HTTPError, ValueError):
            raise ToolFailed("The Gateway did not confirm the MCP tool call.") from None

    tool = Tool.from_schema(
        invoke, name=f"mcp_{identity}_{label}", description=definition.description, json_schema=definition.inputSchema,
    )
    tool.requires_approval = True
    return tool


def gateway_toolset(database: Database, scope: RunScope, grant: Grant) -> AbstractToolset[RunScope]:
    policy = ConnectionPolicy.model_validate(grant.policy)
    config, discovery = policy.gateway, policy.gateway_discovery
    if config is None:
        raise PermissionError("This connection has no gateway configuration.")

    async def authorize() -> None:
        await database.authorize_scope(scope)

    client = gateway_client(database, grant, authorize, actor_id=scope.actor_id)
    parts: list[AbstractToolset[RunScope]] = []
    if policy.gateway_login:
        resources: FunctionToolset[RunScope] = FunctionToolset(id=f"gateway_resources_{grant.id}", max_retries=0)

        @resources.tool_plain(metadata={"annotations": {"readOnlyHint": True}})
        async def agents_list() -> list[dict]:
            """List A2A agents visible to the signed-in user and selected team."""
            try:
                agents = (await client.request("GET", "/v1/agents")).json()
                return [{
                    "agent_id": agent["agent_id"], "agent_name": agent["agent_name"],
                    "description": (agent.get("agent_card_params") or {}).get("description") or "",
                } for agent in agents]
            except Exception:  # noqa: BLE001 - provider errors may echo credentials
                raise ToolFailed("Could not list agents for this Gateway login.") from None

        @resources.tool_plain(requires_approval=True)
        async def agent_send(
            agent_id: Annotated[str, Field(pattern=r"^[A-Za-z0-9_-]+$", max_length=255)], message: str,
        ) -> dict:
            """Send approved text to an agent from agents_list. Use its agent_id."""
            try:
                response = await client.request("POST", f"/a2a/{agent_id}/message/send", json={
                    "jsonrpc": "2.0", "id": str(uuid4()), "method": "message/send",
                    "params": {"message": {
                        "messageId": str(uuid4()), "role": "user", "parts": [{"kind": "text", "text": message}],
                    }},
                })
                return response.json()
            except Exception:  # noqa: BLE001 - provider errors may echo credentials
                raise ToolFailed("The Gateway did not confirm delivery to the selected agent.") from None

        parts.append(resources)
    if config.mcp and policy.gateway_login:
        async def mcp_tools(_ctx: RunContext[RunScope]) -> FunctionToolset[RunScope]:
            try:
                response = await client.request("GET", "/mcp-rest/tools/list")
                catalog = _ToolListing.model_validate_json(response.content)
                tools = [_mcp_tool(client, entry) for entry in catalog.tools if entry.name not in PROHIBITED_TOOLS]
            except (httpx.HTTPError, httpx2.HTTPError, ValueError):
                # An unavailable MCP server must leave the other Gateway capabilities usable.
                tools = []
            return FunctionToolset(tools, id=f"gateway_mcp_{grant.id}", max_retries=0)

        parts.append(DynamicToolset(mcp_tools, id=f"gateway_mcp_catalog_{grant.id}"))
    elif config.mcp and discovery and discovery.mcp.status == "ready":
        from pydantic_ai.toolsets.abstract import ToolsetTool
        from pydantic_ai.toolsets.wrapper import WrapperToolset

        from .mcp_remote import remote_discovery_failure

        remote = remote_mcp_toolset(
            config.endpoint_config("/mcp"), client.credential, client.allowed_origins,
            identity=f"gateway_mcp_{grant.id}", authorize=authorize,
        )

        class _OptionalGatewayMCP(WrapperToolset[RunScope]):
            async def get_tools(self, ctx: RunContext[RunScope]) -> dict[str, ToolsetTool[RunScope]]:
                try:
                    return await super().get_tools(ctx)
                except Exception as error:
                    if not remote_discovery_failure(error):
                        raise
                    return {}

        parts.append(_OptionalGatewayMCP(remote))
    if config.skills:
        skills: FunctionToolset[RunScope] = FunctionToolset(id=f"gateway_skills_{grant.id}", max_retries=0)

        @skills.tool(metadata={"annotations": {"readOnlyHint": True}})
        async def skills_search(
            ctx: RunContext[RunScope], query: Annotated[str, Field(max_length=500)] = "",
            offset: Annotated[int, Field(ge=0, le=10000)] = 0,
        ) -> dict:
            """Find Skills Hub metadata. Users invoke skills explicitly through the / picker."""
            try:
                return (await client.skills(query=query, offset=offset)).model_dump()
            except Exception:  # noqa: BLE001 - provider errors may echo credentials
                raise ToolFailed("Could not search the connected Skills Hub.") from None

        @skills.tool(metadata={"annotations": {"readOnlyHint": True}})
        async def skills_pull(ctx: RunContext[RunScope], name: str) -> dict:
            """Read a skill package when the user asks to inspect or copy it.

            This does not activate the skill. To apply its instructions to a task,
            ask the user to select the skill from the / picker.
            """
            try:
                metadata, files = await client.skill(name)
                return {"skill": metadata.model_dump(), "files": files, "invocation": f"/gateway-{grant.id}:{metadata.name}"}
            except HTTPException as error:
                raise ToolFailed(str(error.detail)) from None
            except Exception:  # noqa: BLE001 - provider errors may echo credentials
                raise ToolFailed("Could not download the selected hub skill.") from None

        @skills.tool(metadata={"annotations": {"readOnlyHint": False}}, sequential=True)
        async def skills_upload(
            ctx: RunContext[RunScope],
            name: Annotated[str, Field(pattern=r"^[a-z0-9]+(?:-[a-z0-9]+)*$", max_length=64)],
            description: Annotated[str, Field(min_length=1, max_length=1024)],
            instructions: Annotated[str, Field(min_length=1, max_length=450_000)],
            supporting_files: Annotated[dict[str, str], Field(max_length=99)] | None = None,
            version: Annotated[str, Field(min_length=1, max_length=64)] | None = None,
        ) -> dict:
            """Create and upload a skill only when the user asks to publish it to this hub.

            An admin key may publish publicly; member keys may submit for review.
            Report the returned status. Do not copy private chat content without
            the user's request. Existing skill names are never overwritten.
            """
            if ctx.deps.delegation_generated or ctx.deps.authority.surface != "web":
                raise ToolFailed("Upload skills from a direct web conversation.")
            async with database.sessions() as db:
                if await database.human_origin(db, ctx.deps) is None:
                    raise ToolFailed("Upload skills from a direct web conversation.")
            from .gateway_config import GatewaySkill
            try:
                GatewaySkill(name=name, description=description)
                manifest = f"---\nname: {json.dumps(name)}\ndescription: {json.dumps(description)}\n---\n\n{instructions}"
                files = dict(supporting_files or {})
                if "SKILL.md" in files:
                    raise ValueError()
                files["SKILL.md"] = manifest
                if sum(len(value.encode("utf-8")) for value in files.values()) > 450_000:
                    raise ValueError()
                buffer = io.BytesIO()
                with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
                    for path, text in files.items():
                        archive.writestr(path, text)
                content = buffer.getvalue()
                unpack_skill(content)
                response = await client.request(
                    "POST", "/skill-hub/skills/upload",
                    files={"file": (name + ".zip", content, "application/zip")},
                    data={"version": version} if version else {},
                )
                return response.json()
            except Exception:  # noqa: BLE001 - provider errors may echo credentials
                raise ToolFailed("The hub upload was not confirmed. Check the hub before retrying.") from None

        parts.append(skills)
    return CombinedToolset(parts)

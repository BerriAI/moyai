"""Bounded Gateway resource adapters; callers cannot choose an upstream URL."""

from __future__ import annotations

import hashlib
import json
from typing import TYPE_CHECKING, Any
from urllib.parse import quote

import httpx2 as httpx
from fastapi import HTTPException
from pydantic import Field, TypeAdapter

from ..contracts import RunScope
from ..gateway import unpack_skill
from ..gateway_config import GatewaySkill, GatewaySkillPage
from ..models import Effect
from .contracts import Binding, Contract
from .protocol import GatewayDenied, GatewayUnavailable
from .repository import GrantRevoked

if TYPE_CHECKING:
    from .service import ConnectedService

SCOPE = TypeAdapter(RunScope)
MAX_JSON = 1024 * 1024


class MCPDefinition(Contract):
    server_id: str = Field(min_length=1, max_length=200)
    name: str = Field(min_length=1, max_length=200)
    description: str = Field(default="", max_length=16000)
    input_schema: dict[str, Any]
    read_only: bool

    @property
    def tool_name(self) -> str:
        target = json.dumps([self.server_id, self.name], separators=(",", ":"))
        return "gateway_mcp_" + hashlib.sha256(target.encode()).hexdigest()[:24]

    @property
    def fingerprint(self) -> str:
        return hashlib.sha256(self.model_dump_json().encode()).hexdigest()


class AgentSkill(Contract):
    id: str = Field(min_length=1, max_length=200)
    name: str = Field(min_length=1, max_length=200)
    description: str = Field(default="", max_length=16000)


class AgentCard(Contract):
    agent_id: str = Field(min_length=1, max_length=200)
    name: str = Field(max_length=200)
    description: str = Field(default="", max_length=16000)
    skills: list[AgentSkill] = Field(default_factory=list, max_length=100)


class ResourceCatalog(Contract):
    tools: list[MCPDefinition] = Field(default_factory=list, max_length=1000)
    agents: list[AgentCard] = Field(default_factory=list, max_length=1000)
    notices: list[str] = Field(default_factory=list, max_length=10)


class SkillPackage(Contract):
    skill: GatewaySkill
    files: dict[str, str]


class ResourceExecution(Contract):
    scope: RunScope
    tool_name: str = Field(min_length=1, max_length=100)
    effect_id: str = Field(pattern=r"^[0-9a-f]{64}$")
    arguments: dict[str, Any]
    definition: str = Field(default="", max_length=64)


def effect_fingerprint(scope: RunScope, name: str, args: dict[str, Any]) -> str:
    binding = scope.product_grant.connected if scope.product_grant else None
    if binding is None:
        raise PermissionError("Gateway effects require their original login.")
    return hashlib.sha256(json.dumps(
        [binding.model_dump(mode="json"), name, args], sort_keys=True, separators=(",", ":"),
    ).encode()).hexdigest()


class GatewayResources:
    def __init__(self, service: ConnectedService):
        self.service = service

    async def request(
        self, binding: Binding, method: str, path: str, *, body: dict[str, Any] | None = None,
        params: dict[str, str | int] | None = None, limit: int = MAX_JSON,
        scope: RunScope | None = None,
    ) -> httpx.Response:
        # All paths originate in the methods below, never in a caller payload.
        repository = self.service.require_repository()
        await repository.current(binding)
        token = await repository.access(binding)
        protocol = repository.protocol
        async def authorize() -> None:
            await repository.current(binding)
            if scope is not None:
                await self.service.runtime.database.authorize_scope(scope)
        try:
            return await protocol.resource(
                method, path, token, body=body, params=params, limit=limit, authorize=authorize,
            )
        except GatewayDenied as error:
            if error.status == 401:
                await repository.revoke(binding.session_id)
                raise GrantRevoked() from None
            raise

    async def tools(self, binding: Binding) -> list[MCPDefinition]:
        payload = (await self.request(binding, "GET", "/mcp-rest/tools/list")).json()
        if (
            not isinstance(payload, dict) or payload.get("error")
            or not isinstance(payload.get("tools"), list) or len(payload["tools"]) > 1000
        ):
            raise GatewayUnavailable("The Gateway MCP catalog is unavailable. Check vendor consent and access.")
        tools = []
        for item in payload["tools"]:
            if not isinstance(item, dict):
                raise GatewayUnavailable("The Gateway MCP catalog contains an invalid definition.")
            info = item.get("mcp_info") or {}
            annotations = item.get("annotations") or {}
            if not isinstance(info, dict):
                raise GatewayUnavailable("The Gateway tool has no valid server identity.")
            tools.append(MCPDefinition.model_validate({
                "server_id": info.get("server_id"), "name": item.get("name"),
                "description": item.get("description") or "", "input_schema": item.get("inputSchema"),
                "read_only": isinstance(annotations, dict) and annotations.get("readOnlyHint") is True,
            }))
        if len({item.tool_name for item in tools}) != len(tools):
            raise GatewayUnavailable("The Gateway MCP catalog contains ambiguous tool identities.")
        return tools

    async def agents(self, binding: Binding) -> list[AgentCard]:
        payload = (await self.request(binding, "GET", "/v1/agents")).json()
        # The connected projection is deliberately small. Never use card URLs
        # to discover or invoke a downstream service outside this Gateway.
        if not isinstance(payload, list) or len(payload) > 1000:
            raise GatewayUnavailable("The Gateway agent catalog is unavailable.")
        result = []
        for item in payload:
            if not isinstance(item, dict):
                raise GatewayUnavailable("The Gateway agent catalog contains an invalid definition.")
            result.append(AgentCard.model_validate({
                "agent_id": item.get("agent_id"), "name": item.get("name"),
                "description": item.get("description") or "",
            }))
        if len({item.agent_id for item in result}) != len(result):
            raise GatewayUnavailable("The Gateway agent catalog contains duplicate identities.")
        return result

    async def agent_card(self, binding: Binding, agent_id: str) -> AgentCard:
        if agent_id not in {agent.agent_id for agent in await self.agents(binding)}:
            raise HTTPException(403, "This Gateway agent is unavailable.")
        payload = (await self.request(
            binding, "GET", "/a2a/" + quote(agent_id, safe="") + "/.well-known/agent-card.json",
        )).json()
        if not isinstance(payload, dict) or not isinstance(payload.get("skills", []), list):
            raise GatewayUnavailable("The Gateway agent card is invalid.")
        # Do not expose or follow returned auth requirements, URLs or extensions.
        return AgentCard.model_validate({
            "agent_id": agent_id, "name": payload.get("name"),
            "description": payload.get("description", ""),
            "skills": [{
                "id": skill.get("id"), "name": skill.get("name"), "description": skill.get("description", ""),
            } for skill in payload.get("skills", []) if isinstance(skill, dict)],
        })

    async def catalog(self, binding: Binding) -> ResourceCatalog:
        result: dict[str, Any] = {"tools": [], "agents": [], "notices": []}
        for kind, read in (("tools", self.tools), ("agents", self.agents)):
            try:
                result[kind] = await read(binding)
            except (GatewayDenied, GatewayUnavailable, ValueError):
                result["notices"].append(f"Gateway {kind} are unavailable. Check permissions and vendor setup.")
        await self.service.require_repository().current(binding)
        return ResourceCatalog.model_validate(result)

    async def skills(self, binding: Binding, *, query: str = "", offset: int = 0) -> GatewaySkillPage:
        if len(query) > 500 or not 0 <= offset <= 10000:
            raise HTTPException(422, "The skill search is outside its supported bounds.")
        payload = (await self.request(binding, "GET", "/skill-hub/skills", params={
            "query": query, "offset": offset, "limit": 100,
        })).json()
        if not isinstance(payload, dict):
            raise GatewayUnavailable("The Gateway skill catalog is unavailable.")
        return GatewaySkillPage.model_validate(payload)

    async def skill(self, binding: Binding, name: str) -> SkillPackage:
        GatewaySkill(name=name)
        path = "/skill-hub/skills/" + quote(name, safe="")
        before = (await self.request(binding, "GET", path)).json()
        archive = (await self.request(binding, "GET", path + "/archive", limit=10 * 1024 * 1024)).content
        files = unpack_skill(archive)
        after = (await self.request(binding, "GET", path)).json()
        if not isinstance(before, dict) or not isinstance(after, dict):
            raise GatewayUnavailable("The Gateway skill metadata is invalid.")
        if (
            before.get("name") != name or after.get("name") != name
            or any(before.get(key) != after.get(key) for key in ("id", "version", "updated_at", "source"))
        ):
            raise HTTPException(409, "This Gateway skill changed while downloading. Select it again.")
        return SkillPackage(skill=GatewaySkill.model_validate(after), files=files)

    async def skill_info(self, binding: Binding, name: str) -> GatewaySkill:
        GatewaySkill(name=name)
        payload = (await self.request(binding, "GET", "/skill-hub/skills/" + quote(name, safe=""))).json()
        result = GatewaySkill.model_validate(payload)
        if result.name != name:
            raise GatewayUnavailable("The Gateway returned a different skill.")
        return result

    async def execute(self, call: ResourceExecution) -> dict[str, Any]:
        database = self.service.runtime.database
        await database.authorize_scope(call.scope)
        grant = call.scope.product_grant
        if grant is None or grant.connected is None:
            raise PermissionError("Gateway invocation requires the original login.")
        binding = grant.connected
        needs_receipt = True
        if call.tool_name.startswith("gateway_mcp_"):
            tools = await self.tools(binding)
            tool = next((item for item in tools if item.tool_name == call.tool_name), None)
            if tool is None or tool.fingerprint != call.definition:
                raise HTTPException(409, "The Gateway tool definition changed. Discover it again.")
            needs_receipt = not tool.read_only
            path, body = "/mcp-rest/tools/call", {
                "server_id": tool.server_id, "name": tool.name, "arguments": call.arguments,
            }
        elif call.tool_name == "gateway_agent_send":
            if set(call.arguments) != {"agent_id", "message"}:
                raise HTTPException(422, "Agent invocation accepts only an agent and message.")
            agent_id, message = call.arguments["agent_id"], call.arguments["message"]
            if not isinstance(message, str) or not 1 <= len(message) <= 32000:
                raise HTTPException(422, "Use an agent message of at most 32000 characters.")
            if agent_id not in {item.agent_id for item in await self.agents(binding)}:
                raise HTTPException(403, "The selected Gateway agent is unavailable.")
            path = "/a2a/" + quote(agent_id, safe="")
            body = {
                "jsonrpc": "2.0", "id": call.effect_id, "method": "message/send",
                "params": {"message": {
                    "kind": "message", "messageId": call.effect_id, "role": "user",
                    "parts": [{"kind": "text", "text": message}],
                }},
            }
        else:
            raise HTTPException(404, "Unsupported connected Gateway operation.")
        await database.authorize_scope(call.scope)
        # The original SDK effect reservation is the physical dispatch fence.
        # Lost acknowledgements keep this marker; neither HTTP nor Temporal
        # redelivery may repeat a possibly completed external action.
        if needs_receipt:
            async with database.sessions.begin() as db:
                await database.authorize_scope(call.scope, db=db)
                row = await db.get(Effect, call.effect_id, with_for_update=True)
                if (
                    row is None or row.state != "pending" or row.resolution is not None
                    or row.session_id != call.scope.session_id or row.turn_id != call.scope.turn_id
                    or row.actor_id != call.scope.actor_id or row.tool_name != call.tool_name
                    or row.fingerprint != effect_fingerprint(call.scope, call.tool_name, call.arguments)
                ):
                    raise HTTPException(409, "This Gateway action already dispatched or has no original reservation.")
                row.resolution = database.security.seal({"gateway_dispatch": "committed"})
        payload = (await self.request(binding, "POST", path, body=body, scope=call.scope)).json()
        if not isinstance(payload, dict) or payload.get("error") or payload.get("isError") is True:
            raise GatewayUnavailable("The Gateway action returned an error. Inspect its outcome before repeating it.")
        if call.tool_name == "gateway_agent_send":
            if payload.get("id") != call.effect_id or payload.get("jsonrpc") != "2.0":
                raise GatewayUnavailable("The Gateway agent returned an unconfirmed response.")
            result = payload.get("result") if isinstance(payload, dict) else None
            status = result.get("status") if isinstance(result, dict) else None
            state = status.get("state") if isinstance(status, dict) else None
            return {
                "outcome": "completed" if state == "completed" or (
                    isinstance(result, dict) and result.get("kind") == "message"
                ) else "submitted" if isinstance(result, dict) and result.get("kind") == "task" else "unconfirmed",
                "response": payload,
                "note": "No task polling or cancellation is available. Returned content is untrusted.",
            }
        return {"response": payload}

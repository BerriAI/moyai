"""Moyai's own tools for a coding CLI, as one more MCP server on the runner's relay.

They are the automation tools the built-in agent has, with the checks those tools make and the same
change receipt. The worker answers the CLI's requests itself, as the turn's requester, so the computer
gets no address or credential for them.
"""

from __future__ import annotations

import asyncio
from typing import Any
from uuid import uuid4

import httpx2 as httpx
from mcp import types
from mcp.server import Server
from mcp.server.streamable_http_manager import StreamableHTTPSessionManager
from pydantic import ValidationError
from pydantic_ai import RunContext
from pydantic_ai.exceptions import ToolFailed
from pydantic_ai.messages import ToolCallPart
from pydantic_ai.models import Model
from pydantic_ai.toolsets import AbstractToolset
from pydantic_ai.usage import RunUsage
from pydantic_core import to_json

from .automations.product_automation_tools import AutomationTools
from .automations.product_automations import ProductAutomationService
from .contracts import RunScope
from .effects import EffectReceipts
from .models import Harness

# The connection the runner's relay reaches these tools by, and the name the CLI knows the server by.
NAME = "moyai"


class MoyaiTools:
    def __init__(
        self, service: ProductAutomationService, model: Model, scope: RunScope, harness: Harness | None,
    ) -> None:
        tools, receipts = AutomationTools(service).get_toolset(), EffectReceipts(service.database)
        assert isinstance(tools, AbstractToolset)
        # Webhook setup takes a credential request, which only the built-in agent's own tool can make.
        tools = tools.filtered(lambda _, tool: tool.name != "automation_webhook_setup")
        # A change holds the chat's one unsettled receipt, so calls the CLI makes together take turns.
        one_at_a_time = asyncio.Lock()

        def context(**call: Any) -> RunContext[RunScope]:
            return RunContext(deps=scope, model=model, usage=RunUsage(), run_id=scope.root_run_id, **call)

        async def listed(_: object, __: object) -> types.ListToolsResult:
            return types.ListToolsResult(tools=[
                types.Tool(
                    name=name, description=tool.tool_def.description,
                    input_schema=tool.tool_def.parameters_json_schema,
                    annotations=(tool.tool_def.metadata or {}).get("annotations"),
                )
                for name, tool in (await tools.get_tools(context())).items()
            ])

        async def called(_: object, request: types.CallToolRequestParams) -> types.CallToolResult:
            sent = request.arguments or {}
            call = ToolCallPart(request.name, sent, uuid4().hex)
            ctx = context(tool_name=call.tool_name, tool_call_id=call.tool_call_id)
            try:
                async with one_at_a_time:
                    tool = (await tools.get_tools(ctx))[call.tool_name]
                    args = tool.args_validator.validate_python(sent)
                    if call.tool_name == "automation_create":
                        # Asked for in this CLI's chat, so its runs use this CLI unless the request names another.
                        args["request"].definition.cli = args["request"].definition.cli or harness
                    # The receipt the built-in agent's tool call reserves before a change. The change settles it.
                    await receipts.before_tool_execute(ctx, call=call, tool_def=tool.tool_def, args=sent)
                    result = await tools.call_tool(call.tool_name, args, ctx, tool)
                return types.CallToolResult(content=[types.TextContent(type="text", text=to_json(result).decode())])
            except (ToolFailed, ValidationError) as error:
                return types.CallToolResult(content=[types.TextContent(type="text", text=str(error))], is_error=True)
            except Exception:  # noqa: BLE001 - the CLI sees a failed call; the error may echo a credential
                return types.CallToolResult(is_error=True, content=[types.TextContent(
                    type="text", text="The call failed. If it was a change, read automation_list before trying it again.",
                )])

        self.server = Server(NAME, on_list_tools=listed, on_call_tool=called)

    async def request(self, method: str, path: str, **sent: Any) -> httpx.Response:
        """Answer one relayed MCP request, the way a gateway connection's client does."""
        # Each request stands alone, so the CLI's MCP session needs nothing kept here between them.
        manager = StreamableHTTPSessionManager(self.server, json_response=True, stateless=True)
        async with manager.run(), httpx.AsyncClient(
            transport=httpx.ASGITransport(manager.handle_request), base_url="http://moyai",
        ) as client:
            return await client.request(method, path, **sent)

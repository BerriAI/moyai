"""SDK tools over the typed account-consent and removal domain."""

from pydantic_ai import RunContext, ToolOutput
from pydantic_ai.capabilities import AbstractCapability, durable_operation
from pydantic_ai.exceptions import ModelRetry, ToolFailed
from pydantic_ai.toolsets import FunctionToolset

from .bot_configuration_proposals import eligible
from .bot_connection_contracts import BotConnectionRequest
from .bot_connection_decisions import BotConnectionDecisions
from .bot_contracts import BotConnectionAccess
from .bot_tool_results import BotToolRejection, bot_tool_result
from .contracts import RunScope


class BotConnectionTools(AbstractCapability[RunScope]):
    id = "moyai_bot_connection_decisions"

    def __init__(self, decisions: BotConnectionDecisions):
        self.decisions = decisions
        tools: FunctionToolset[RunScope] = FunctionToolset(id=self.id)

        @tools.tool(metadata={"annotations": {"readOnlyHint": True}})
        async def bot_connection_grants(ctx: RunContext[RunScope]) -> list[BotConnectionAccess]:
            """List existing bot account grants this requester can remove.

            Use exact grant IDs and revisions from this inventory for removal.
            This does not list ungranted personal accounts or credential values.
            """
            result = await self.inventory(ctx.deps, ctx.run_id)
            if isinstance(result, BotToolRejection):
                raise ToolFailed(result.detail)
            return result

        async def request_decision(ctx: RunContext[RunScope], request: BotConnectionRequest) -> str:
            """Request account consent or connection removal and end this SDK step.

            Grant requests name a supported account kind and optionally an exact
            known connection ID, never credentials. Only the original requester
            can consent to their own sign-in. The host may select one matching
            creator account after proving the bot's effective audience is private.
            Consent continues this task with fresh authority after work settles;
            never repeat completed actions or reset the task's limits.
            Removal needs an exact existing grant ID/revision from
            bot_connection_grants and human confirmation. It revokes access
            without continuing work. Do not use a child, tool approval or ordinary
            question for these decisions. Existing Settings remain the place for
            a configurer to replace another giver's grant.
            """
            result = await self.request(ctx.deps, ctx.run_id, request)
            if isinstance(result, BotToolRejection):
                raise ModelRetry(result.detail)
            return result

        self.output = ToolOutput(request_decision, name="bot_connection_request", sequential=True)
        self.tools = tools.with_metadata(temporal=False)

    def get_toolset(self):
        return self.tools

    async def prepare_tools(self, ctx, tool_defs):
        available = eligible(ctx.deps, ctx.run_id) and await self.available(ctx.deps, ctx.run_id)
        return [tool for tool in tool_defs if tool.name != "bot_connection_grants" or available]

    async def prepare_output_tools(self, ctx, tool_defs):
        available = eligible(ctx.deps, ctx.run_id) and await self.available(ctx.deps, ctx.run_id)
        return [tool for tool in tool_defs if tool.name != "bot_connection_request" or available]

    @durable_operation("available")
    async def available(self, scope: RunScope, run_id: str | None) -> bool:
        return await self.decisions.available(scope, run_id)

    @durable_operation("inventory")
    async def inventory(self, scope: RunScope, run_id: str | None) -> list[BotConnectionAccess] | BotToolRejection:
        return await bot_tool_result(
            self.decisions.inventory(scope, run_id), permission_detail="Original requester access changed.",
        )

    @durable_operation("request")
    async def request(
        self, scope: RunScope, run_id: str | None, request: BotConnectionRequest,
    ) -> str | BotToolRejection:
        return await bot_tool_result(
            self.decisions.request(scope, run_id, request), permission_detail="Original requester access changed.",
        )

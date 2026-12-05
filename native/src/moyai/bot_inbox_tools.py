"""Inbox notices use ordinary SDK tools and the bot's admitted authority."""

from fastapi import HTTPException
from pydantic_ai import RunContext
from pydantic_ai.capabilities import AbstractCapability, durable_operation
from pydantic_ai.exceptions import ToolFailed
from pydantic_ai.toolsets import FunctionToolset
from temporalio import workflow

from .bot_inbox import create_notice, notice_scope
from .bot_inbox_contracts import BotNoticeCreated, BotNoticeInput
from .contracts import RunScope
from .database import Database


class BotInboxTools(AbstractCapability[RunScope]):
    id = "moyai_bot_inbox"

    def __init__(self, database: Database):
        self.database = database
        tools: FunctionToolset[RunScope] = FunctionToolset(id=self.id)

        @tools.tool(metadata={"annotations": {"readOnlyHint": False}}, sequential=True)
        async def bot_notify(ctx: RunContext[RunScope], notice: BotNoticeInput) -> BotNoticeCreated:
            """Save a useful report, FYI, or PR review/merge request in the bot's Needs you inbox.

            Include a concise title and evidence-based summary. Everyone who can
            use this bot can read the notice; never include credentials. For PR
            requests, first attach the real PR to this session with attach_link.
            This records a request, never verifies provider status or merges a PR.
            Use ask_user_question and the existing permission tools for decisions
            and approvals: those requests already appear in the inbox.
            Do not notify for routine progress or duplicate the same outcome.
            """
            try:
                return await create_notice(database, ctx.deps, ctx.run_id, ctx.tool_call_id or "", notice)
            except (HTTPException, PermissionError, ValueError) as error:
                raise ToolFailed(str(error.detail) if isinstance(error, HTTPException) else str(error)) from None

        self.tools = tools

    @durable_operation("available")
    async def available(self, scope: RunScope, run_id: str | None) -> bool:
        if not notice_scope(scope, run_id):
            return False
        try:
            async with self.database.sessions.begin() as db:
                await self.database.authorize_scope(scope, db=db)
            return True
        except (HTTPException, PermissionError):
            return False

    async def prepare_tools(self, ctx, tool_defs):
        if workflow.in_workflow() and not workflow.patched("moyai-bot-inbox-v1"):
            return [tool for tool in tool_defs if tool.name != "bot_notify"]
        enabled = await self.available(ctx.deps, ctx.run_id)
        return [tool for tool in tool_defs if enabled or tool.name != "bot_notify"]

    def get_toolset(self) -> FunctionToolset[RunScope]:
        return self.tools

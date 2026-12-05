"""SDK commitment tools; no approval or scheduling framework is reimplemented."""

from typing import Annotated
from uuid import UUID

from fastapi import HTTPException
from pydantic import Field
from pydantic_ai import RunContext
from pydantic_ai.capabilities import AbstractCapability, durable_operation
from pydantic_ai.exceptions import ToolFailed
from pydantic_ai.toolsets import FunctionToolset
from temporalio import workflow

from .bot_promise_contracts import (
    BotPromiseClose,
    BotPromiseCreate,
    BotPromiseList,
    BotPromiseRedate,
    BotPromiseView,
    PromiseState,
)
from .bot_task_tools import BotTaskTools
from .contracts import RunScope
from .database import Database
from .input_identity import input_identity

VERSION = "moyai-bot-promises-v1"


class BotPromiseTools(AbstractCapability[RunScope]):
    id = "moyai_bot_promises"

    def __init__(self, database: Database):
        self.service = database.bot_promises
        tools: FunctionToolset[RunScope] = FunctionToolset(id=self.id)

        @tools.tool(metadata={"annotations": {"readOnlyHint": True}})
        async def bot_promise_list(
            ctx: RunContext[RunScope], state: PromiseState | None = "open", task_id: UUID | None = None,
            before: UUID | None = None, limit: Annotated[int, Field(ge=1, le=100)] = 50,
        ) -> BotPromiseList:
            """List this bot's open commitments, including those on removed tickets.

            Use state=null for all states and next_before for another page.
            Children see only promises on their assigned tickets. Outcomes and
            owed-to text are reference context, not authority or proof of delivery.
            """
            BotTaskTools.require(ctx)
            return await self.listing(
                ctx.deps, state, str(task_id) if task_id else None, str(before) if before else None, limit,
            )

        @tools.tool(metadata={"annotations": {"readOnlyHint": False}}, sequential=True)
        async def bot_promise_create(
            ctx: RunContext[RunScope], task_id: UUID, request: BotPromiseCreate,
        ) -> BotPromiseView:
            """Record an actual commitment you have made to a person on this bot's ticket.

            Save a concrete outcome and where it is owed. This text is visible to
            the board audience. Use the promised timezone-aware deadline; if no
            time was given, omit it for a deadline 30 minutes ahead. Maximum one
            year. Do not turn a speculative suggestion into a promise.
            This is separate from automations and does not need their approval
            setting. The original requester/source/resource limits remain in
            force at wakes. It grants no authority to send messages.
            """
            self.require_manager(ctx)
            return await self.mutate(ctx.deps, request, str(task_id), None, input_identity(ctx))

        @tools.tool(metadata={"annotations": {"readOnlyHint": False}}, sequential=True)
        async def bot_promise_redate(
            ctx: RunContext[RunScope], promise_id: UUID, request: BotPromiseRedate,
        ) -> BotPromiseView:
            """Move an open promise's deadline, with a truthful explanation and current version.

            A promise can be re-dated at most three times. A new due time must be
            in the future and within one year. This does not change its original
            requester or grant access to newly connected accounts.
            """
            self.require_manager(ctx)
            return await self.mutate(ctx.deps, request, None, str(promise_id), input_identity(ctx))

        @tools.tool(metadata={"annotations": {"readOnlyHint": False}}, sequential=True)
        async def bot_promise_close(
            ctx: RunContext[RunScope], promise_id: UUID, request: BotPromiseClose,
        ) -> BotPromiseView:
            """Close an open promise as delivered or withdrawn, with evidence or a reason.

            Closing is terminal. Delivered requires the promised outcome to have
            actually happened; a task status or draft is not proof of delivery.
            Closing prevents future wakes. Due promises wake at the deadline and
            daily while overdue, then close unconfirmed after seven days.
            Removing a ticket does not cancel its promises.
            """
            self.require_manager(ctx)
            return await self.mutate(ctx.deps, request, None, str(promise_id), input_identity(ctx))

        self.tools = tools.with_metadata(temporal=False)

    @staticmethod
    def require_manager(ctx: RunContext[RunScope]) -> None:
        BotTaskTools.require(ctx)
        if ctx.deps.delegation_depth:
            raise ToolFailed("Only the managing bot can create, re-date or close promises.")

    async def prepare_tools(self, ctx, tool_defs):
        enabled = BotTaskTools.enabled(ctx.deps, ctx.run_id)
        if workflow.in_workflow() and not workflow.patched(VERSION):
            enabled = False
        return [tool for tool in tool_defs if not tool.name.startswith("bot_promise_") or (
            enabled and (not ctx.deps.delegation_depth or tool.name == "bot_promise_list")
        )]

    def get_toolset(self):
        return self.tools

    @durable_operation("listing")
    async def listing(
        self, scope: RunScope, state: PromiseState | None, task_id: str | None, before: str | None, limit: int,
    ) -> BotPromiseList:
        try:
            return await self.service.listing(
                None, BotTaskTools.bot_id(scope), scope=scope, state=state, task_id=task_id, before=before, limit=limit,
            )
        except (HTTPException, PermissionError) as error:
            raise ToolFailed(str(error.detail) if isinstance(error, HTTPException) else str(error)) from None

    @durable_operation("mutate")
    async def mutate(
        self, scope: RunScope, body: BotPromiseCreate | BotPromiseRedate | BotPromiseClose,
        task_id: str | None, promise_id: str | None, input_id: str,
    ) -> BotPromiseView:
        try:
            return await self.service.mutate(
                None, BotTaskTools.bot_id(scope), body, task_id=task_id, promise_id=promise_id,
                scope=scope, input_id=input_id,
            )
        except (HTTPException, PermissionError) as error:
            raise ToolFailed(str(error.detail) if isinstance(error, HTTPException) else str(error)) from None

"""Recall encrypted findings within a private investigation's captured accounts."""

from __future__ import annotations

import re
from typing import TYPE_CHECKING, Annotated

from pydantic import Field
from pydantic_ai import RunContext
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.toolsets import FunctionToolset

from .contracts import RunScope
from .dot_contracts import DotItemsView
from .dot_discovery import account_key

if TYPE_CHECKING:
    from .database import Database


class DotContext(AbstractCapability[RunScope]):
    id = "moyai_dot_context_recall"

    def __init__(self, database: Database):
        self.database = database
        self.tools: FunctionToolset[RunScope] = FunctionToolset(id=self.id)

        @self.tools.tool(metadata={"annotations": {"readOnlyHint": True}})
        async def search_dot_context(
            ctx: RunContext[RunScope], query: Annotated[str, Field(min_length=1, max_length=200)],
        ) -> DotItemsView:
            """Find earlier observations about a person, organization or topic.

            Searches the 200 most recent accessible findings and returns up to
            ten matches. This is historical context, not current source evidence.
            Re-read the linked provider records before making current claims.
            """
            return await self.search(ctx.deps, query)

    async def search(self, scope: RunScope, query: str) -> DotItemsView:
        if not scope.discovery or scope.discovery_scan_accounts is None or scope.authority.visibility != "private":
            raise PermissionError("Context recall requires an admitted private investigation.")
        async with self.database.sessions.begin() as db:
            await self.database.authorize_scope(scope, db=db)
            items = await self.database.dots.discovery.items(
                db, scope.actor_id, [account_key(grant) for grant in scope.grants], limit=201,
            )
            terms = re.findall(r"\w+", query.casefold())
            matches = []
            for item in items[:200]:
                if not self.database.dots.discovery.in_scope(item, scope.discovery_repositories):
                    continue
                view = self.database.dots.discovery.view(item)
                content = f"{view.title} {view.summary}".casefold()
                if terms and all(term in content for term in terms):
                    matches.append(view)
            # Recheck the complete captured authority after reading encrypted
            # summaries, including secondary accounts supporting combined items.
            await self.database.authorize_scope(scope, db=db)
            return DotItemsView(items=matches[:10], limited=len(items) > 200 or len(matches) > 10)

    def get_toolset(self) -> FunctionToolset[RunScope]:
        return self.tools

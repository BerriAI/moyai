from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable, Sequence

from pydantic_ai.capabilities import AbstractCapability, durable_operation
from pydantic_ai.tools import RunContext
from temporalio import workflow

from ..contracts import RunScope
from .base import ContextSource

logger = logging.getLogger(__name__)
LOCAL_CONTEXT_VERSION = "moyai-local-session-context-v1"


class SessionContext(AbstractCapability[RunScope]):
    id = "moyai_session_context"

    def __init__(self, sources: Sequence[ContextSource]) -> None:
        self.sources = tuple(sources)

    def get_instructions(self) -> Callable[[RunContext[RunScope]], Awaitable[str]]:
        async def render(ctx: RunContext[RunScope]) -> str:
            if (
                not any(source.uses_provider(ctx.deps) for source in self.sources)
                and (not workflow.in_workflow() or workflow.patched(LOCAL_CONTEXT_VERSION))
            ):
                return await self.render_local_sources(ctx)
            return await self.render_sources(ctx)

        return render

    @durable_operation("render")
    async def render_sources(self, ctx: RunContext[RunScope]) -> str:
        return await self._render(ctx)

    @durable_operation("render_local")
    async def render_local_sources(self, ctx: RunContext[RunScope]) -> str:
        if any(source.uses_provider(ctx.deps) for source in self.sources):
            raise ValueError("Provider context requires tool capacity.")
        return await self._render(ctx)

    async def _render(self, ctx: RunContext[RunScope]) -> str:
        results = await asyncio.gather(
            *(source.render(ctx.deps) for source in self.sources),
            return_exceptions=True,
        )
        rendered = tuple(
            result for result in results
            if isinstance(result, str) and result
        )
        failures = tuple(
            (source.name, result)
            for source, result in zip(self.sources, results, strict=True)
            if isinstance(result, BaseException)
        )
        for name, error in failures:
            if not isinstance(error, Exception):
                raise error
            logger.warning("Session context source %s failed (%s)", name, type(error).__name__)
        return "\n\n".join(rendered)

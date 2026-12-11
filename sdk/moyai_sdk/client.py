"""Claude Agent SDK style front: query() and MoyaiSDKClient."""

from __future__ import annotations

from collections.abc import AsyncIterator
from dataclasses import replace
from types import TracebackType

from . import engine
from .errors import UserError
from .router import Router
from .types import Message, MoyaiAgentOptions, ResultMessage


async def query(*, prompt: str, options: MoyaiAgentOptions | None = None) -> AsyncIterator[Message]:
    """Run one task. Yields messages as they happen; the last one is the ResultMessage."""
    options = options or MoyaiAgentOptions()
    async for message in engine.run(prompt, options, engine.open_router(options.state), options.system_prompt):
        yield message


class MoyaiSDKClient:
    """A conversation, the counterpart of ClaudeSDKClient. The first query is routed; later ones continue
    the same session on the same harness and model."""

    def __init__(self, options: MoyaiAgentOptions | None = None) -> None:
        self.options = options or MoyaiAgentOptions()
        self._router: Router | None = None
        self._prompt: str | None = None
        self._last: ResultMessage | None = None

    @property
    def router(self) -> Router:
        if self._router is None:
            self._router = engine.open_router(self.options.state)
        return self._router

    async def connect(self) -> None:
        _ = self.router

    async def disconnect(self) -> None:
        self._prompt = None

    async def query(self, prompt: str) -> None:
        self._prompt = prompt

    async def receive_response(self) -> AsyncIterator[Message]:
        """Messages for the last query(), ending with its ResultMessage."""
        if self._prompt is None:
            raise UserError("Nothing to receive. Call `await client.query(prompt)` first.")
        prompt, self._prompt = self._prompt, None
        async for message in engine.run(prompt, self._turn_options(), self.router, self.options.system_prompt):
            if isinstance(message, ResultMessage):
                self._last = message
            yield message

    def _turn_options(self) -> MoyaiAgentOptions:
        last = self._last
        if last is None or not last.session_id:
            return self.options
        return replace(self.options, harness=last.harness, model=last.model, effort=last.effort, resume=last.session_id)

    async def __aenter__(self) -> MoyaiSDKClient:
        await self.connect()
        return self

    async def __aexit__(
        self, exc_type: type[BaseException] | None, exc: BaseException | None, traceback: TracebackType | None
    ) -> None:
        await self.disconnect()

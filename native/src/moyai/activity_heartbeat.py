"""Keep slow Temporal activities cancellable while waiting on other services."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, suppress

from temporalio import activity


@asynccontextmanager
async def heartbeating(message: str, *, enabled: bool = True) -> AsyncIterator[None]:
    if not enabled or not activity.in_activity():
        yield
        return

    async def repeat() -> None:
        while True:
            activity.heartbeat(message)
            await asyncio.sleep(10)

    pulse = asyncio.create_task(repeat())
    try:
        yield
    finally:
        pulse.cancel()
        with suppress(asyncio.CancelledError):
            await pulse

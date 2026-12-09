"""Keep slow Temporal activities cancellable while waiting on other services."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, suppress
from datetime import timedelta

from temporalio import activity

# Temporal hands Stop to an activity in its answer to a heartbeat, so a stopped activity runs on until its next
# one. A worker holds heartbeats back by default, 24 seconds apart under a 30 second timeout; the app's workers
# are built to hold them back no longer than this, and an activity that beats here beats this often. The agent
# library's own activities beat every 15 seconds.
BEAT = timedelta(seconds=2)


@asynccontextmanager
async def heartbeating(message: str, *, enabled: bool = True) -> AsyncIterator[None]:
    if not enabled or not activity.in_activity():
        yield
        return

    async def repeat() -> None:
        while True:
            activity.heartbeat(message)
            await asyncio.sleep(BEAT.total_seconds())

    pulse = asyncio.create_task(repeat())
    try:
        yield
    finally:
        pulse.cancel()
        with suppress(asyncio.CancelledError):
            await pulse

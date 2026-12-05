"""Real SDK and Temporal: three persistent children, steering, replay and resume."""

import asyncio
from contextlib import asynccontextmanager, suppress

from moyai.worker import dispatcher


@asynccontextmanager
async def dispatching(runtime):
    task = asyncio.create_task(dispatcher(runtime))
    try:
        yield
    finally:
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task

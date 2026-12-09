"""Real Temporal server and worker: how soon Stop reaches a running activity."""

from __future__ import annotations

import asyncio
from datetime import timedelta

from temporalio import activity, workflow
from temporalio.common import RetryPolicy
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Worker

with workflow.unsafe.imports_passed_through():
    from moyai.activity_heartbeat import BEAT, heartbeating


@workflow.defn
class Turn:
    @workflow.run
    async def run(self) -> None:
        # The heartbeat timeout the app's long activities run under.
        await workflow.execute_activity(
            "work", start_to_close_timeout=timedelta(minutes=1), heartbeat_timeout=timedelta(seconds=30),
            retry_policy=RetryPolicy(maximum_attempts=1),
        )


async def test_stop_reaches_a_running_activity_within_seconds():
    started, stopped = asyncio.Event(), asyncio.Event()

    @activity.defn(name="work")
    async def work() -> None:
        async with heartbeating("Working."):
            started.set()
            try:
                await asyncio.sleep(60)
            finally:
                stopped.set()

    async with await WorkflowEnvironment.start_local() as env, Worker(
        env.client, task_queue="turns", workflows=[Turn], activities=[work], max_heartbeat_throttle_interval=BEAT,
    ):
        handle = await env.client.start_workflow(Turn.run, id="turn", task_queue="turns")
        await asyncio.wait_for(started.wait(), 10)
        await handle.cancel()
        await asyncio.wait_for(stopped.wait(), 3 * BEAT.total_seconds())

"""Temporal timers and signals, with SQL outbox intent and occurrence receipts."""

from __future__ import annotations

from datetime import datetime, timedelta
from typing import TYPE_CHECKING

from sqlalchemy import select, update
from temporalio import activity, workflow
from temporalio.common import RetryPolicy, WorkflowIDReusePolicy

from .bot_promise_models import BotPromise

if TYPE_CHECKING:
    from .runtime import Runtime


@activity.defn(name="moyai_bot_promise_step_v1")
async def promise_step(identity: str, at: str) -> dict[str, str | bool | None]:
    from .runtime import current
    return await current().database.bot_promises.wakes.step(identity, datetime.fromisoformat(at))


@workflow.defn(name="MoyaiBotPromiseV1")
class BotPromiseWorkflow:
    def __init__(self):
        self.changes = 0

    @workflow.signal
    def changed(self) -> None:
        self.changes += 1

    @workflow.run
    async def run(self, identity: str) -> str:
        while True:
            observed = self.changes
            result = await workflow.execute_activity(
                promise_step, args=[identity, workflow.now().isoformat()],
                start_to_close_timeout=timedelta(seconds=30),
                retry_policy=RetryPolicy(initial_interval=timedelta(seconds=1), maximum_interval=timedelta(seconds=30)),
            )
            if result["terminal"]:
                return "closed"
            wake_at = result["wake_at"]
            if not isinstance(wake_at, str):
                raise TypeError("An open promise must supply its next deadline.")
            delay = datetime.fromisoformat(wake_at) - workflow.now()
            if delay.total_seconds() > 0:
                try:
                    await workflow.wait_condition(lambda observed=observed: self.changes != observed, timeout=delay)
                except TimeoutError:
                    pass
            if workflow.info().is_continue_as_new_suggested():
                workflow.continue_as_new(identity)


async def dispatch_promises(runtime: Runtime, *, limit: int = 5) -> None:
    """Replayable signal-with-start; a lost acknowledgment retains SQL intent."""
    if runtime.client is None:
        return
    database = runtime.database
    async with database.sessions() as db:
        rows = (await db.execute(select(BotPromise.id, BotPromise.sync_revision).where(
            BotPromise.synced_revision < BotPromise.sync_revision,
        ).order_by(BotPromise.updated_at, BotPromise.id).limit(limit))).all()
    for identity, revision in rows:
        await runtime.client.start_workflow(
            BotPromiseWorkflow.run, identity, id=f"moyai-bot-promise-{identity}",
            task_queue=runtime.settings.temporal_queue,
            start_signal="changed",
            id_reuse_policy=WorkflowIDReusePolicy.ALLOW_DUPLICATE,
        )
        async with database.sessions.begin() as db:
            await db.execute(update(BotPromise).where(
                BotPromise.id == identity, BotPromise.synced_revision < revision,
            ).values(synced_revision=revision))

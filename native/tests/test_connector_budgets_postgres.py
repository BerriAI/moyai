"""Transactional allowance races on disposable PostgreSQL, not provider E2E."""

import asyncio

from test_connector_budgets import state
from test_connector_effects_postgres import prepared
from test_dispatch_capacity import postgres_database

from moyai.connector_budgets import SourceAttempt, SourceBudgetRefused

__all__ = ["postgres_database"]


async def test_concurrent_workers_cannot_overbook_a_source_or_double_refund(postgres_database):
    database, actor = postgres_database
    ctx, _ = await prepared(database, actor)
    ctx.deps.connector_budgets = True
    results = await asyncio.wait_for(asyncio.gather(*(
        SourceAttempt.reserve(database, ctx, "source", discovery=False) for _ in range(12)
    ), return_exceptions=True), 15)
    permits = [item for item in results if isinstance(item, SourceAttempt)]
    assert len(permits) == 3
    assert sum(isinstance(item, SourceBudgetRefused) for item in results) == 9
    assert len((await state(database, ctx.deps.turn_id)).pending) == 3

    # Commit settlement once even when two workers observed the same reply.
    await asyncio.gather(*(permits[0].settle(None, phase="dispatch") for _ in range(4)))
    recovered = await asyncio.gather(*(
        SourceAttempt.reserve(database, ctx, "source", discovery=False) for _ in range(4)
    ), return_exceptions=True)
    assert sum(isinstance(item, SourceAttempt) for item in recovered) == 1
    assert len((await state(database, ctx.deps.turn_id)).pending) == 3
    healthy = await SourceAttempt.reserve(database, ctx, "healthy", discovery=False)
    assert healthy is not None
    await healthy.settle(None, phase="dispatch")

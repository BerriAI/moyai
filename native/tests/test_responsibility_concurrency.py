"""Real PostgreSQL contention at responsibility admission and inference fences."""

import asyncio
from contextlib import asynccontextmanager
from types import SimpleNamespace

import pytest
from sqlalchemy import text
from test_dispatch_capacity import postgres_database
from test_product_inference import admitted_product, inference, perform
from test_product_role_authority import role
from test_responsibilities import enroll, source_answer, tick, worker

__all__ = ["admitted_product", "inference", "postgres_database", "role"]


def harness(database):
    return SimpleNamespace(database=database, admission=database.admission, security=database.security)


async def test_source_deletion_waits_for_broker_receipt_and_then_denies_new_inference(inference, monkeypatch):
    ctx = inference
    database, actor = ctx.product.database, ctx.product.actor
    runtime = harness(database)
    source, row = await enroll(runtime, actor)
    await source_answer(runtime, actor, source)
    await tick(runtime, row.id)
    _, prepared, _ = await worker(runtime, row.id)
    ctx.scope = prepared.scope
    source_locked, release_broker = asyncio.Event(), asyncio.Event()
    delete_pid = asyncio.get_running_loop().create_future()
    original_source = database.responsibilities.source
    original_admission = database._admission_session
    broker = deleter = None

    async def source_barrier(*args, **kwargs):
        result = await original_source(*args, **kwargs)
        if asyncio.current_task() is broker and kwargs.get("lock"):
            source_locked.set()
            await release_broker.wait()
        return result

    @asynccontextmanager
    async def admission_barrier(db):
        async with original_admission(db) as transaction:
            if asyncio.current_task() is deleter:
                delete_pid.set_result(await transaction.scalar(text("SELECT pg_backend_pid()")))
            yield transaction

    monkeypatch.setattr(database.responsibilities, "source", source_barrier)
    monkeypatch.setattr(database, "_admission_session", admission_barrier)
    broker = asyncio.create_task(perform(ctx, logical="responsibility-one"))
    try:
        await asyncio.wait_for(source_locked.wait(), 5)
        deleter = asyncio.create_task(database.delete_session(actor, source.id))
        pid = await asyncio.wait_for(delete_pid, 3)
        async with database.sessions() as db:
            for _ in range(100):
                if await db.scalar(text("SELECT cardinality(pg_blocking_pids(:pid)) > 0"), {"pid": pid}):
                    break
                await asyncio.sleep(0.01)
            else:
                pytest.fail("Deletion did not wait on the actual source fence.")
        assert not deleter.done()
    finally:
        release_broker.set()
        await asyncio.wait_for(asyncio.gather(*(task for task in [broker, deleter] if task)), 10)
    calls_before = len(ctx.calls)
    with pytest.raises(Exception, match="Conversation not found|active private conversation"):
        await perform(ctx, logical="responsibility-after-delete")
    assert len(ctx.calls) == calls_before

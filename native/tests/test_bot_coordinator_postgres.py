"""Independent dispatchers transfer one child outcome under PostgreSQL locks."""

import asyncio
from types import SimpleNamespace

from sqlalchemy import select
from test_bot_coordinator_events import assignment, events
from test_bot_progress_coalescing import send_progress, slot
from test_bots import person
from test_delegated_sessions import finish
from test_dispatch_capacity import postgres_database

from moyai.bot_coordinator_events import (
    ADMITTED,
    COALESCED,
    PENDING,
    WATCH,
    BotCoordinatorEvents,
    CoordinatorEventDispatch,
)
from moyai.bot_execution_models import BotInputReceipt
from moyai.contracts import NewMessage

__all__ = ["postgres_database"]


async def test_competing_dispatchers_and_another_sender_share_admission_fences(postgres_database):
    database, actor = postgres_database
    runtime = SimpleNamespace(database=database, admission=database.admission, security=database.security)
    member = await person(runtime)
    bot, _, parent, _, child = await assignment(runtime, actor, member=member)
    await finish(runtime, parent, "Accepted.")
    await finish(runtime, child, "Evidence.")
    pump = BotCoordinatorEvents(database)
    watch = (await events(runtime, WATCH))[0]
    await asyncio.wait_for(asyncio.gather(*(pump.reconcile(watch.id) for _ in range(8))), 15)
    pending = await events(runtime, PENDING)
    assert len(pending) == 1
    outcomes = await asyncio.wait_for(asyncio.gather(
        *(pump.admit(pending[0].id) for _ in range(8)),
        *(database.bot_execution.submit(member, bot.id, NewMessage(
            prompt="Another sender's input.", request_key=f"other-{index}",
        )) for index in range(4)),
    ), 15)
    assert sum(item is not None for item in outcomes[:8]) == 1
    assert all(item is not None for item in outcomes[8:])
    await pump.dispatch(CoordinatorEventDispatch())
    assert len(await events(runtime, ADMITTED)) == 1
    async with database.sessions() as db:
        assert len(list(await db.scalars(select(BotInputReceipt).where(BotInputReceipt.source == "agent")))) == 1


async def test_concurrent_progress_replacement_and_admission_keep_one_slot(postgres_database):
    database, actor = postgres_database
    runtime = SimpleNamespace(database=database, admission=database.admission, security=database.security)
    _, _, parent, _, child = await assignment(runtime, actor, coalesce=True)
    await finish(runtime, parent, "Accepted.")
    await asyncio.wait_for(asyncio.gather(*(send_progress(runtime, child, index) for index in range(20))), 15)
    pending = await events(runtime, PENDING)
    assert len(pending) == 1 and len(await events(runtime, COALESCED)) == 19
    pump = BotCoordinatorEvents(database)
    admitted = await asyncio.wait_for(asyncio.gather(*(pump.admit(pending[0].id) for _ in range(8))), 15)
    assert sum(result is not None for result in admitted) == 1
    await asyncio.wait_for(asyncio.gather(*(send_progress(runtime, child, index) for index in range(20, 40))), 15)
    await pump.dispatch(CoordinatorEventDispatch())
    assert len(await events(runtime, PENDING)) == len(await events(runtime, ADMITTED)) == 1
    await finish(runtime, child, "Completed.")
    await pump.dispatch(CoordinatorEventDispatch())
    assert not await events(runtime, PENDING)
    assert len(await events(runtime, ADMITTED)) == 2
    assert (await slot(runtime, child)).pending_event_id is None

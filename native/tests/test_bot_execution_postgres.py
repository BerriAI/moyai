"""PostgreSQL serializes bot input and child admission without lock inversion."""

import asyncio
from types import SimpleNamespace

from sqlalchemy import func, select
from test_bot_execution import share
from test_bots import create, person
from test_dispatch_capacity import postgres_database

from moyai.bot_execution_models import BotInputReceipt, BotSession, BotTurnAuthority
from moyai.contracts import NewMessage
from moyai.delegation import DelegationService
from moyai.models import Turn

__all__ = ["postgres_database"]


async def test_competing_sender_and_delegation_use_the_same_bot_before_session_lock_order(postgres_database):
    database, actor = postgres_database
    runtime = SimpleNamespace(database=database)
    bot = (await create(runtime, actor)).bot
    member = await person(runtime)
    await share(runtime, actor, bot, member)
    parent = await database.bot_execution.submit(actor, bot.id, NewMessage(prompt="Task", request_key="root"))
    await database.claim_next()
    prepared = await database.admission.prepare(parent.id)
    tasks = [
        database.bot_execution.submit(member, bot.id, NewMessage(prompt="Follow up", request_key=f"input-{index}"))
        for index in range(4)
    ]
    tasks.extend(
        DelegationService(database).start(prepared.scope, f"child-{index}", f"Bounded assignment {index}")
        for index in range(4)
    )
    results = await asyncio.wait_for(asyncio.gather(*tasks), 15)
    assert len(results) == 8
    async with database.sessions() as db:
        assert await db.scalar(select(func.count()).select_from(Turn)) == 9
        assert await db.scalar(select(func.count()).select_from(BotInputReceipt)) == 9
        assert await db.scalar(select(func.count()).select_from(BotTurnAuthority)) == 9
        assert await db.scalar(select(func.count()).select_from(BotSession)) == 5


async def test_concurrent_bot_retries_have_one_durable_receipt(postgres_database):
    database, actor = postgres_database
    bot = (await create(SimpleNamespace(database=database), actor)).bot
    message = NewMessage(prompt="One input", request_key="same")
    turns = await asyncio.wait_for(asyncio.gather(*(
        database.bot_execution.submit(actor, bot.id, message) for _ in range(8)
    )), 15)
    assert len({turn.id for turn in turns}) == 1

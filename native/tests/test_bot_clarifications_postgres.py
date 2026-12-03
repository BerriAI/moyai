"""Independent PostgreSQL transactions arbitrate answer/cancel and retain other work."""

import asyncio
from types import SimpleNamespace

from fastapi import HTTPException
from sqlalchemy import select
from test_bot_clarifications import marker, question
from test_bots import person
from test_dispatch_capacity import postgres_database

from moyai.bot_clarifications import ANSWERED, CANCELLED, BotClarifications
from moyai.bot_execution_models import BotInputReceipt
from moyai.contracts import NewMessage
from moyai.models import Session, Turn
from moyai.questions import text_results

__all__ = ["postgres_database"]


async def test_competing_answers_and_cancellation_do_not_take_another_senders_claim(postgres_database):
    database, actor = postgres_database
    runtime = SimpleNamespace(database=database, admission=database.admission, security=database.security)
    member = await person(runtime)
    bot, original, _, pending = await question(runtime, actor, member=member)
    unrelated = await database.bot_execution.submit(
        member, bot.id, NewMessage(prompt="Keep working.", request_key="unrelated"),
    )
    await database.claim_next()
    await database.admission.prepare(unrelated.id)

    async def cancel():
        async with database._admission_session(None) as db:
            await BotClarifications(database).cancel(db, actor, await db.get(Turn, original.id))

    outcomes = await asyncio.wait_for(asyncio.gather(
        *(database.resume(actor, original.session_id, original.id, "answer", text_results(pending, "Blue"))
          for _ in range(8)),
        cancel(), return_exceptions=True,
    ), 20)
    assert all(isinstance(result, (Turn, HTTPException)) for result in outcomes[:8])
    assert outcomes[-1] is None or isinstance(outcomes[-1], HTTPException)
    row = await marker(runtime, original)
    async with database.sessions() as db:
        assert (await db.get(Session, original.session_id)).active_turn == unrelated.id
        assert (await db.get(Turn, unrelated.id)).status == "running"
        answers = list(await db.scalars(select(BotInputReceipt).where(BotInputReceipt.source == "answer")))
        if row.kind == ANSWERED:
            assert len(answers) == 1
            assert len({result.id for result in outcomes[:8] if isinstance(result, Turn)}) == 1
            assert isinstance(outcomes[-1], HTTPException)
        else:
            assert row.kind == CANCELLED and not answers
            assert all(isinstance(result, HTTPException) and result.status_code == 409 for result in outcomes[:8])

"""Commitment lifecycle and native admission; live model proof is separate."""


from sqlalchemy import select
from test_bot_execution import active_bot
from test_bot_tasks import ticket
from test_bots import create

from moyai.bot_promise_contracts import BotPromiseCreate
from moyai.bot_promise_models import BotPromiseWake
from moyai.models import Turn


async def commitment(runtime, actor, *, bot=None, scope=None, key="commitment", **fields):
    bot = bot or (await create(runtime, actor)).bot
    task = await ticket(runtime, actor, bot.id, key=key)
    if scope is None:
        _, prepared = await active_bot(runtime, actor, bot.id, key=key)
        scope = prepared.scope
    body = BotPromiseCreate(
        request_key=key, outcome="Check release evidence and report the result",
        owed_to="Tin in this conversation", **fields,
    )
    promise = await runtime.database.bot_promises.mutate(
        None, bot.id, body, task_id=task.id, scope=scope, input_id=scope.turn_id,
    )
    return bot, task, scope, body, promise


async def wake_turn(runtime, promise):
    async with runtime.database.sessions() as db:
        wake = (await db.scalars(select(BotPromiseWake).where(
            BotPromiseWake.promise_id == promise.id, BotPromiseWake.status == "admitted",
        ).order_by(BotPromiseWake.created_at.desc()))).first()
        return await db.get(Turn, wake.turn_id)

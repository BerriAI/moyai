"""Real admission transactions; model behavior is verified separately in the app."""



from moyai.bot_contracts import (
    BotMemberEdit,
    BotPermissions,
)
from moyai.contracts import NewMessage
from moyai.models import Turn


async def share(runtime, owner, bot, member):
    return await runtime.database.bots.set_member(owner, bot.id, BotMemberEdit(
        revision=bot.revision, username=member.username, permissions=BotPermissions(can_use=True),
        acknowledge_history=True,
    ))


async def authorize(runtime, turn, *, scope=None):
    async with runtime.database.sessions.begin() as db:
        return await runtime.database.bot_execution.authorize(db, await db.get(Turn, turn.id), scope=scope)


async def active_bot(runtime, actor, bot_id, key="active"):
    turn = await runtime.database.bot_execution.submit(actor, bot_id, NewMessage(prompt="Task", request_key=key))
    assert (await runtime.database.claim_next()).id == turn.id
    return turn, await runtime.admission.prepare(turn.id)

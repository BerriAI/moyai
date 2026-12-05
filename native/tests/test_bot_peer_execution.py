"""Peer work uses native admission without granting the requester direct access."""


from test_bot_execution import active_bot, share
from test_bot_peers import grant
from test_bot_resources import access, connection
from test_bots import create, person


async def pair(runtime, actor, *, reverse=False, resources=False):
    bots, peers = runtime.database.bots, runtime.database.bot_peers
    source, target = (await create(runtime, actor, "Source")).bot, (await create(runtime, actor, "Target")).bot
    member = await person(runtime)
    await share(runtime, actor, source, member)
    if resources:
        account = await connection(runtime, actor)
        await runtime.database.bot_resources.add(actor, target.id, access(account))
    source, target = await bots.read(actor, source.id), await bots.read(actor, target.id)
    added = await peers.add(actor, source.id, grant(source, target))
    if reverse:
        source, target = await bots.read(actor, source.id), await bots.read(actor, target.id)
        await peers.add(actor, target.id, grant(target, source))
    turn, prepared = await active_bot(runtime, member, source.id)
    return source, target, member, added, turn, prepared

"""Access requests must never bypass the existing membership authority."""



from moyai.bot_access_contracts import BotAccessDecision, BotAccessEdit


def request(revision=0, **changes):
    return BotAccessEdit(**{"revision": revision, "action": "request", "reason": "Review release evidence.", **changes})


def decision(item, **changes):
    return BotAccessDecision(**{
        "revision": item.revision, "bot_revision": item.bot_revision,
        "action": "approve", "acknowledge_history": True, **changes,
    })


async def pending(service, actor, bot_id):
    return (await service.listing(actor, bot_id=bot_id)).items[0]

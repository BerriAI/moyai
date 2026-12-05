"""Directional grants must not turn a source audience into target members."""


from moyai.bot_peer_contracts import BotPeerAdd


def grant(source, target, **changes):
    return BotPeerAdd(
        target_bot_id=target.id, revision=source.revision, target_revision=target.revision,
        acknowledge_audience=True,
    ).model_copy(update=changes)

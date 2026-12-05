"""Cross-creator access requires both source consent and target review."""



from moyai.bot_peer_request_contracts import BotPeerRequestDecision, BotPeerRequestEdit


def request(revision=0, **changes):
    return BotPeerRequestEdit(
        revision=revision, action="request", acknowledge_audience=True, reason="Release assistance",
    ).model_copy(update=changes)


def decision(review, **changes):
    return BotPeerRequestDecision(
        revision=review.revision, source_revision=review.source_revision,
        target_revision=review.target_revision, action="approve", acknowledge_audience=True,
    ).model_copy(update=changes)

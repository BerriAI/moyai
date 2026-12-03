"""Signed synthetic Slack and canonical SQL; supplementary to live Slack proof."""

import json
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from pydantic import SecretStr
from sqlalchemy import select
from test_delegated_sessions import finish
from test_product_bot_slack import linked_bot, pytestmark, slack_sdk
from test_product_bot_slack_policy import organization_bot, policy, send
from test_product_credential_execution import admitted_product, credentials, product_database

from moyai.bot_secret_changes import PREFIX, BotSecretChangeDecision, BotSecretChangeInput
from moyai.bot_slack_delivery import BotSlackDelivery
from moyai.bot_slack_models import BotSlackTurnRoute, BotSlackTurnSource
from moyai.models import Event

__all__ = [
    "admitted_product",
    "credentials",
    "linked_bot",
    "organization_bot",
    "product_database",
    "pytestmark",
    "slack_sdk",
]


@pytest.mark.parametrize("revoke", [False, True])
async def test_configurer_review_does_not_replace_original_slack_requester_or_route(credentials, organization_bot, slack_sdk, revoke):
    f, ctx = credentials, organization_bot
    await policy(ctx)
    turn = await send(ctx)
    assert (await f.product.database.claim_next()).id == turn.id
    f.scope = (await f.product.database.admission.prepare(turn.id)).scope
    f.scope.bot_clarifications = f.scope.bot_coordinator_events = True
    changes = f.vault.bot_secrets.changes
    await changes.request(f.scope, f.scope.root_run_id, BotSecretChangeInput(
        action="create", key="RELEASE_API_KEY", reason="Connect the requested release service.",
    ))
    async with f.product.database.sessions() as db:
        event_id = await db.scalar(select(Event.id).where(Event.identity == PREFIX + turn.id))
    assert await f.product.database.bots.list(ctx.member) == []
    with pytest.raises(HTTPException):
        await changes.review(ctx.member, event_id)
    await finish(f.runtime, SimpleNamespace(scope=f.scope), "Waiting for a configurer. " * 1200)
    delivery = BotSlackDelivery(f.runtime)
    await delivery.stage()
    rows = await delivery.pending()
    cards = [card for row in rows for card in json.loads(f.runtime.security.unseal(row.content))["attachments"]]
    assert len(cards) == 1
    button, = cards[0]["blocks"][-1]["elements"]
    assert button["url"] == f"https://moyai.example.test/#bots/secret-changes?request={event_id}"
    assert button["action_id"] == "moyai_review_bot_secret" and "value" not in button
    assert "RELEASE_API_KEY" not in json.dumps(cards)
    for row in rows:
        await delivery.deliver(row)
    posts = [body for method, body in slack_sdk.calls if method == "chat.postMessage"]
    assert len(posts) == len(rows)
    view = await changes.review(f.product.actor, event_id)
    await changes.decide(f.product.actor, event_id, BotSecretChangeDecision(
        revision=view.revision, bot_revision=view.bot_revision, decision="save", acknowledge_access=True,
        value=SecretStr("synthetic-slack-owned-key"),
    ))
    if revoke:
        await policy(ctx, "people_with_access")
    following = await changes.apply(event_id)
    async with f.product.database.sessions() as db:
        value = changes._load(await db.get(Event, event_id))
        assert value.state == "saved"
        assert await changes._target(db, ctx.bot.bot_id, "RELEASE_API_KEY") is not None
        if revoke:
            assert following is None and value.continuation == "suppressed"
        else:
            assert following is not None and following.actor_id == turn.actor_id
            saved = await f.product.database.bot_execution.saved(db, following)
            assert saved.slack == f.scope.bot.slack
            assert (await db.get(BotSlackTurnSource, following.id)).inbox_id == saved.slack.inbox_id
            assert (await db.get(BotSlackTurnRoute, following.id)).subscription_id == saved.slack.thread_id
            await f.product.database.bot_execution.authorize(db, following)

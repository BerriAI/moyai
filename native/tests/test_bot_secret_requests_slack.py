"""Signed synthetic Slack ingress and real canonical SQL; not live Slack E2E."""

import asyncio
import json
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from sqlalchemy import select, update
from test_bot_secret_grants import admitted_product, credentials, product_database, secret
from test_bot_secret_requests import approve, record, request_body
from test_delegated_sessions import finish
from test_product_bot_slack import admit, linked_bot, pytestmark, slack_sdk
from test_product_bot_slack_policy import organization_bot, policy, send

from moyai.bot_resource_models import BotSecretGrant
from moyai.bot_secret_requests import PREFIX
from moyai.bot_slack_delivery import BotSlackDelivery
from moyai.bot_slack_models import BotSlackApp, BotSlackTurnRoute, BotSlackTurnSource
from moyai.models import Delivery, Event

__all__ = [
    "admitted_product",
    "credentials",
    "linked_bot",
    "organization_bot",
    "product_database",
    "pytestmark",
    "slack_sdk",
]


async def start(f, ctx, actor, turn):
    assert (await ctx.product.database.claim_next()).id == turn.id
    f.scope = (await ctx.product.database.admission.prepare(turn.id)).scope
    f.scope.bot_clarifications = f.scope.bot_coordinator_events = True
    saved = await secret(f, actor)
    requests = f.vault.bot_grants.requests
    await requests.request(f.scope, f.scope.root_run_id, request_body())
    async with f.product.database.sessions() as db:
        event = await db.scalar(select(Event).where(Event.identity == PREFIX + turn.id))
    return SimpleNamespace(
        bot=SimpleNamespace(id=ctx.bot.bot_id), member=actor, secret=saved,
        grants=f.vault.bot_grants, requests=requests, event_id=event.id,
    )


@pytest.mark.parametrize("revoke", [False, True])
async def test_slack_requester_without_web_membership_can_give_only_their_own_access(credentials, organization_bot, revoke):
    f, ctx = credentials, organization_bot
    await policy(ctx)
    state = await start(f, ctx, ctx.member, await send(ctx))
    assert await f.product.database.bots.list(ctx.member) == []
    assert (await record(f, state)).state == "pending"
    # Being able to configure the bot cannot approve another user's resource.
    with pytest.raises(HTTPException) as hidden:
        await state.requests.review(ctx.product.actor, state.event_id)
    assert hidden.value.status_code == 404
    view = await state.requests.review(ctx.member, state.event_id)
    assert view.slack_required and [item.id for item in view.choices] == [state.secret["id"]]
    with pytest.raises(HTTPException, match="including Slack"):
        await approve(f, state)
    from moyai.bot_secret_requests import BotSecretRequestDecision
    await state.requests.decide(ctx.member, state.event_id, revision=view.revision, approval=BotSecretRequestDecision(
        revision=view.revision, bot_revision=view.bot_revision, secret_id=state.secret["id"],
        secret_revision=state.secret["revision"], acknowledge_access=True, slack_allowed=True,
    ))
    await finish(f.runtime, SimpleNamespace(scope=f.scope), "Preparing.")
    if revoke:
        await policy(ctx, "people_with_access")
    following = await state.requests.apply(state.event_id)
    if revoke:
        assert following is None and (await record(f, state)).state == "stale"
        return
    assert following is not None
    async with f.product.database.sessions() as db:
        saved = await f.product.database.bot_execution.saved(db, following)
        assert saved.slack == f.scope.bot.slack
        assert (await db.get(BotSlackTurnSource, following.id)).inbox_id == saved.slack.inbox_id
        assert (await db.get(BotSlackTurnRoute, following.id)).subscription_id == saved.slack.thread_id
        assert (await db.get(BotSecretGrant, saved.secrets[0].id)).slack_allowed
        await f.product.database.bot_execution.authorize(db, following)
    assert (await f.product.database.claim_next()).id == following.id
    continuation = await f.product.database.admission.prepare(following.id)
    async with f.product.database.sessions() as db:
        assert await f.product.database.human_origin(db, continuation.scope) == f.scope.turn_id


async def test_owner_only_slack_dm_can_acquire_private_access_without_fabricating_consent(credentials, linked_bot):
    f, ctx = credentials, linked_bot
    async with f.product.database.sessions.begin() as db:
        await db.execute(update(BotSlackApp).where(BotSlackApp.bot_id == ctx.bot.bot_id).values(channels="[]"))
    state = await start(f, ctx, ctx.product.actor, await admit(ctx))
    value = await record(f, state)
    assert value.state == "ready" and value.selection.policy == "private-creator-v1" and value.selection.slack_allowed
    await finish(f.runtime, SimpleNamespace(scope=f.scope), "Preparing.")
    delivery = BotSlackDelivery(f.runtime)
    await delivery.stage()
    row, = await delivery.pending()
    assert json.loads(f.runtime.security.unseal(row.content))["attachments"] == []
    following = await state.requests.apply(state.event_id)
    assert following is not None
    async with f.product.database.sessions() as db:
        await f.product.database.bot_execution.authorize(db, following)


@pytest.mark.parametrize("state", ["pending", "declined", "expired", "revoked"])
async def test_slack_review_link_uses_source_delivery_without_exposing_personal_catalog(
    credentials, organization_bot, slack_sdk, state,
):
    f, ctx = credentials, organization_bot
    await policy(ctx)
    request = await start(f, ctx, ctx.member, await send(ctx))
    if state == "declined":
        await request.requests.decide(ctx.member, request.event_id, revision=1, approval=None)
    elif state == "expired":
        async with f.product.database.sessions.begin() as db:
            event = await db.get(Event, request.event_id)
            value = request.requests._load(event)
            value.expires_at = (datetime.now(UTC) - timedelta(seconds=1)).isoformat()
            event.content = f.product.database.security.seal(value.model_dump_json())
    await finish(f.runtime, SimpleNamespace(scope=f.scope), "Waiting for the requested access. " * 1200)
    if state == "revoked":
        await policy(ctx, "people_with_access")
    delivery = BotSlackDelivery(f.runtime)
    await asyncio.gather(delivery.stage(), delivery.stage())
    rows = await delivery.pending()
    if state == "revoked":
        assert rows == []
        assert not [body for method, body in slack_sdk.calls if method == "chat.postMessage"]
        return
    assert len(rows) == 2
    rows.sort(key=lambda row: json.loads(row.destination)["part"])
    contents = [json.loads(f.runtime.security.unseal(row.content)) for row in rows]
    cards = [card for content in contents for card in content["attachments"]]
    if state == "pending":
        assert len(cards) == 1 and contents[0]["attachments"] == cards
        button, = cards[0]["blocks"][-1]["elements"]
        assert button["url"] == f"https://moyai.example.test/#bots/personal-access?request={request.event_id}"
        assert button["action_id"] == "moyai_review_bot_access" and "value" not in button
        for hidden in (request.secret["id"], request.secret["label"], "synthetic-granted-secret", "release-token"):
            assert hidden not in json.dumps(cards)
        assert await f.product.database.bots.list(ctx.member) == []
        assert (await request.requests.review(ctx.member, request.event_id)).can_decide
    else:
        assert cards == []
    for row in rows:
        await delivery.deliver(row)
    posts = [body for method, body in slack_sdk.calls if method == "chat.postMessage"]
    assert len(posts) == 2
    assert all(body["channel"] == f.scope.bot.slack.channel_id for body in posts)
    assert all(body["thread_ts"] == f.scope.bot.slack.thread_ts for body in posts)
    async with f.product.database.sessions() as db:
        for row in rows:
            assert (await db.get(Delivery, row.id)).status == "sent"

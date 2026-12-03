"""Shared bot review authority; fixture evidence is not live-provider proof."""

import json
from dataclasses import replace

import pytest
from app.connector_errors import ConnectorError
from fastapi import HTTPException
from sqlalchemy import delete
from test_bot_resources import access, connection
from test_bots import create, person

from moyai.bot_contracts import BotConnectionRevoke, BotMemberEdit, BotPermissions
from moyai.bot_models import BotSharedCoordinator, BotSharedMemory
from moyai.connector_effects import ConnectorEffect
from moyai.contracts import EffectResolution, NewMessage
from moyai.effect_reconciliation import EffectReconciliation, can_review_effect, receipt_version
from moyai.effects import EffectReceipts
from moyai.models import Effect, Session, Turn, new_id


async def prepared(runtime, owner, permissions, *, legacy=False):
    database = runtime.database
    bot = (await create(runtime, owner)).bot
    account = await connection(runtime, owner)
    grant = await database.bot_resources.add(owner, bot.id, access(account))
    reviewer = await person(runtime, "reviewer")
    await database.bots.set_member(owner, bot.id, BotMemberEdit(
        revision=(await database.bots.read(owner, bot.id)).revision,
        username=reviewer.username, permissions=permissions, acknowledge_history=True,
    ))
    if legacy:
        async with database.sessions.begin() as db:
            await db.execute(delete(BotSharedCoordinator).where(BotSharedCoordinator.bot_id == bot.id))
            await db.execute(delete(BotSharedMemory).where(BotSharedMemory.bot_id == bot.id))
    turn = await database.bot_execution.submit(owner, bot.id, NewMessage(
        prompt="Review an isolated fixture action.", request_key="bot-review",
    ))
    await database.claim_next()
    result = await database.admission.prepare(turn.id)
    scope = replace(result.scope, connector_effects=True)
    name, identity = f"github_{account.id[:8]}_create_issue", new_id()
    await EffectReceipts(database).reserve(scope, identity, name, {}, connector=account.id)
    effect = ConnectorEffect(database, scope, name, identity)
    await effect.claim()
    await effect.failed(ConnectorError("Response lost.", origin="provider", dispatched=True))
    async with database.sessions.begin() as db:
        (await db.get(Turn, turn.id)).status = "stopped"
        (await db.get(Session, turn.session_id)).active_turn = None
        row = await db.get(Effect, identity)
        body = EffectResolution(
            outcome="completed", evidence="Verified the exact object in the provider audit.",
            receipt_version=receipt_version(row),
        )
    return bot, reviewer, identity, body, grant


@pytest.mark.parametrize("permissions,allowed", [
    (BotPermissions(can_use=True, can_configure=True), True),
    (BotPermissions(can_use=True), False),
    (BotPermissions(can_configure=True), False),
    (BotPermissions(can_share=True), False),
    (BotPermissions(can_use=True, can_share=True), False),
])
async def test_review_requires_both_use_and_configure(runtime, actor, permissions, allowed):
    _bot, reviewer, identity, body, _grant = await prepared(runtime, actor, permissions)
    service = EffectReconciliation(runtime.database)
    if not allowed:
        with pytest.raises(HTTPException) as error:
            await service.resolve(reviewer, identity, body)
        assert error.value.status_code == 404
        return
    await service.resolve(reviewer, identity, body)
    async with runtime.database.sessions() as db:
        row = await db.get(Effect, identity)
        evidence = json.loads(runtime.security.unseal(row.resolution))
        assert row.state == "reviewed_completed"
        assert evidence["review"]["reviewer"] == reviewer.id
        assert evidence["review"]["reviewer_scope"] == "bot_configurer"
        assert evidence["receipt"]["outcome"] == "unknown"


async def test_review_permission_is_rechecked_after_inspection(runtime, actor):
    bot, reviewer, identity, body, _grant = await prepared(
        runtime, actor, BotPermissions(can_use=True, can_configure=True),
    )
    async with runtime.database.sessions() as db:
        assert await can_review_effect(runtime.database, db, reviewer, await db.get(Effect, identity))
    await runtime.database.bots.set_member(actor, bot.id, BotMemberEdit(
        revision=(await runtime.database.bots.read(actor, bot.id)).revision,
        user_id=reviewer.id, permissions=BotPermissions(can_use=True),
    ))
    with pytest.raises(HTTPException) as error:
        await EffectReconciliation(runtime.database).resolve(reviewer, identity, body)
    assert error.value.status_code == 404
    async with runtime.database.sessions() as db:
        assert (await db.get(Effect, identity)).state == "pending"


async def test_legacy_input_does_not_gain_reviewers_when_sharing_policy_changes(runtime, actor):
    bot, reviewer, identity, body, _grant = await prepared(
        runtime, actor, BotPermissions(can_use=True, can_configure=True), legacy=True,
    )
    service = EffectReconciliation(runtime.database)
    with pytest.raises(HTTPException):
        await service.resolve(reviewer, identity, body)
    async with runtime.database.sessions.begin() as db:
        db.add(BotSharedMemory(bot_id=bot.id))
        db.add(BotSharedCoordinator(bot_id=bot.id))
    with pytest.raises(HTTPException):
        await service.resolve(reviewer, identity, body)
    # The original requester still has the established review path.
    await service.resolve(actor, identity, body)


async def test_revoked_resource_does_not_erase_shared_historical_receipt_authority(runtime, actor):
    bot, reviewer, identity, body, grant = await prepared(
        runtime, actor, BotPermissions(can_use=True, can_configure=True),
    )
    await runtime.database.bot_resources.revoke(actor, bot.id, grant.id, BotConnectionRevoke(revision=grant.revision))
    await EffectReconciliation(runtime.database).resolve(reviewer, identity, body)
    async with runtime.database.sessions() as db:
        evidence = json.loads(runtime.security.unseal((await db.get(Effect, identity)).resolution))
        assert evidence["review"]["reviewer"] == reviewer.id
        assert evidence["source_id"] == grant.connection_id

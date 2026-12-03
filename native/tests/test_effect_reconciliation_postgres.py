"""Real PostgreSQL review/confirmation races; no live-provider proof."""

import asyncio
import json
from dataclasses import replace
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from sqlalchemy import func, select, update
from test_bot_effect_review import prepared as prepared_bot
from test_connector_effects_postgres import prepared
from test_dispatch_capacity import postgres_database
from test_effect_reconciliation import late_partial

from moyai.bot_contracts import BotPermissions
from moyai.bot_models import Bot, BotMembership
from moyai.connector_effects import ConnectorEffect
from moyai.contracts import EffectResolution, NewMessage, NewSession
from moyai.effect_reconciliation import EffectReconciliation, receipt_version
from moyai.effects import EffectReceipts, PendingEffectError
from moyai.models import ChatMembership, Effect, Message, Session, Turn, User, new_id

__all__ = ["postgres_database"]


async def pending(database, actor):
    ctx, definition = await prepared(database, actor)
    identity = new_id()
    await EffectReceipts(database).reserve(
        ctx.deps, identity, definition.name, {}, connector=ctx.deps.grants[0].id,
    )
    effect = ConnectorEffect(database, ctx.deps, definition.name, identity)
    await effect.claim()
    async with database.sessions.begin() as db:
        (await db.get(Session, ctx.deps.session_id)).active_turn = None
        (await db.get(Turn, ctx.deps.turn_id)).status = "stopped"
        row = await db.get(Effect, identity)
        version = receipt_version(row)
    return effect, version


async def test_competing_reviews_preserve_one_evidence_snapshot(postgres_database):
    database, actor = postgres_database
    effect, version = await pending(database, actor)
    results = await asyncio.wait_for(asyncio.gather(*(
        EffectReconciliation(database).resolve(actor, effect.identity, EffectResolution(
            outcome="completed", evidence=f"Provider audit evidence observed by reviewer {index}.",
            receipt_version=version,
        )) for index in range(8)
    ), return_exceptions=True), 15)
    assert sum(value is None for value in results) == 1
    assert sum(isinstance(value, HTTPException) and value.status_code == 409 for value in results) == 7
    async with database.sessions() as db:
        row = await db.get(Effect, effect.identity)
        evidence = json.loads(database.security.unseal(row.resolution))
        assert evidence["connector_phase"] == "dispatched" and evidence["dispatched_at"]
        assert evidence["review"]["receipt_version"] == version
        assert await db.scalar(select(func.count()).select_from(Message).where(
            Message.identity == f"effect-resolution:{row.id}",
        )) == 1


async def test_late_confirmation_and_review_do_not_lose_evidence_or_deadlock(postgres_database):
    database, actor = postgres_database
    effect, version = await pending(database, actor)
    reviewed, confirmed = await asyncio.wait_for(asyncio.gather(
        EffectReconciliation(database).resolve(actor, effect.identity, EffectResolution(
            outcome="not_executed", evidence="Provider audit had no matching object when checked.",
            receipt_version=version,
        )),
        effect.confirm({"id": "late-confirmed-object"}),
        return_exceptions=True,
    ), 15)
    assert confirmed is None
    assert reviewed is None or isinstance(reviewed, HTTPException) and reviewed.status_code == 409
    async with database.sessions() as db:
        row = await db.get(Effect, effect.identity)
        evidence = json.loads(database.security.unseal(row.resolution))
        assert row.state == "confirmed"
        assert evidence["provider_result"]["return_value"]["id"] == "late-confirmed-object"
        if reviewed is None:
            assert evidence["review"]["outcome"] == "not_executed"


async def reviewed_unknown(database, actor):
    effect, version = await pending(database, actor)
    await EffectReconciliation(database).resolve(actor, effect.identity, EffectResolution(
        outcome="not_executed", evidence="No matching provider object when checked.", receipt_version=version,
    ))
    return effect


async def test_late_partial_and_renewed_review_preserve_both_evidence_versions(postgres_database):
    database, actor = postgres_database
    effect = await reviewed_unknown(database, actor)
    await effect.failed(late_partial())
    async with database.sessions() as db:
        version = receipt_version(await db.get(Effect, effect.identity))
    later = late_partial()
    later.progress = {
        "acknowledged_parts": [{"id": "late-part"}, {"id": "second-late-part"}],
        "completed_units": 20, "unit": "characters",
    }
    reviewed, recorded = await asyncio.wait_for(asyncio.gather(
        EffectReconciliation(database).resolve(actor, effect.identity, EffectResolution(
            outcome="partially_completed", evidence="Verified late-part; no further parts were visible.",
            receipt_version=version,
        )),
        effect.failed(later), return_exceptions=True,
    ), 15)
    assert recorded is None
    assert reviewed is None or isinstance(reviewed, HTTPException) and reviewed.status_code == 409
    async with database.sessions() as db:
        row = await db.get(Effect, effect.identity)
        evidence = json.loads(database.security.unseal(row.resolution))
        assert row.state == "review_required" and row.settled_at is None
        assert evidence["receipt"]["progress"] == later.progress
        reviews = [*evidence.get("prior_reviews", []), evidence["review"]]
        assert reviews[0]["outcome"] == "not_executed"
        if reviewed is None:
            assert reviews[-1]["receipt_version"] == version
        assert await db.scalar(select(func.count()).select_from(Message).where(
            Message.identity == f"effect-late-partial:{effect.identity}",
        )) == 1


async def test_late_evidence_and_fresh_reservation_cannot_bypass_dispatch_fence(postgres_database):
    from pydantic_ai.exceptions import ToolFailed

    database, actor = postgres_database
    effect = await reviewed_unknown(database, actor)
    turn = await database.admission.submit(actor, effect.scope.session_id, NewMessage(
        prompt="Inspect the previous action.", request_key="fresh-race",
        connections=[effect.source],
    ))
    assert (await database.claim_next()).id == turn.id
    scope = replace((await database.admission.prepare(turn.id)).scope, connector_effects=True)
    identity = new_id()
    recorded, reserved = await asyncio.wait_for(asyncio.gather(
        effect.failed(late_partial()),
        EffectReceipts(database).reserve(scope, identity, effect.name, {}, connector=effect.source),
        return_exceptions=True,
    ), 15)
    assert recorded is None
    assert reserved is None or isinstance(reserved, PendingEffectError)
    async with database.sessions() as db:
        assert (await db.get(Effect, effect.identity)).state == "review_required"
        if reserved is None:
            assert (await db.get(Effect, identity)).state == "pending"
        else:
            assert await db.get(Effect, identity) is None
    if reserved is None:
        with pytest.raises(ToolFailed, match="fresh review"):
            await ConnectorEffect(database, scope, effect.name, identity).claim()


async def test_membership_revocation_committed_while_review_waits_is_observed(postgres_database, monkeypatch):
    database, actor = postgres_database
    runtime = SimpleNamespace(database=database, security=database.security)
    bot, reviewer, identity, body, _grant = await prepared_bot(
        runtime, actor, BotPermissions(can_use=True, can_configure=True),
    )
    reached_bot = asyncio.Event()
    require = database.bots.require

    async def observed(db, user, bot_id, permission=None, *, lock=False):
        if user.id == reviewer.id and lock:
            reached_bot.set()
        return await require(db, user, bot_id, permission, lock=lock)

    monkeypatch.setattr(database.bots, "require", observed)
    async with database.sessions.begin() as db:
        await db.scalar(select(Bot).where(Bot.id == bot.id).with_for_update())
        task = asyncio.create_task(EffectReconciliation(database).resolve(reviewer, identity, body))
        await asyncio.wait_for(reached_bot.wait(), 5)
        await db.execute(update(BotMembership).where(
            BotMembership.bot_id == bot.id, BotMembership.user_id == reviewer.id,
        ).values(can_configure=False))
    result = (await asyncio.wait_for(asyncio.gather(task, return_exceptions=True), 10))[0]
    assert isinstance(result, HTTPException) and result.status_code == 404
    async with database.sessions() as db:
        assert (await db.get(Effect, identity)).state == "pending"


@pytest.mark.parametrize(("role", "status"), [("viewer", 403), ("removed", 404)])
async def test_chat_downgrade_committed_while_review_waits_is_observed(
    postgres_database, monkeypatch, role, status,
):
    database, reviewer = postgres_database
    async with database.sessions.begin() as db:
        owner = User(id=new_id(), username=new_id(), display_name="Chat owner", password="unused")
        db.add(owner)
    session = await database.create_session(owner, NewSession(visibility="restricted"))
    async with database.sessions.begin() as db:
        db.add(ChatMembership(
            session_id=session.id, user_id=reviewer.id, role="contributor", revision=1,
        ))
    turn = await database.admission.submit(reviewer, session.id, NewMessage(
        prompt="Review a reserved action.", request_key="chat-review-race",
    ))
    assert (await database.claim_next()).id == turn.id
    prepared = await database.admission.prepare(turn.id)
    identity = new_id()
    await EffectReceipts(database).reserve(prepared.scope, identity, "shell", {"command": "unused"})
    async with database.sessions.begin() as db:
        (await db.get(Session, session.id)).active_turn = None
        (await db.get(Turn, turn.id)).status = "stopped"
        body = EffectResolution(
            outcome="not_executed", evidence="The command was reserved but never dispatched.",
            receipt_version=receipt_version(await db.get(Effect, identity)),
        )

    authorized = asyncio.Event()
    allowed = database.allowed_session

    async def observed(db, session_id, actor, **kwargs):
        result = await allowed(db, session_id, actor, **kwargs)
        if session_id == session.id and actor.id == reviewer.id and kwargs.get("access") == "contributor":
            authorized.set()
        return result

    monkeypatch.setattr(database, "allowed_session", observed)
    async with database.sessions.begin() as db:
        # The sharing endpoint takes this lock before editing membership.
        await db.execute(update(Session).where(Session.id == session.id).values(revision=Session.revision + 1))
        task = asyncio.create_task(EffectReconciliation(database).resolve(reviewer, identity, body))
        await asyncio.wait_for(authorized.wait(), 5)
        await db.execute(update(ChatMembership).where(
            ChatMembership.session_id == session.id, ChatMembership.user_id == reviewer.id,
        ).values(role=role, revision=ChatMembership.revision + 1))
    result = (await asyncio.wait_for(asyncio.gather(task, return_exceptions=True), 10))[0]
    assert isinstance(result, HTTPException) and result.status_code == status
    async with database.sessions() as db:
        assert (await db.get(Effect, identity)).state == "pending"
        assert await db.scalar(select(func.count()).select_from(Message).where(
            Message.identity == f"effect-resolution:{identity}",
        )) == 0

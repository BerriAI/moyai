"""Real canonical transactions and row-lock waits; supplementary to app/provider proof."""

import asyncio
from datetime import datetime, timedelta
from types import SimpleNamespace
from uuid import uuid4

import pytest
import test_bot_private_peers as private_peers
import test_bot_secret_changes as secret_changes
import test_bot_secret_requests as secret_requests
from fastapi import HTTPException
from sqlalchemy import select, text
from test_bot_execution import active_bot
from test_bots import create
from test_delegated_sessions import finish
from test_product_bot_private_peers import runtime_for
from test_product_credential_execution import admitted_product, credentials, product_database, pytestmark

from moyai import bot_private_peers, bot_secret_changes, bot_secret_requests
from moyai.bot_execution_models import BotInputReceipt, BotTurnAuthority
from moyai.bot_models import Bot
from moyai.bot_peer_contracts import BotPeerInput
from moyai.bot_peer_execution import BotPeerExecution
from moyai.bot_peer_models import BotPeerGrant, BotPrivatePeerPending
from moyai.bot_peer_proposals import BotPeerProposalDecision, BotPeerProposalInput
from moyai.bot_resource_models import BotSecretGrant, BotSecretRequestIndex
from moyai.models import Event, Session, Turn

__all__ = ["admitted_product", "credentials", "product_database", "pytestmark"]


async def blocked_by(observer, task, holder_pid):
    """Use the real wait graph, as test_delegation_postgres does; no timing guess."""
    async with asyncio.timeout(10):
        while not task.done():
            await observer.execute(text("SELECT pg_stat_clear_snapshot()"))
            if await observer.scalar(text(
                "SELECT EXISTS(SELECT 1 FROM pg_stat_activity "
                "WHERE datname=current_database() AND :pid=ANY(pg_blocking_pids(pid)))"
            ), {"pid": holder_pid}):
                return
            await asyncio.sleep(.01)
    if task.done():
        await task  # Surface an unexpected exception instead of hiding it.
    pytest.fail("The operation never waited for the expected PostgreSQL transaction.")


async def cancel_remaining(*tasks):
    for task in tasks:
        if task is not None and not task.done():
            task.cancel()
    await asyncio.gather(*(task for task in tasks if task is not None), return_exceptions=True)


@pytest.mark.parametrize("competitor", ["review", "send"])
async def test_peer_send_cannot_upgrade_actor_lock_behind_competing_bot_reader(
    admitted_product, monkeypatch, competitor,
):
    product = admitted_product
    runtime, actor, database = runtime_for(product), product.actor, product.database
    source, target = [(await create(runtime, actor, name)).bot for name in ("Source", "Target")]
    await private_peers.connect(runtime, actor, source, target)
    parent, prepared = await active_bot(runtime, actor, source.id)
    prepared.scope.bot_clarifications = prepared.scope.bot_coordinator_events = True
    proposals = database.bot_peer_requests.proposals
    proposal = await proposals.propose(
        prepared.scope, prepared.scope.root_run_id, "review", BotPeerProposalInput(
            target_bot_id=uuid4(), action="request", reason="Review this proposed connection.",
        ),
    )
    service, pair = BotPeerExecution(database), database.bot_peers._pair
    locked, release = asyncio.get_running_loop().create_future(), asyncio.Event()

    async def hold_first_pair(db, *args):
        result = await pair(db, *args)
        if not locked.done():
            locked.set_result(await db.scalar(text("SELECT pg_backend_pid()")))
            await release.wait()
        return result

    monkeypatch.setattr(database.bot_peers, "_pair", hold_first_pair)
    first = second = None
    try:
        first = asyncio.create_task(service.send(
            prepared.scope, "first", BotPeerInput(target_bot_id=target.id, message="First assignment."),
        ))
        pid = await asyncio.wait_for(asyncio.shield(locked), 10)
        second = asyncio.create_task(
            proposals.decide(actor, source.id, proposal.id, BotPeerProposalDecision(decision="decline"))
            if competitor == "review" else service.send(
                prepared.scope, "second", BotPeerInput(target_bot_id=target.id, message="Second assignment."),
            )
        )
        async with database.sessions() as observer:
            await blocked_by(observer, second, pid)
        # Before the fix, the contender held User SHARE while waiting for Bot.
        # Releasing the sender then upgraded User in admission, forming a cycle.
        release.set()
        sent, competed = await asyncio.wait_for(asyncio.gather(first, second), 15)
        if competitor == "review":
            assert competed.state == "declined"
        else:
            assert competed.turn_id != sent.turn_id
        async with database.sessions() as db:
            receipts = list(await db.scalars(select(BotInputReceipt).where(BotInputReceipt.source == "peer")))
            assert len(receipts) == (1 if competitor == "review" else 2)
            for receipt in receipts:
                assert receipt.parent_turn_id == parent.id and receipt.sender_id == actor.id
                turn = await db.get(Turn, receipt.turn_id)
                assert turn.connector_budget_root == (parent.connector_budget_root or parent.id)
    finally:
        release.set()
        await cancel_remaining(first, second)


@pytest.mark.parametrize("operation", ["availability", "personal_review", "owned_review"])
async def test_metadata_readers_share_canonical_gate_and_fence_revocation(credentials, monkeypatch, operation):
    f = credentials
    if operation == "owned_review":
        state = await secret_changes.requested(f)

        async def read():
            return (await state.changes.review(f.product.actor, state.event_id)).can_decide
    else:
        state = await secret_requests.requested(f)

        async def read():
            if operation == "availability":
                return await state.requests.available(f.scope, f.scope.root_run_id)
            return (await state.requests.review(state.member, state.event_id)).can_decide

    identity, database = f.service.identity, f.product.database
    gate = identity.admission_gate
    locked, release = asyncio.get_running_loop().create_future(), asyncio.Event()
    reading = writing = None

    async def hold_reader(db):
        await gate(db)
        if asyncio.current_task() is reading and not locked.done():
            locked.set_result(await db.scalar(text("SELECT pg_backend_pid()")))
            await release.wait()

    async def revoke():
        async with database.sessions.begin() as db:
            await f.service.writer(db)
            await db.execute(text("DELETE FROM moyai.users WHERE id=:id"), {"id": f.scope.actor_id})

    monkeypatch.setattr(identity, "admission_gate", hold_reader)
    try:
        reading = asyncio.create_task(read())
        pid = await asyncio.wait_for(asyncio.shield(locked), 10)
        # A second read must complete while the first holds the canonical gate.
        # The old exclusive writer gate blocks here even for an unrelated bot.
        assert await asyncio.wait_for(read(), 10)
        writing = asyncio.create_task(revoke())
        async with database.sessions() as observer:
            await blocked_by(observer, writing, pid)
        release.set()
        assert await asyncio.wait_for(reading, 10)
        await asyncio.wait_for(writing, 10)
        # The next read sees the committed revocation, not cached authority.
        try:
            assert not await read()
        except HTTPException as error:
            assert error.status_code in {401, 403, 404}
    finally:
        release.set()
        await cancel_remaining(reading, writing)


@pytest.mark.parametrize("lock_row", ["bot", "session"])
@pytest.mark.parametrize("domain", ["personal", "owned_remove", "owned_saved", "owned_pending", "private_peer"])
async def test_expiry_during_real_source_lock_wait_cannot_mutate_or_continue(
    credentials, monkeypatch, domain, lock_row,
):
    f = credentials
    database = f.product.database
    if domain == "private_peer":
        runtime = runtime_for(f.product)
        bot, _, prepared, event_id = await private_peers.requested(runtime, f.product.actor)
        f.scope = prepared.scope
        service, module = database.bot_peers.private, bot_private_peers
        secret_id = None
    elif domain == "personal":
        state = await secret_requests.requested(f, private=True)
        bot, event_id, service, module = state.bot, state.event_id, state.requests, bot_secret_requests
        secret_id = state.secret["id"]
    else:
        state = await secret_changes.requested(
            f, "remove" if domain == "owned_remove" else "replace", private=domain == "owned_remove",
        )
        if domain == "owned_saved":
            await secret_changes.save(f, state)
        bot, event_id, service, module = state.bot, state.event_id, state.changes, bot_secret_changes
        secret_id = state.secret.id
    await finish(f.runtime, SimpleNamespace(scope=f.scope), "Ready.")
    async with database.sessions() as db:
        value = service._load(await db.get(Event, event_id))
        expiry = datetime.fromisoformat(value.expires_at)
        original_authority = (await db.get(BotTurnAuthority, f.scope.turn_id)).authority
        saved_secret = await f.service.secret(db, secret_id) if secret_id else None
    clock = [expiry - timedelta(seconds=1)]

    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return clock[0]

    monkeypatch.setattr(module, "datetime", Clock)
    applying = None
    try:
        async with database.sessions.begin() as holder:
            await holder.get(
                Bot if lock_row == "bot" else Session,
                bot.id if lock_row == "bot" else f.scope.session_id, with_for_update=True,
            )
            pid = await holder.scalar(text("SELECT pg_backend_pid()"))
            applying = asyncio.create_task(service.apply(event_id))
            await blocked_by(holder, applying, pid)
            # Advance only after PostgreSQL proves the operation is waiting.
            clock[0] = expiry
        assert await asyncio.wait_for(applying, 15) is None
    finally:
        await cancel_remaining(applying)
    async with database.sessions() as db:
        current = service._load(await db.get(Event, event_id))
        assert (await db.get(BotTurnAuthority, f.scope.turn_id)).authority == original_authority
        assert not list(await db.scalars(select(BotInputReceipt).where(
            BotInputReceipt.source.in_(("secret_grant", "secret_change", "peer_connect")),
        )))
        assert not list(await db.scalars(select(BotPeerGrant)))
        assert not list(await db.scalars(select(BotSecretGrant)))
        if domain == "private_peer":
            assert await db.get(BotPrivatePeerPending, event_id) is None
        else:
            assert not (await db.get(BotSecretRequestIndex, event_id)).active
            # Includes ciphertext, revision, revocation, and owner: no key mutation.
            assert await f.service.secret(db, secret_id) == saved_secret
        if domain == "owned_saved":
            assert current.state == "saved" and current.result == value.result
            assert current.continuation == "suppressed" and current.transition is None
        else:
            assert current.state == "stale" and current.result is None

"""Shared retry classification over real domain transactions; not live-provider proof."""

import asyncio
from types import SimpleNamespace

import pytest
import test_bot_private_peers as private_peers
import test_bot_secret_changes as secret_changes
import test_bot_secret_requests as secret_requests
from fastapi import HTTPException
from sqlalchemy import func, select, text
from test_delegated_sessions import finish
from test_product_bot_connection_decisions import ready as connection_ready
from test_product_bot_private_peers import runtime_for
from test_product_credential_execution import admitted_product, credentials, product_database, pytestmark

from moyai.bot_configuration_dispatch import BotConfigurationDispatch
from moyai.bot_configuration_proposals import admission_pending
from moyai.bot_execution_models import BotInputReceipt
from moyai.bot_models import BotChange
from moyai.bot_peer_models import BotPeerGrant, BotPrivatePeerPending
from moyai.bot_resource_models import BotConnectionGrant, BotSecretGrant, BotSecretRequestIndex
from moyai.bot_usage import BotBudgetReached, BotPricesPending, BotUsageService
from moyai.models import Event

__all__ = ["admitted_product", "credentials", "product_database", "pytestmark"]


def test_only_typed_pending_prices_defer_configuration_admission():
    pending = BotPricesPending("Awaiting prices.")
    wrapped = HTTPException(409, "Awaiting prices.")
    wrapped.__cause__ = pending
    assert admission_pending(pending) and admission_pending(wrapped)
    for error in (
        BotBudgetReached("Budget reached."), PermissionError("Authority changed."),
        HTTPException(409, "Awaiting prices."), HTTPException(503, "Service unavailable."),
    ):
        assert not admission_pending(error)


async def resource_snapshot(database):
    async with database.sessions() as db:
        counts = tuple([
            await db.scalar(select(func.count()).select_from(table))
            for table in (BotConnectionGrant, BotSecretGrant, BotPeerGrant, BotChange)
        ])
        secrets = (await db.execute(text(
            "SELECT id, revision, revoked_at FROM moyai.provider_secrets ORDER BY id"
        ))).all()
        return counts, secrets


@pytest.mark.parametrize("domain", ["connection", "personal", "owned_saved", "owned_remove", "private_peer"])
async def test_configuration_retains_pending_price_decision_and_retries_once_through_existing_admission(
    credentials, monkeypatch, domain,
):
    f = credentials
    database = f.product.database
    if domain == "connection":
        state = await connection_ready(f.product)
        await state.service.decide(state.requester, state.event_id, state.body)
        service, identity, scope, source = state.service, state.event_id, state.scope, "connection_grant"
    elif domain == "personal":
        state = await secret_requests.requested(f)
        await secret_requests.approve(f, state)
        service, identity, scope, source = state.requests, state.event_id, f.scope, "secret_grant"
    elif domain in {"owned_saved", "owned_remove"}:
        state = await secret_changes.requested(
            f, "remove" if domain == "owned_remove" else "replace", private=domain == "owned_remove",
        )
        if domain == "owned_saved":
            await secret_changes.save(f, state)
        service, identity, scope, source = state.changes, state.event_id, f.scope, "secret_change"
    else:
        _, _, prepared, identity = await private_peers.requested(runtime_for(f.product), f.product.actor)
        service, scope, source = database.bot_peers.private, prepared.scope, "peer_connect"
    await finish(f.runtime, SimpleNamespace(scope=scope), "Preparing access.")
    async with database.sessions() as db:
        original = service._load(await db.get(Event, identity))
    before = await resource_snapshot(database)
    pending, checked = True, 0
    check = BotUsageService.check

    async def usage_check(self, db, bot_id):
        nonlocal checked
        await check(self, db, bot_id)
        if pending:
            checked += 1
            raise BotPricesPending("Waiting for final usage prices.")

    monkeypatch.setattr(BotUsageService, "check", usage_check)
    for _ in range(2):
        await BotConfigurationDispatch().dispatch(database)
    assert checked == 2, "Every domain must reach the common admission and retain its retryable index."
    assert await resource_snapshot(database) == before
    async with database.sessions() as db:
        assert service._load(await db.get(Event, identity)) == original
        if domain == "private_peer":
            assert await db.get(BotPrivatePeerPending, identity) is not None
        else:
            assert (await db.get(BotSecretRequestIndex, identity)).active
        assert not list(await db.scalars(select(BotInputReceipt).where(BotInputReceipt.source == source)))
    pending = False
    turns = await asyncio.wait_for(asyncio.gather(*(service.apply(identity) for _ in range(2))), 15)
    following, = [turn for turn in turns if turn is not None]
    after = await resource_snapshot(database)
    assert await service.apply(identity) is None
    assert await resource_snapshot(database) == after
    async with database.sessions() as db:
        value = service._load(await db.get(Event, identity))
        if domain in {"owned_saved", "owned_remove"}:
            assert value.state == "saved" and value.continuation == "queued"
            if domain == "owned_saved":
                assert value.result == original.result and after == before
            else:
                assert after != before
        else:
            assert value.state == "applied"
            position = {"connection": 0, "personal": 1, "private_peer": 2}[domain]
            assert after[0][position] == before[0][position] + 1
        receipts = list(await db.scalars(select(BotInputReceipt).where(BotInputReceipt.source == source)))
        assert len(receipts) == 1 and receipts[0].turn_id == following.id
        assert receipts[0].parent_turn_id == scope.turn_id and receipts[0].sender_id == scope.actor_id
        if domain == "private_peer":
            assert await db.get(BotPrivatePeerPending, identity) is None
        else:
            assert not (await db.get(BotSecretRequestIndex, identity)).active

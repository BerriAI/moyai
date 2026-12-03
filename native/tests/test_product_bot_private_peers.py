"""Disposable PostgreSQL races and real product identity; not live-provider E2E."""

import asyncio
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from sqlalchemy import select, text
from test_bot_private_peers import connect, record, requested
from test_bots import create
from test_delegated_sessions import finish
from test_product_automations import admitted_product, product_database, pytestmark

from moyai.bot_contracts import BotControl, BotMemberEdit, BotPermissions
from moyai.bot_execution_models import BotInputReceipt
from moyai.bot_peer_models import BotPeerGrant
from moyai.models import Turn

__all__ = ["admitted_product", "product_database", "pytestmark"]


def runtime_for(product):
    return SimpleNamespace(database=product.database, admission=product.database.admission, security=product.database.security)


async def test_duplicate_dispatch_commits_one_grant_and_one_continuation(admitted_product):
    runtime, actor = runtime_for(admitted_product), admitted_product.actor
    _, _, prepared, event_id = await requested(runtime, actor)
    await finish(runtime, prepared, "Preparing.")
    service = runtime.database.bot_peers.private
    results = await asyncio.wait_for(asyncio.gather(*(service.apply(event_id) for _ in range(3))), 15)
    assert len([turn for turn in results if turn is not None]) == 1
    assert (await record(runtime, event_id)).state == "applied"
    async with runtime.database.sessions() as db:
        assert len(list(await db.scalars(select(BotPeerGrant)))) == 1
        assert len(list(await db.scalars(select(BotInputReceipt)))) == 2
        assert len(list(await db.scalars(select(Turn)))) == 2


@pytest.mark.parametrize("action", ["stop", "restart", "share"])
async def test_lifecycle_and_sharing_race_share_the_grant_transaction_fences(admitted_product, action):
    product = admitted_product
    runtime, actor = runtime_for(product), product.actor
    source, _, prepared, event_id = await requested(runtime, actor)
    await finish(runtime, prepared, "Preparing.")
    async with product.source.begin() as db:
        await db.execute(text(
            "INSERT INTO moyai.users VALUES ('google:other','google','other@example.test','Other',NULL,'c','u')"
        ))
    principal = await product.adapter.current("google:other")
    async with runtime.database.sessions.begin() as db:
        await product.adapter.project_native_user(db, principal)

    async def change():
        if action == "stop":
            return await runtime.database.stop(actor, prepared.scope.session_id)
        if action == "restart":
            return await runtime.database.bots.control(actor, source.id, BotControl(revision=source.revision, action="restart"))
        return await runtime.database.bots.set_member(actor, source.id, BotMemberEdit(
            revision=source.revision, username="other@example.test",
            permissions=BotPermissions(can_use=True), acknowledge_history=True,
        ))

    results = await asyncio.wait_for(asyncio.gather(
        change(), runtime.database.bot_peers.private.apply(event_id), return_exceptions=True,
    ), 15)
    assert all(not isinstance(result, Exception) or isinstance(result, HTTPException)
               and result.status_code == 409 for result in results), results
    state = (await record(runtime, event_id)).state
    assert state in {"applied", "stale"}
    async with runtime.database.sessions() as db:
        assert len(list(await db.scalars(select(BotPeerGrant)))) == int(state == "applied")
        assert len(list(await db.scalars(select(BotInputReceipt)))) == 1 + int(state == "applied")


async def test_opposite_connections_do_not_deadlock_or_rebase_the_losing_intent(admitted_product):
    runtime, actor = runtime_for(admitted_product), admitted_product.actor
    source, target, first, first_id = await requested(runtime, actor)
    _, _, second, second_id = await requested(runtime, actor, source=target, target=source)
    await finish(runtime, first, "Preparing.")
    await finish(runtime, second, "Preparing.")
    service = runtime.database.bot_peers.private
    await asyncio.wait_for(asyncio.gather(service.apply(first_id), service.apply(second_id)), 15)
    assert {(await record(runtime, identity)).state for identity in (first_id, second_id)} == {"applied", "stale"}
    async with runtime.database.sessions() as db:
        assert len(list(await db.scalars(select(BotPeerGrant)))) == 1


@pytest.mark.parametrize("change", ["removed", "shared_identity", "ineligible"])
async def test_product_identity_revocation_prevents_grant(admitted_product, change):
    product = admitted_product
    runtime, actor = runtime_for(product), product.actor
    _, _, prepared, event_id = await requested(runtime, actor)
    await finish(runtime, prepared, "Preparing.")
    async with product.source.begin() as db:
        if change == "removed":
            await db.execute(text("DELETE FROM moyai.users WHERE id=:id"), {"id": actor.id})
        elif change == "shared_identity":
            await db.execute(text("UPDATE moyai.users SET kind='shared' WHERE id=:id"), {"id": actor.id})
        else:
            await db.execute(text("UPDATE moyai.users SET email='outside@external.test' WHERE id=:id"), {"id": actor.id})
    assert await runtime.database.bot_peers.private.apply(event_id) is None
    assert (await record(runtime, event_id)).state == "stale"
    async with runtime.database.sessions() as db:
        assert not list(await db.scalars(select(BotPeerGrant)))


async def test_new_graph_ancestor_is_rejected_without_acquiring_locks_out_of_order(admitted_product, monkeypatch):
    import moyai.bot_private_audience as audience

    runtime, actor = runtime_for(admitted_product), admitted_product.actor
    source, target, upstream = [(await create(runtime, actor, name)).bot for name in ("source", "target", "upstream")]
    original = audience.ancestors
    changed = False

    async def arriving(db, roots):
        nonlocal changed
        identities = await original(db, roots)
        if not changed:
            changed = True
            # Commit on a separate PostgreSQL connection between discovery and
            # lock acquisition, as a concurrent confirmed grant would.
            await connect(runtime, actor, upstream, target)
        return identities

    monkeypatch.setattr(audience, "ancestors", arriving)
    async with runtime.database.sessions.begin() as db:
        with pytest.raises(HTTPException, match="audience changed"):
            await audience.private_pair(db, actor.id, source.id, target.id)

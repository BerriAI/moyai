"""Canonical requester identity and source/target lock serialization."""

import asyncio
import os

import pytest
from fastapi import HTTPException
from sqlalchemy import select, text
from test_bot_peer_requests import decision, request
from test_bot_sharing import admitted_product, sharing
from test_product_bot_access_requests import reader

from moyai.bot_contracts import BotCreate
from moyai.bot_models import BotMembership
from moyai.bot_peer_models import BotPeerGrant, BotPeerRequest
from moyai.bot_peer_request_contracts import BotPeerRequestEdit

__all__ = ["admitted_product", "sharing"]
pytestmark = pytest.mark.skipif(not os.getenv("MOYAI_TEST_POSTGRES"), reason="Disposable PostgreSQL required.")


async def setup(f):
    requester = await reader(f)
    source = (await f.bots.create(requester, BotCreate(name="Source", request_key="source"))).bot
    return requester, source, f.product.database.bot_peer_requests


async def test_retries_cancel_and_approve_serialize_without_partial_grants(sharing):
    f = sharing
    actor, source, service = await setup(f)
    sent = await asyncio.wait_for(asyncio.gather(*(
        service.edit(actor, source.id, f.bot.id, request()) for _ in range(4)
    )), 20)
    assert all(row == sent[0] for row in sent)
    review = (await service.reviews(f.product.actor)).items[0]
    outcomes = await asyncio.wait_for(asyncio.gather(
        service.edit(actor, source.id, f.bot.id, BotPeerRequestEdit(revision=1, action="cancel")),
        service.decide(f.product.actor, f.bot.id, review.id, decision(review)), return_exceptions=True,
    ), 20)
    assert all(not isinstance(r, Exception) or isinstance(r, HTTPException) and r.status_code == 409 for r in outcomes)
    status = await service.status(actor, source.id, f.bot.id)
    async with f.product.database.sessions() as db:
        grant = await db.scalar(select(BotPeerGrant))
        assert bool(grant and not grant.revoked) == (status.state == "granted")
        assert len(list(await db.scalars(select(BotPeerRequest)))) == 1
        assert await db.get(BotMembership, (f.bot.id, actor.id)) is None


@pytest.mark.parametrize("change", ["rename", "removed", "ineligible", "shared"])
async def test_target_review_rechecks_canonical_source_requester(sharing, change):
    f = sharing
    actor, source, service = await setup(f)
    await service.edit(actor, source.id, f.bot.id, request())
    async with f.product.source.begin() as db:
        if change == "rename":
            await db.execute(text("UPDATE moyai.users SET email='renamed@example.test',name='Renamed' WHERE id=:id"), {"id": f.target})
            await db.execute(text("INSERT INTO moyai.users VALUES ('google:replacement','google','reader@example.test','Replacement',NULL,'c','u')"))
        elif change == "removed":
            await db.execute(text("DELETE FROM moyai.users WHERE id=:id"), {"id": f.target})
        elif change == "ineligible":
            await db.execute(text("UPDATE moyai.users SET email='outside@external.test' WHERE id=:id"), {"id": f.target})
        else:
            await db.execute(text("UPDATE moyai.users SET kind='shared' WHERE id=:id"), {"id": f.target})
    review = (await service.reviews(f.product.actor)).items[0]
    if change == "rename":
        assert review.requester_name == "Renamed" and review.requester_username == "renamed@example.test"
        await service.decide(f.product.actor, f.bot.id, review.id, decision(review))
        assert (await service.status(await reader(f), source.id, f.bot.id)).state == "granted"
    else:
        with pytest.raises(HTTPException):
            await service.decide(f.product.actor, f.bot.id, review.id, decision(review))
        async with f.product.database.sessions() as db:
            assert not list(await db.scalars(select(BotPeerGrant)))

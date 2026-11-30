"""Canonical individual accounts and concurrent decisions on PostgreSQL."""

import asyncio
import os

import pytest
from fastapi import HTTPException
from sqlalchemy import select, text
from test_bot_access_requests import decision, pending, request
from test_bot_sharing import admitted_product, sharing

from moyai.bot_access_contracts import BotAccessEdit
from moyai.bot_access_requests import BotAccessRequestsService
from moyai.bot_models import BotAccessRequest, BotMembership

__all__ = ["admitted_product", "sharing"]
pytestmark = pytest.mark.skipif(not os.getenv("MOYAI_TEST_POSTGRES"), reason="Disposable PostgreSQL required.")


async def reader(fixture):
    principal = await fixture.product.adapter.current(fixture.target)
    async with fixture.product.database.sessions.begin() as db:
        return await fixture.product.adapter.project_native_user(db, principal)


async def test_approval_remains_bound_to_canonical_account_after_email_reassignment(sharing):
    f = sharing
    service, requester = BotAccessRequestsService(f.product.database), await reader(f)
    await service.edit(requester, f.bot.id, request())
    async with f.product.source.begin() as db:
        await db.execute(text("UPDATE moyai.users SET email='renamed@example.test',name='Renamed reader' WHERE id=:id"), {"id": f.target})
        await db.execute(text(
            "INSERT INTO moyai.users VALUES "
            "('google:replacement','google','reader@example.test','Other person',NULL,'c','u')"
        ))
    item = await pending(service, f.product.actor, f.bot.id)
    assert item.requester_username == "renamed@example.test" and item.requester_name == "Renamed reader"
    await service.decide(f.product.actor, f.bot.id, item.id, decision(item))
    # A changed canonical identity invalidates the previously admitted login.
    # Re-authentication must recover the same stable recipient, not the old email.
    with pytest.raises(HTTPException) as stale_login:
        await service.status(requester, f.bot.id)
    assert stale_login.value.status_code == 401
    requester = await reader(f)
    assert (await service.status(requester, f.bot.id)).state == "granted"
    async with f.product.database.sessions() as db:
        assert (await db.get(BotMembership, (f.bot.id, f.target))).can_use
        assert await db.get(BotMembership, (f.bot.id, "google:replacement")) is None


@pytest.mark.parametrize("change", ["removed", "ineligible", "shared"])
async def test_source_identity_loss_rejects_approval_without_granting_native_projection(sharing, change):
    f = sharing
    service, requester = BotAccessRequestsService(f.product.database), await reader(f)
    await service.edit(requester, f.bot.id, request())
    item = await pending(service, f.product.actor, f.bot.id)
    async with f.product.source.begin() as db:
        if change == "removed":
            await db.execute(text("DELETE FROM moyai.users WHERE id=:id"), {"id": f.target})
        elif change == "ineligible":
            await db.execute(text("UPDATE moyai.users SET email='reader@outside.test' WHERE id=:id"), {"id": f.target})
        else:
            await db.execute(text("UPDATE moyai.users SET kind='shared' WHERE id=:id"), {"id": f.target})
    with pytest.raises(HTTPException) as invalid:
        await service.decide(f.product.actor, f.bot.id, item.id, decision(item))
    assert invalid.value.status_code == 422
    async with f.product.database.sessions() as db:
        assert await db.get(BotMembership, (f.bot.id, f.target)) is None
        assert (await db.get(BotAccessRequest, item.id)).state == "pending"


async def test_postgres_cancel_and_approve_serialize_without_a_partial_grant(sharing):
    f = sharing
    service, requester = BotAccessRequestsService(f.product.database), await reader(f)
    await service.edit(requester, f.bot.id, request())
    item = await pending(service, f.product.actor, f.bot.id)
    results = await asyncio.gather(
        service.edit(requester, f.bot.id, BotAccessEdit(revision=1, action="cancel")),
        service.decide(f.product.actor, f.bot.id, item.id, decision(item)), return_exceptions=True,
    )
    assert all(not isinstance(r, Exception) or isinstance(r, HTTPException) and r.status_code == 409 for r in results)
    status = await service.status(requester, f.bot.id)
    async with f.product.database.sessions() as db:
        grant = await db.get(BotMembership, (f.bot.id, f.target))
        assert bool(grant and grant.can_use) == (status.state == "granted")
        assert len(list(await db.scalars(select(BotAccessRequest)))) == 1

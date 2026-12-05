"""Canonical identity and concurrent source replies on disposable PostgreSQL."""

import asyncio
import os
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from sqlalchemy import select, text
from test_bot_peer_responses import reply, wait_for_human
from test_bot_peers import grant
from test_bot_sharing import add, admitted_product, sharing
from test_product_bot_access_requests import reader

from moyai.bot_contracts import BotCreate
from moyai.bot_models import BotMembership
from moyai.bot_peer_contracts import BotPeerInput
from moyai.bot_peer_execution import BotPeerExecution
from moyai.bot_peer_responses import BotPeerResponses
from moyai.contracts import NewMessage
from moyai.models import Turn

__all__ = ["admitted_product", "sharing"]
pytestmark = pytest.mark.skipif(not os.getenv("MOYAI_TEST_POSTGRES"), reason="Disposable PostgreSQL required.")


async def waiting(f):
    database, owner = f.product.database, f.product.actor
    await f.bots.set_member(owner, f.bot.id, add())
    target = (await f.bots.create(owner, BotCreate(name="Specialist", request_key="target"))).bot
    added = await database.bot_peers.add(owner, f.bot.id, grant(await f.bots.read(owner, f.bot.id), target))
    requester = await reader(f)
    parent = await database.bot_execution.submit(requester, f.bot.id, NewMessage(prompt="Task", request_key="source"))
    assert (await database.claim_next()).id == parent.id
    prepared = await database.admission.prepare(parent.id)
    sent = await BotPeerExecution(database).send(
        prepared.scope, "peer", BotPeerInput(target_bot_id=target.id, message="Ask for a release decision."),
    )
    assert (await database.claim_next()).id == sent.turn_id
    context = await database.admission.prepare(sent.turn_id)
    await wait_for_human(SimpleNamespace(database=database), context)
    return requester, target, added, parent, sent, context


async def test_postgres_repeated_source_answers_resume_once_without_target_membership(sharing):
    f = sharing
    requester, target, _, parent, sent, context = await waiting(f)
    database = f.product.database
    service = BotPeerResponses(database)
    assert (await service.pending(requester, parent.session_id)).items[0].turn_id == sent.turn_id
    results = await asyncio.wait_for(asyncio.gather(*(
        service.answer(requester, parent.session_id, reply(sent.turn_id)) for _ in range(4)
    )), 20)
    assert len({result.id for result in results}) == 1
    assert results[0].actor_id == f.target
    assert (await database.claim_next()).id == results[0].id
    resumed = await database.admission.prepare(results[0].id)
    assert resumed.scope.product_grant == context.scope.product_grant
    assert resumed.scope.bot.peer == context.scope.bot.peer
    assert resumed.scope.payer_id == context.scope.payer_id
    async with database.sessions() as db:
        assert await db.get(BotMembership, (target.id, requester.id)) is None
        assert len(list(await db.scalars(select(Turn).where(Turn.deferred_results.is_not(None))))) == 1
    with pytest.raises(HTTPException) as hidden:
        await database.session(requester, sent.session_id)
    assert hidden.value.status_code == 404


@pytest.mark.parametrize("change", ["rename", "removed", "ineligible", "shared"])
async def test_changed_canonical_identity_cannot_answer_with_an_old_source_grant(sharing, change):
    f = sharing
    requester, _, _, parent, sent, _ = await waiting(f)
    async with f.product.source.begin() as db:
        if change == "rename":
            await db.execute(text("UPDATE moyai.users SET email='renamed@example.test' WHERE id=:id"), {"id": f.target})
            await db.execute(text(
                "INSERT INTO moyai.users VALUES ('google:replacement','google','reader@example.test','Replacement',NULL,'c','u')"
            ))
        elif change == "removed":
            await db.execute(text("DELETE FROM moyai.users WHERE id=:id"), {"id": f.target})
        elif change == "ineligible":
            await db.execute(text("UPDATE moyai.users SET email='outside@external.test' WHERE id=:id"), {"id": f.target})
        else:
            await db.execute(text("UPDATE moyai.users SET kind='shared' WHERE id=:id"), {"id": f.target})
    service = BotPeerResponses(f.product.database)
    with pytest.raises((HTTPException, PermissionError)):
        await service.answer(requester, parent.session_id, reply(sent.turn_id))
    async with f.product.database.sessions() as db:
        assert not list(await db.scalars(select(Turn).where(Turn.deferred_results.is_not(None))))


async def test_postgres_revocation_serializes_with_source_reply_and_fences_resumed_work(sharing):
    f = sharing
    requester, _, added, parent, sent, _ = await waiting(f)
    database = f.product.database
    service = BotPeerResponses(database)
    results = await asyncio.wait_for(asyncio.gather(
        service.answer(requester, parent.session_id, reply(sent.turn_id)),
        database.bot_peers.revoke(f.product.actor, f.bot.id, added.id, added.revision),
        return_exceptions=True,
    ), 20)
    assert not isinstance(results[1], BaseException)
    if isinstance(results[0], BaseException):
        assert isinstance(results[0], (HTTPException, PermissionError))
    assert (await service.pending(requester, parent.session_id)).items == []
    with pytest.raises((HTTPException, PermissionError)):
        await service.answer(requester, parent.session_id, reply(sent.turn_id))
    if isinstance(results[0], Turn):
        async with database.sessions() as db:
            with pytest.raises((HTTPException, PermissionError)):
                await database.bot_execution.authorize(db, results[0])

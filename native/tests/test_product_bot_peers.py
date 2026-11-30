"""Canonical individual authorization survives peer admission and concurrency."""

import asyncio
import os

import pytest
from fastapi import HTTPException
from sqlalchemy import select
from test_bot_peers import grant
from test_bot_sharing import add, admitted_product, sharing
from test_product_bot_access_requests import reader

from moyai.bot_contracts import BotCreate
from moyai.bot_execution_models import BotInputReceipt
from moyai.bot_peer_contracts import BotPeerInput
from moyai.bot_peer_execution import BotPeerExecution
from moyai.contracts import NewMessage
from moyai.models import Turn

__all__ = ["admitted_product", "sharing"]
pytestmark = pytest.mark.skipif(not os.getenv("MOYAI_TEST_POSTGRES"), reason="Disposable PostgreSQL required.")


async def test_peer_input_keeps_canonical_requester_and_deduplicates_on_postgres(sharing):
    f = sharing
    database, owner = f.product.database, f.product.actor
    await f.bots.set_member(owner, f.bot.id, add())
    target = (await f.bots.create(owner, BotCreate(name="Specialist", request_key="target"))).bot
    await database.bot_peers.add(owner, f.bot.id, grant(await f.bots.read(owner, f.bot.id), target))
    requester = await reader(f)
    parent = await database.bot_execution.submit(requester, f.bot.id, NewMessage(prompt="Task", request_key="source"))
    assert (await database.claim_next()).id == parent.id
    prepared = await database.admission.prepare(parent.id)
    service = BotPeerExecution(database)
    message = BotPeerInput(target_bot_id=target.id, message="Check the release.")
    results = await asyncio.wait_for(asyncio.gather(*(
        service.send(prepared.scope, "canonical-peer", message) for _ in range(4)
    )), 20)
    assert len({item.turn_id for item in results}) == 1
    submitted = results[0]
    assert (await database.claim_next()).id == submitted.turn_id
    context = await database.admission.prepare(submitted.turn_id)
    assert context.scope.actor_id == f.target
    assert context.scope.product_grant == prepared.scope.product_grant
    assert context.scope.payer_id == owner.id
    await database.authorize_scope(context.scope)
    with pytest.raises(HTTPException) as hidden:
        await database.session(requester, submitted.session_id)
    assert hidden.value.status_code == 404
    assert (await service.read(prepared.scope, target.id, submitted.session_id)).messages
    async with database.sessions() as db:
        assert (await db.get(Turn, submitted.turn_id)).actor_id == f.target
        assert len(list(await db.scalars(select(BotInputReceipt).where(BotInputReceipt.source == "peer")))) == 1

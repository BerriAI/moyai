"""Bot controls honor canonical identity and the original admitted sign-in."""

import os

import pytest
import test_product_authority as authority
from fastapi import HTTPException
from sqlalchemy import text
from test_product_identity import request

from moyai.bot_contracts import BotCreate

admitted_product = authority.admitted_product
pytestmark = pytest.mark.skipif(not os.getenv("MOYAI_TEST_POSTGRES"), reason="Disposable PostgreSQL required.")


async def test_bots_preserve_canonical_ids_and_reject_stale_identity(admitted_product):
    product = admitted_product
    bot = await product.database.bots.create(
        product.actor, BotCreate(request_key="canonical", name="Release helper"),
    )
    assert bot.bot.owner_id == product.user_id
    assert len(bot.bot.owner_id) > 200
    await authority.demote(product)
    with pytest.raises(HTTPException):
        await product.database.bots.read(product.actor, bot.bot.id)
    with pytest.raises(HTTPException):
        await product.database.bots.create(
            product.actor, BotCreate(request_key="stale", name="Unauthorized"),
        )


async def test_shared_password_identity_cannot_create_or_enumerate_bots(admitted_product):
    product = admitted_product
    async with product.source.begin() as db:
        await db.execute(text(
            "INSERT INTO moyai.users VALUES ('shared:password:admin','shared','','Shared',NULL,'c','u')"
        ))
    cookie = product.adapter.legacy_security.signer.dumps({"sid": "old-password-session"})
    principal = await product.adapter.authenticate(request(cookie))
    async with product.database.sessions.begin() as db:
        shared = await product.adapter.project_native_user(db, principal)
    assert not principal.individual
    for action in (
        product.database.bots.create(shared, BotCreate(request_key="shared", name="Unauthorized")),
        product.database.bots.list(shared),
    ):
        with pytest.raises(HTTPException) as denied:
            await action
        assert denied.value.status_code == 403

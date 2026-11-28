"""Bot controls honor canonical identity and the original admitted sign-in."""

import os
from types import SimpleNamespace

import pytest
import test_product_authority as authority
from app.db import Store
from app.security import Security as ProductSecurity
from fastapi import HTTPException
from sqlalchemy import text
from test_product_identity import request, settings_for

from moyai.bot_contracts import BotConnectionAdd, BotCreate
from moyai.bot_resource_models import BotConnectionGrant
from moyai.bot_resources import BotConnectionAuthority
from moyai.models import Connection
from moyai.product_connections import ProductConnections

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


async def test_bot_connection_retains_original_canonical_giver_authority(admitted_product, tmp_path):
    product = admitted_product
    settings = settings_for(tmp_path)
    store = Store(settings.data_dir, settings.agent_model)
    product.database.product_connections = ProductConnections(
        SimpleNamespace(
            store_proxy=store, security=ProductSecurity(settings), settings=settings, identity=product.adapter,
        ), product.database,
    )
    try:
        bot = await product.database.bots.create(product.actor, BotCreate(request_key="resource", name="Helper"))
        async with product.database.sessions.begin() as db:
            source = Connection(
                owner_id=product.actor.id, kind="mcp", name="Approved MCP account",
                credential=product.database.security.seal("synthetic-test-token"),
            )
            db.add(source)
            await db.flush()
        grant = await product.database.bot_resources.add(product.actor, bot.bot.id, BotConnectionAdd(
            revision=1, connection_id=source.id, connection_revision=1, acknowledge_access=True,
        ))
        async with product.database.sessions.begin() as db:
            row = await db.get(BotConnectionGrant, grant.id)
            assert row.giver_id == product.user_id and len(row.giver_id) > 200
            assert row.giver_product_version == product.principal.authority_version
            resolved = await product.database.bot_resources.resolve(
                db, bot.bot.id, [BotConnectionAuthority(grant.id, grant.revision)],
            )
            assert resolved[0].giver_id == product.user_id
        await authority.demote(product)
        async with product.database.sessions.begin() as db:
            with pytest.raises(HTTPException):
                await product.database.bot_resources.resolve(
                    db, bot.bot.id, [BotConnectionAuthority(grant.id, grant.revision)],
                )
    finally:
        store.close()

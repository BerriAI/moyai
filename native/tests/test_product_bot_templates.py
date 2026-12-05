"""Canonical identity, source locking and template copies on PostgreSQL."""

import asyncio
import os

import pytest
from fastapi import HTTPException
from sqlalchemy import select
from test_bot_templates import CONTENT
from test_dispatch_capacity import postgres_database
from test_product_authority import admitted_product, demote

from moyai.bot_contracts import BotCreate
from moyai.bot_models import Bot, BotMembership
from moyai.bot_template_contracts import BotTemplateEdit, BotTemplateLinkCreate, BotTemplateStart
from moyai.models import User

__all__ = ["admitted_product", "postgres_database"]
pytestmark = pytest.mark.skipif(not os.getenv("MOYAI_TEST_POSTGRES"), reason="Disposable PostgreSQL required.")


async def ready(database, actor):
    bot = (await database.bots.create(actor, BotCreate(
        request_key="source", name="Release helper", instructions="Review releases.",
    ))).bot
    template = await database.bot_templates.start(actor, bot.id, BotTemplateStart(revision=1, request_key="draft"))
    turn = await database.claim_next()
    scope = (await database.admission.prepare(turn.id)).scope
    assert "Review releases." in await database.bot_templates.draft_instructions(scope, scope.root_run_id)
    await database.bot_templates.save_generated(scope, scope.root_run_id, CONTENT)
    return bot, template, scope


async def test_template_tool_preserves_canonical_requester_authority(admitted_product):
    product = admitted_product
    _, template, scope = await ready(product.database, product.actor)
    assert len(scope.actor_id) > 200 and scope.product_grant == product.principal.grant
    view = await product.database.bot_templates.read(product.actor, template.id)
    assert view.content == CONTENT and view.author_name == product.actor.display_name
    link = await product.database.bot_templates.public_link(product.actor, template.id, BotTemplateLinkCreate(
        revision=2, acknowledge_public=True,
    ))
    await demote(product)
    with pytest.raises((PermissionError, HTTPException)):
        await product.database.bot_templates.save_generated(scope, scope.root_run_id, CONTENT)
    with pytest.raises(HTTPException):
        await product.database.bot_templates.public_link(product.actor, template.id, BotTemplateLinkCreate(
            revision=2, acknowledge_public=True,
        ))
    # The explicitly published immutable snapshot survives later author changes.
    assert product.database.bot_templates.preview_link(link.token).content == CONTENT


async def test_concurrent_template_edits_use_one_reviewed_revision(postgres_database):
    database, actor = postgres_database
    _, template, _ = await ready(database, actor)
    results = await asyncio.gather(*(
        database.bot_templates.edit(actor, template.id, BotTemplateEdit(
            **CONTENT.model_dump(), revision=2,
        ).model_copy(update={"name": name})) for name in ("First edit", "Second edit")
    ), return_exceptions=True)
    assert sum(not isinstance(result, Exception) for result in results) == 1
    assert all(not isinstance(result, Exception) or isinstance(result, HTTPException) and result.status_code == 409
               for result in results)
    assert (await database.bot_templates.read(actor, template.id)).revision == 3


async def test_publication_waits_for_source_sharing_and_then_rejects(postgres_database):
    database, actor = postgres_database
    bot, template, _ = await ready(database, actor)
    async with database.sessions.begin() as db:
        other = User(username="member", display_name="Member", password="unused")
        db.add(other)
        await db.flush()
    pending = None
    try:
        async with database.sessions.begin() as db:
            await db.scalar(select(Bot).where(Bot.id == bot.id).with_for_update())
            db.add(BotMembership(bot_id=bot.id, user_id=other.id, can_use=True, granted_by=actor.id))
            await db.flush()
            pending = asyncio.create_task(database.bot_templates.public_link(actor, template.id, BotTemplateLinkCreate(
                revision=2, acknowledge_public=True,
            )))
            with pytest.raises(TimeoutError):
                await asyncio.wait_for(asyncio.shield(pending), .1)
        with pytest.raises(HTTPException, match="shared access"):
            await asyncio.wait_for(pending, 3)
    finally:
        if pending is not None:
            await asyncio.gather(pending, return_exceptions=True)

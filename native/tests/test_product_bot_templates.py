"""Canonical identity, source locking and template copies on PostgreSQL."""

import os

import pytest
from fastapi import HTTPException
from test_bot_templates import CONTENT
from test_dispatch_capacity import postgres_database
from test_product_authority import admitted_product, demote

from moyai.bot_contracts import BotCreate
from moyai.bot_template_contracts import BotTemplateLinkCreate, BotTemplateStart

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

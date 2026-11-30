"""Canonical payer attribution through the existing inference broker and SQL ledger."""

import os

import pytest
from fastapi import HTTPException
from sqlalchemy import select, text
from test_product_authority import admitted_product, demote
from test_product_identity import google_cookie, request
from test_product_inference import inference, perform

from moyai.bot_contracts import BotCreate, BotMemberEdit, BotPermissions
from moyai.contracts import NewMessage
from moyai.delegation import DelegationService
from moyai.inference_usage import InferenceUsage
from moyai.models import ProductTurnAuthority, Turn
from moyai.product_inference import ProductInferenceRequest

__all__ = ["admitted_product", "inference"]
pytestmark = pytest.mark.skipif(not os.getenv("MOYAI_TEST_POSTGRES"), reason="Disposable PostgreSQL required.")


async def shared_bot(ctx):
    product = ctx.product
    async with product.source.begin() as db:
        await db.execute(text(
            "INSERT INTO moyai.users VALUES ('google:bot-member','google','member@example.test','Member',NULL,'c','u')"
        ))
    cookie, _ = google_cookie(product.adapter, sub="bot-member", email="member@example.test")
    principal = await product.adapter.authenticate(request(cookie))
    async with product.database.sessions.begin() as db:
        member = await product.adapter.project_native_user(db, principal)
    bot = (await product.database.bots.create(
        product.actor, BotCreate(name="Canonical bot", request_key="canonical-runtime"),
    )).bot
    await product.database.bots.set_member(product.actor, bot.id, BotMemberEdit(
        revision=1, username=principal.email, permissions=BotPermissions(can_use=True), acknowledge_history=True,
    ))
    turn = await product.database.bot_execution.submit(
        member, bot.id, NewMessage(prompt="A bounded task.", request_key="member"),
    )
    assert (await product.database.claim_next()).id == turn.id
    prepared = await product.database.admission.prepare(turn.id)
    ctx.scope, ctx.turn = prepared.scope, turn
    return member, bot


@pytest.mark.parametrize("child", [False, True])
async def test_inference_uses_creator_payer_and_preserves_shared_sender(inference, child):
    ctx = inference
    ctx.service.settings.moyai_customer_org_alias = "moyai"
    member, _ = await shared_bot(ctx)
    if child:
        await DelegationService(ctx.product.database).start(ctx.scope, "child", "Bounded child.")
        ctx.turn = await ctx.product.database.claim_next()
        ctx.scope = (await ctx.product.database.admission.prepare(ctx.turn.id)).scope
    response = await perform(ctx)
    assert response.status_code == 200 and len(ctx.calls) == 1
    assert ctx.calls[0]["x-litellm-customer-member-id"] == "moyai:admin@example.test"
    async with ctx.product.database.sessions() as db:
        request_row = await db.scalar(select(ProductInferenceRequest))
        usage = await db.scalar(select(InferenceUsage))
        turn = await db.get(Turn, ctx.turn.id)
        provenance = await db.get(ProductTurnAuthority, turn.id)
        assert request_row.actor_id == usage.actor_id == ctx.product.actor.id
        assert request_row.authority_version == ctx.product.principal.authority_version
        assert turn.actor_id == provenance.actor_id == member.id


async def test_payer_revocation_refuses_new_inference_before_dispatch(inference):
    ctx = inference
    await shared_bot(ctx)
    await demote(ctx.product)
    with pytest.raises((PermissionError, HTTPException)):
        await perform(ctx)
    assert ctx.calls == []
    async with ctx.product.database.sessions() as db:
        assert not list(await db.scalars(select(ProductInferenceRequest)))

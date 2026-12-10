"""Canonical payer attribution through the existing inference broker and SQL ledger."""

import json
import os
from dataclasses import replace
from types import SimpleNamespace

import httpx2
import pytest
from app.security import Security as ProductSecurity
from fastapi import FastAPI, HTTPException
from sqlalchemy import select, text, update
from test_inference_usage import WireStream, payload
from test_product_authority import admitted_product, demote
from test_product_identity import google_cookie, request
from test_product_inference import inference, install_broker_upstream, perform

from moyai.billing.workspace_policy import BillingPolicyEdit, change_policy
from moyai.bot_contracts import BotConnectionAdd, BotCreate, BotMemberEdit, BotPermissions
from moyai.contracts import NewMessage
from moyai.delegation import DelegationService
from moyai.inference_usage import InferenceActivity, InferenceUsage, UsageCapture
from moyai.models import Connection, ProductTurnAuthority, Turn
from moyai.product_connections import ProductConnections
from moyai.product_inference import ProductInferenceRequest
from moyai.product_inference_routes import broker_request, product_inference_routes

__all__ = ["admitted_product", "inference"]
pytestmark = pytest.mark.skipif(not os.getenv("MOYAI_TEST_POSTGRES"), reason="Disposable PostgreSQL required.")


async def shared_bot(ctx, *, connected=False):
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
    if connected:
        # Native MCP grants resolve through the actual product account resolver;
        # this path uses the caller's PostgreSQL transaction, not a source store.
        product.database.product_connections = ProductConnections(SimpleNamespace(
            store_proxy=SimpleNamespace(schema_updates=False), security=ProductSecurity(product.adapter.settings),
            settings=product.adapter.settings, identity=product.adapter,
        ), product.database)
        async with product.database.sessions.begin() as db:
            source = Connection(
                owner_id=product.actor.id, kind="mcp", name="Synthetic bot MCP",
                credential=product.database.security.seal("synthetic-connector-token"),
                read_only=True, policy=json.dumps({
                    "mcp": {"url": "https://tools.example.test/mcp"},
                    "allowed_tools": ["read_record"], "require_approval": True,
                }),
            )
            db.add(source)
            await db.flush()
        await product.database.bot_resources.add(product.actor, bot.id, BotConnectionAdd(
            revision=bot.revision, connection_id=source.id, connection_revision=source.revision,
            acknowledge_access=True, allowed_tools=["read_record"],
        ))
        bot = await product.database.bots.read(product.actor, bot.id)
    await product.database.bots.set_member(product.actor, bot.id, BotMemberEdit(
        revision=bot.revision, username=principal.email, permissions=BotPermissions(can_use=True), acknowledge_history=True,
    ))
    turn = await product.database.bot_execution.submit(
        member, bot.id, NewMessage(prompt="A bounded task.", request_key="member"),
    )
    assert (await product.database.claim_next()).id == turn.id
    prepared = await product.database.admission.prepare(turn.id)
    ctx.scope, ctx.turn = prepared.scope, turn
    return member, bot


async def creator_pays(ctx):
    async with ctx.product.database.sessions.begin() as db:
        await change_policy(db, BillingPolicyEdit(mode="session_creator", revision=0), ctx.product.actor)


@pytest.mark.parametrize("child", [False, True])
@pytest.mark.parametrize("setting", [None, "message_sender", "session_creator"])
async def test_inference_uses_workspace_payer_and_preserves_shared_sender(inference, child, setting):
    ctx, sender_pays = inference, setting != "session_creator"
    ctx.service.settings.moyai_customer_org_alias = "moyai"
    if setting:  # The sender pays until an administrator chooses, and the creator only once one chose that.
        async with ctx.product.database.sessions.begin() as db:
            await change_policy(db, BillingPolicyEdit(mode=setting, revision=0), ctx.product.actor)
    member, _ = await shared_bot(ctx)
    if sender_pays:  # A choice made after a message was taken up does not move it.
        async with ctx.product.database.sessions.begin() as db:
            await change_policy(db, BillingPolicyEdit(mode="session_creator", revision=int(bool(setting))), ctx.product.actor)
    if child:
        await DelegationService(ctx.product.database).start(ctx.scope, "child", "Bounded child.")
        ctx.turn = await ctx.product.database.claim_next()
        ctx.scope = (await ctx.product.database.admission.prepare(ctx.turn.id)).scope
    response = await perform(ctx)
    assert response.status_code == 200 and len(ctx.calls) == 1
    expected = "member@example.test" if sender_pays else "admin@example.test"
    assert ctx.calls[0]["x-litellm-customer-member-id"] == f"moyai:{expected}"
    async with ctx.product.database.sessions() as db:
        request_row = await db.scalar(select(ProductInferenceRequest))
        usage = await db.scalar(select(InferenceUsage))
        turn = await db.get(Turn, ctx.turn.id)
        provenance = await db.get(ProductTurnAuthority, turn.id)
        assert request_row.actor_id == usage.actor_id == (member.id if sender_pays else ctx.product.actor.id)
        expected_version = provenance.authority_version if sender_pays else ctx.product.principal.authority_version
        assert request_row.authority_version == expected_version
        assert turn.actor_id == provenance.actor_id == member.id


async def test_payer_revocation_refuses_new_inference_before_dispatch(inference):
    ctx = inference
    await creator_pays(ctx)
    await shared_bot(ctx)
    await demote(ctx.product)
    with pytest.raises((PermissionError, HTTPException)):
        await perform(ctx)
    assert ctx.calls == []
    async with ctx.product.database.sessions() as db:
        assert not list(await db.scalars(select(ProductInferenceRequest)))


async def send_through_broker(ctx):
    sent = []

    async def upstream(request):
        sent.append(request)
        assert request.headers["authorization"] == "Bearer synthetic-inference-key"
        assert b"synthetic-connector-token" not in request.content
        return httpx2.Response(
            200, stream=WireStream(json.dumps(payload(cost="0.12")).encode()),
            headers={"content-type": "application/json"},
        )

    await install_broker_upstream(ctx, upstream)
    original = httpx2.Request(
        "POST", "https://gateway.invalid/v1/responses",
        json={"model": "test", "input": "A bounded request."},
    )
    activity = InferenceActivity(
        ctx.product.database, ctx.scope, "connected-bot/1",
        logical_identity="connected-bot", foreground=True, requests=1,
    )
    signed = broker_request(ctx.service, original, UsageCapture(activity, "a" * 64, original))
    app = FastAPI()
    app.include_router(product_inference_routes(ctx.service))
    async with httpx2.AsyncClient(transport=httpx2.ASGITransport(app=app)) as client:
        response = await client.send(signed)
    return response, sent


@pytest.mark.parametrize("child", [False, True])
async def test_connected_bot_broker_restores_only_sealed_credentials_and_keeps_payer(inference, child):
    ctx = inference
    await creator_pays(ctx)
    member, _ = await shared_bot(ctx, connected=True)
    if child:
        await DelegationService(ctx.product.database).start(ctx.scope, "child", "Bounded child.")
        ctx.turn = await ctx.product.database.claim_next()
        ctx.scope = (await ctx.product.database.admission.prepare(ctx.turn.id)).scope
    assert ctx.scope.grants[0].credential
    response, sent = await send_through_broker(ctx)
    assert response.status_code == 200 and len(sent) == 1
    async with ctx.product.database.sessions() as db:
        ledger = await db.scalar(select(ProductInferenceRequest))
        assert ledger.actor_id == ctx.product.actor.id
        assert (await db.get(Turn, ctx.turn.id)).actor_id == member.id


@pytest.mark.parametrize("mutation", ["policy", "read_only", "kind", "revision", "resource", "audience", "revoked"])
async def test_bot_broker_does_not_restore_changed_or_revoked_authority(inference, mutation):
    ctx = inference
    await shared_bot(ctx, connected=True)
    grant = ctx.scope.grants[0]
    if mutation == "revoked":
        async with ctx.product.database.sessions.begin() as db:
            await db.execute(update(Connection).where(Connection.id == grant.id).values(enabled=False))
    elif mutation == "audience":
        ctx.scope = replace(ctx.scope, bot=replace(ctx.scope.bot, audience="another-audience"))
    else:
        changes = {
            "policy": {"policy": {**grant.policy, "allowed_tools": ["write_record"]}},
            "read_only": {"read_only": False},
            "kind": {"kind": "github"},
            "revision": {"revision": grant.revision + 1},
            "resource": {"id": "another-resource"},
        }
        ctx.scope = replace(ctx.scope, grants=[replace(grant, **changes[mutation])])
    response, sent = await send_through_broker(ctx)
    assert response.status_code == 403 and not sent

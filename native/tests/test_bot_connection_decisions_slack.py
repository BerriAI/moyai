"""Source routing and audience consent through existing Slack admission."""

import asyncio
import json
import os
from types import SimpleNamespace

import pytest
from app.security import Security as ProductSecurity
from fastapi import HTTPException
from pydantic_ai.capabilities import LocalWorkspace
from pydantic_ai.durable_exec.temporal import PydanticAIPlugin
from pydantic_ai.messages import ModelResponse, ToolCallPart
from sqlalchemy import select, text, update
from temporalio.testing import WorkflowEnvironment
from test_bot_resources import connection
from test_bot_shared_coordinator import bot_slack, shared_bot, slack_sdk
from test_bot_slack_inputs import message, send
from test_bundled_skills_startup import scripted_model
from test_delegated_sessions import finish
from test_product_bot_slack import admitted_product, linked_bot
from test_product_bot_slack_policy import organization_bot, policy
from test_product_bot_slack_policy import send as canonical_send
from test_temporal_capacity import routed_marker

from moyai.bot_connection_contracts import BotConnectionGiveDecision, BotConnectionGrantRequest
from moyai.bot_connection_decisions import PREFIX
from moyai.bot_contracts import BotConnectionRevoke
from moyai.bot_execution_models import BotInputReceipt, BotTurnAuthority
from moyai.bot_resource_models import BotConnectionGrant
from moyai.bot_slack_delivery import BotSlackDelivery
from moyai.bot_slack_models import BotSlackTurnRoute, BotSlackTurnSource
from moyai.models import Connection, Delivery, Event, User
from moyai.product_connections import ProductConnections
from moyai.product_identity import ProductIdentityAdapter
from moyai.runtime import Runtime
from moyai.storage import encrypted_converter
from moyai.stores import NativeStores
from moyai.worker import make_worker
from moyai.workflow import BOT_CLARIFICATIONS_VERSION, TurnWorkflow

__all__ = ["admitted_product", "bot_slack", "linked_bot", "organization_bot", "shared_bot", "slack_sdk"]


async def test_slack_card_has_only_review_link_and_fresh_grant_retains_source_and_read_only(
    runtime, actor, shared_bot,
):
    runtime.settings.public_url = "https://moyai.example.test"
    source = await connection(runtime, actor)
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(Connection).where(Connection.id == source.id).values(
            kind="slack", policy=json.dumps({"require_approval": False, "allowed_tools": ["search"]}),
        ))
    turn = await send(runtime, shared_bot, message())
    assert (await runtime.database.claim_next()).id == turn.id
    prepared = await runtime.admission.prepare(turn.id)
    prepared.scope.bot_clarifications = prepared.scope.bot_coordinator_events = True
    service = runtime.database.bot_connection_decisions
    await service.request(prepared.scope, prepared.scope.root_run_id, BotConnectionGrantRequest(
        kind="slack", reason="Read the requested thread.",
    ))
    async with runtime.database.sessions() as db:
        event = await db.scalar(select(Event).where(Event.identity == PREFIX + turn.id))
    view = await service.review(actor, event.id)
    assert view.state == "pending" and view.slack_required and view.choices[0].read_only
    body = BotConnectionGiveDecision(
        revision=view.revision, bot_revision=view.bot_revision, connection_id=source.id,
        connection_revision=source.revision, acknowledge_access=True, slack_allowed=True,
    )
    for changes, code in (({"slack_allowed": False}, 409), ({"read_only": False}, 422)):
        with pytest.raises(HTTPException) as denied:
            await service.decide(actor, event.id, body.model_copy(update=changes))
        assert denied.value.status_code == code
    await finish(runtime, prepared, "Review the account connection in Moyai.")
    await BotSlackDelivery(runtime).stage()
    async with runtime.database.sessions() as db:
        delivery = await db.scalar(select(Delivery))
        assert delivery is not None
        payload = runtime.security.unseal(delivery.content).decode()
        assert f"#bots/connection-decisions?request={event.id}" in payload
        assert source.id not in payload and source.name not in payload and "synthetic-resource-test-secret" not in payload
    await service.decide(actor, event.id, body)
    following = await service.apply(event.id)
    assert following is not None
    async with runtime.database.sessions() as db:
        saved = await runtime.database.bot_execution.saved(db, following)
        assert saved.slack == prepared.scope.bot.slack
        receipt = await db.get(BotInputReceipt, saved.input_id)
        assert receipt.parent_turn_id == turn.id and receipt.source == "connection_grant"
        grant = await db.get(BotConnectionGrant, saved.resources[0].id)
        assert grant.slack_allowed and grant.read_only and grant.giver_id == actor.id
    assert (await runtime.database.claim_next()).id == following.id
    fresh = await runtime.admission.prepare(following.id)
    async with runtime.database.sessions() as db:
        assert await runtime.database.human_origin(db, fresh.scope) == turn.id


@pytest.mark.skipif(not os.getenv("MOYAI_TEST_POSTGRES"), reason="Disposable PostgreSQL required.")
@pytest.mark.parametrize("revoke_link", [False, True])
async def test_canonical_slack_connection_consent_keeps_verified_individual_giver(
    organization_bot, runtime, monkeypatch, revoke_link,
):
    """Real signed ingress/SQL/workflow; the Slack SDK and model are controlled."""
    ctx, database = organization_bot, organization_bot.product.database
    await policy(ctx)
    product = SimpleNamespace(
        store_proxy=SimpleNamespace(schema_updates=False),
        security=ProductSecurity(ctx.product.adapter.settings),
        settings=ctx.product.adapter.settings, identity=ctx.product.adapter,
    )
    database.product_connections = ProductConnections(product, database)
    account = await connection(ctx.ctx, ctx.member)
    foreign = await connection(ctx.ctx, ctx.product.actor)
    async with database.sessions.begin() as db:
        await db.execute(update(Connection).where(Connection.id.in_([account.id, foreign.id])).values(
            kind="mcp", policy=json.dumps({
                "mcp": {"url": "https://tools.example.test/mcp"},
                "allowed_tools": ["read_record"], "require_approval": True,
            }),
        ))
    turn = await canonical_send(ctx)
    assert ctx.source != ctx.member.id and ctx.member.id != ctx.product.actor.id
    # Per-bot ingress resolves the wire Slack sender before recording the turn.
    assert turn.actor_id == ctx.member.id and await database.bots.list(ctx.member) == []
    async with database.sessions() as db:
        original = await database.bot_execution.saved(db, turn)
        original_bytes = (await db.get(BotTurnAuthority, turn.id)).authority
        assert original.slack.user_id == "UOWNER01" and original.slack.sender_link
        assert original.payer_id == ctx.product.actor.id
        assert await db.get(User, ctx.source) is None

    calls = []

    def respond(_messages, info):
        calls.append("request")
        assert calls == ["request"]
        assert "bot_connection_request" in {tool.name for tool in info.output_tools}
        return ModelResponse(parts=[ToolCallPart(
            "bot_connection_request",
            {"request": {"action": "grant", "kind": "mcp", "reason": "Read the requested release."}},
            tool_call_id="canonical-slack-account",
        )])

    # Match the existing canonical Temporal test's runtime assembly: the
    # identity-only fixture does not bootstrap the full legacy application.
    settings = ctx.product.settings.model_copy(update={"product_mode": "standalone"})
    provision = NativeStores(settings)
    try:
        await provision.start(provision=True)
    finally:
        await provision.close()
    runner = Runtime(settings)
    runner.product_identity = ProductIdentityAdapter(
        ctx.product.adapter.settings, ctx.product.source, schema="moyai", native_engine=runner.database.engine,
    )
    runner.database.product_identity = runner.product_identity
    runner.database.product_connections = ProductConnections(product, runner.database)
    monkeypatch.setattr(runner.database.bot_slack, "client", database.bot_slack.client)
    try:
        await runner.start(
            models={"test": scripted_model(respond)},
            workspace=LocalWorkspace(runtime.settings.data_dir.parent / "computer"), skills_directory="skills",
        )
        assert (await database.claim_next()).id == turn.id
        converter = encrypted_converter(runner.security, runner.objects)
        async with await WorkflowEnvironment.start_local(
            plugins=[PydanticAIPlugin()], data_converter=converter,
        ) as environment:
            runner.client = environment.client
            async with make_worker(runner):
                handle = await environment.client.start_workflow(
                    TurnWorkflow.run, turn.id, id=turn.workflow_id, task_queue=runner.settings.temporal_queue,
                )
                assert (await asyncio.wait_for(handle.result(), 45))["status"] == "completed"
                assert routed_marker(await handle.fetch_history(), BOT_CLARIFICATIONS_VERSION)
        assert calls == ["request"]
        decisions = database.bot_connection_decisions
        async with database.sessions() as db:
            event = await db.scalar(select(Event).where(Event.identity == PREFIX + turn.id))
            value = decisions._load(event)
            assert value.requester.id == ctx.member.id and value.requester.product_grant.user_id == ctx.member.id
        with pytest.raises(HTTPException) as wrong_giver:
            await decisions.review(ctx.product.actor, event.id)
        assert wrong_giver.value.status_code == 404
        view = await decisions.review(ctx.member, event.id)
        assert view.can_decide and view.slack_required
        assert [choice.id for choice in view.choices] == [account.id]
        assert foreign.id not in view.model_dump_json()
        await decisions.decide(ctx.member, event.id, BotConnectionGiveDecision(
            revision=view.revision, bot_revision=view.bot_revision,
            connection_id=account.id, connection_revision=account.revision,
            acknowledge_access=True, slack_allowed=True,
        ))
        if revoke_link:
            async with ctx.product.source.begin() as db:
                await db.execute(text("SELECT pg_advisory_xact_lock(726941, 'moyai'::regnamespace::oid::int)"))
                await db.execute(text(
                    "UPDATE moyai.users SET profile_eligible=0 WHERE id=:source",
                ), {"source": ctx.source})
        following = await decisions.apply(event.id)
        async with database.sessions() as db:
            value = decisions._load(await db.get(Event, event.id))
            assert (await db.get(BotTurnAuthority, turn.id)).authority == original_bytes
            receipts = list(await db.scalars(select(BotInputReceipt).where(BotInputReceipt.source == "connection_grant")))
            grants = list(await db.scalars(select(BotConnectionGrant)))
            if revoke_link:
                assert following is None and value.state == "stale"
                assert receipts == [] and grants == []
                return
            assert following is not None and value.state == "applied"
            assert len(receipts) == len(grants) == 1
            receipt, grant = receipts[0], grants[0]
            assert receipt.sender_id == following.actor_id == grant.giver_id == ctx.member.id
            assert receipt.parent_turn_id == turn.id and following.connector_budget_root == turn.id
            assert following.session_id == turn.session_id
            saved = await database.bot_execution.saved(db, following)
            assert saved.slack == original.slack and saved.payer_id == ctx.product.actor.id
            assert grant.connection_id == account.id and grant.slack_allowed
            assert (await db.get(BotSlackTurnSource, following.id)).inbox_id == saved.slack.inbox_id
            assert (await db.get(BotSlackTurnRoute, following.id)).subscription_id == saved.slack.thread_id
            await database.bot_execution.authorize(db, following)
        assert await decisions.apply(event.id) is None
        # A source-only giver still has the ordinary withdrawal path.
        assert [item.id for item in await database.bot_resources.given(ctx.member)] == [grant.id]
        await database.bot_resources.revoke(
            ctx.member, ctx.bot.bot_id, grant.id, BotConnectionRevoke(revision=grant.revision),
        )
        assert await database.bot_resources.given(ctx.member) == []
        async with database.sessions() as db:
            with pytest.raises(PermissionError):
                await database.bot_execution.authorize(db, following)
    finally:
        await runner.close()

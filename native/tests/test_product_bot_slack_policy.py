"""Real PostgreSQL source admission/ACL regressions; live Slack proof is separate."""

import asyncio
import os

import pytest
import pytest_asyncio
from fastapi import HTTPException
from pydantic_ai import Conversation, ConversationTypeAdapter, DeferredToolRequests
from pydantic_ai.messages import ToolCallPart
from sqlalchemy import delete, select, text
from test_bot_execution import authorize
from test_bot_slack_inputs import intake, message
from test_delegated_sessions import finish
from test_product_bot_slack import admitted_product, linked_bot, slack_sdk
from test_product_identity import google_cookie, request

from moyai.bot_contracts import BotMemberEdit, BotPermissions
from moyai.bot_memory_library import BotMemoryLibrary
from moyai.bot_models import BotMembership, BotSharedCoordinator
from moyai.bot_slack_contracts import BotSlackPolicySelection
from moyai.bot_slack_delivery import BotSlackDelivery
from moyai.bot_slack_models import BotSlackPolicy
from moyai.contracts import NewMessage
from moyai.delegation import DelegationService
from moyai.models import Delivery, Turn

__all__ = ["admitted_product", "linked_bot", "slack_sdk"]
pytestmark = pytest.mark.skipif(not os.getenv("MOYAI_TEST_POSTGRES"), reason="Disposable PostgreSQL required.")


@pytest_asyncio.fixture
async def organization_bot(linked_bot, slack_sdk):
    ctx = linked_bot
    slack_sdk.profile_overrides = {"profile": {"email": "member@example.test", "real_name": "Organization member"}}
    async with ctx.product.source.begin() as db:
        await db.execute(text(
            "INSERT INTO moyai.users(id,kind,email,name,created_at,updated_at) "
            "VALUES('google:org-member','google','member@example.test','Organization member','c','u')"
        ))
        await db.execute(text(
            "UPDATE moyai.users SET linked_user_id='google:org-member',email='member@example.test' WHERE id=:id"
        ), {"id": ctx.source})
    cookie, _ = google_cookie(ctx.product.adapter, sub="org-member", email="member@example.test")
    principal = await ctx.product.adapter.authenticate(request(cookie))
    async with ctx.product.database.sessions.begin() as db:
        ctx.member = await ctx.product.adapter.project_native_user(db, principal)
    return ctx


async def policy(ctx, value="organization_members", **kwargs):
    view = await ctx.product.database.bot_slack.view(ctx.product.actor, ctx.bot.bot_id)
    return await ctx.product.database.bot_slack.select_policy(ctx.product.actor, ctx.bot.bot_id, BotSlackPolicySelection(
        revision=view.revision, sender_policy=value, acknowledge_shared_context=True, **kwargs,
    ))


async def send(ctx, **kwargs):
    return await ctx.product.database.bot_slack_inputs.admit(await intake(
        ctx.product.database, ctx.bot.bot_id, message(kind="message", channel="DIRECT01", **kwargs),
    ))


@pytest.mark.parametrize("legacy", [True, False])
async def test_organization_sender_uses_slack_without_web_membership_or_personal_grants(organization_bot, legacy):
    ctx, database = organization_bot, organization_bot.product.database
    if legacy:
        async with database.sessions.begin() as db:
            await db.execute(delete(BotSharedCoordinator).where(BotSharedCoordinator.bot_id == ctx.bot.bot_id))
    with pytest.raises(HTTPException) as hidden:
        await send(ctx)
    assert hidden.value.status_code == 404
    view = await policy(ctx)
    assert view.sender_policy == "organization_members" and view.organization_policy_available
    turn = await send(ctx)
    source, grants = await authorize(ctx.ctx, turn)
    assert source.slack.policy.sender_policy == "organization_members"
    assert source.slack.policy.revision == 1
    assert source.payer_id == ctx.product.actor.id and turn.actor_id == ctx.member.id and grants == []
    async with database.sessions() as db:
        assert not list(await db.scalars(select(BotMembership)))
    assert await database.bots.list(ctx.member) == []
    for call in (
        database.bots.read(ctx.member, ctx.bot.bot_id),
        database.bots.settings(ctx.member, ctx.bot.bot_id),
        database.bots.sharing(ctx.member, ctx.bot.bot_id),
        database.bot_slack.view(ctx.member, ctx.bot.bot_id),
        database.bot_resources.list(ctx.member, ctx.bot.bot_id),
        database.bot_execution.open(ctx.member, ctx.bot.bot_id),
        database.session(ctx.member, turn.session_id),
        database.bot_execution.submit(ctx.member, ctx.bot.bot_id, NewMessage(prompt="Web bypass", request_key="bypass")),
        BotMemoryLibrary(database, None).listing(ctx.member, ctx.bot.bot_id),
    ):
        with pytest.raises(HTTPException) as denied:
            await call
        assert denied.value.status_code == 404
    assert (await database.claim_next()).id == turn.id
    prepared = await database.admission.prepare(turn.id)
    await finish(ctx.ctx, prepared, "Source-only reply.")


async def test_policy_change_needs_configure_permission_context_consent_and_current_revision(organization_bot):
    ctx, database = organization_bot, organization_bot.product.database
    body = BotSlackPolicySelection(revision=ctx.bot.revision, sender_policy="organization_members")
    with pytest.raises(HTTPException) as consent:
        await database.bot_slack.select_policy(ctx.product.actor, ctx.bot.bot_id, body)
    assert consent.value.status_code == 422
    with pytest.raises(HTTPException) as hidden:
        await database.bot_slack.select_policy(ctx.member, ctx.bot.bot_id, body)
    assert hidden.value.status_code == 404
    sharing = await database.bots.set_member(ctx.product.actor, ctx.bot.bot_id, BotMemberEdit(
        revision=ctx.bot.revision, username="member@example.test", permissions=BotPermissions(can_configure=True),
    ))
    body = body.model_copy(update={"revision": sharing.revision, "acknowledge_shared_context": True})
    results = await asyncio.gather(*(
        database.bot_slack.select_policy(ctx.member, ctx.bot.bot_id, body) for _ in range(2)
    ), return_exceptions=True)
    assert sum(not isinstance(item, Exception) for item in results) == 1
    assert [item.status_code for item in results if isinstance(item, HTTPException)] == [409]
    async with database.sessions() as db:
        assert (await db.get(BotSlackPolicy, ctx.bot.bot_id)).revision == 1
        membership = await db.get(BotMembership, (ctx.bot.bot_id, ctx.member.id))
        assert membership.can_configure and not membership.can_use and not membership.can_share


@pytest.mark.parametrize("setting", ["slack_dm_enabled", "slack_identity_linking_enabled"])
async def test_organization_gate_blocks_configuration_new_inputs_and_saved_authority(organization_bot, setting):
    ctx = organization_bot
    setattr(ctx.product.adapter.settings, setting, False)
    with pytest.raises(HTTPException) as disabled:
        await policy(ctx)
    assert disabled.value.status_code == 409
    setattr(ctx.product.adapter.settings, setting, True)
    await policy(ctx)
    turn = await send(ctx)
    setattr(ctx.product.adapter.settings, setting, False)
    assert not (await ctx.product.database.bot_slack.view(ctx.product.actor, ctx.bot.bot_id)).organization_policy_available
    with pytest.raises((HTTPException, PermissionError)):
        await authorize(ctx.ctx, turn)
    with pytest.raises((HTTPException, PermissionError)):
        await send(ctx, event_id="EvDISABLED", stamp="1795900001.000001")


@pytest.mark.parametrize("change", ["unchanged", "people", "round_trip", "profile"])
async def test_policy_and_identity_revocation_suppress_already_staged_replies(organization_bot, slack_sdk, change):
    ctx, database = organization_bot, organization_bot.product.database
    await policy(ctx)
    turn = await send(ctx)
    assert (await database.claim_next()).id == turn.id
    await finish(ctx.ctx, await database.admission.prepare(turn.id), "Do not deliver after revocation.")
    delivery = BotSlackDelivery(ctx.ctx)
    await delivery.stage()
    row, = await delivery.pending()
    if change == "profile":
        async with ctx.product.source.begin() as db:
            await db.execute(text("UPDATE moyai.users SET profile_eligible=0 WHERE id=:id"), {"id": ctx.source})
    elif change != "unchanged":
        await policy(ctx, "people_with_access")
        if change == "round_trip":
            await policy(ctx)
    await delivery.deliver(row)
    async with database.sessions() as db:
        assert (await db.get(Delivery, row.id)).status == ("sent" if change == "unchanged" else "suppressed")
    assert len(slack_sdk.messages) == (1 if change == "unchanged" else 0)


async def test_organization_approval_controls_stay_bound_to_the_original_sender(organization_bot):
    ctx, database = organization_bot, organization_bot.product.database
    await policy(ctx)
    turn = await send(ctx)
    assert (await database.claim_next()).id == turn.id
    prepared = await database.admission.prepare(turn.id)
    pending = DeferredToolRequests(approvals=[ToolCallPart("create_issue", {}, tool_call_id="approval-1")])
    assert await database.save_result(
        prepared.scope, output="", workspace=None, usage={}, deferred=True,
        conversation=ConversationTypeAdapter.dump_json(Conversation(deferred_tool_requests=pending)).decode(),
    )
    async with ctx.product.source.begin() as db:
        await db.execute(text(
            "INSERT INTO moyai.users(id,kind,email,name,linked_user_id,created_at,updated_at,"
            "profile_eligible,profile_checked_at,link_status,link_method) "
            "SELECT 'slack:TLOCAL01:UOTHER01','slack','admin@example.test','Other sender',:owner,"
            "created_at,updated_at,profile_eligible,profile_checked_at,link_status,link_method "
            "FROM moyai.users WHERE id=:source"
        ), {"owner": ctx.product.user_id, "source": ctx.source})
    with pytest.raises(HTTPException) as denied:
        await send(ctx, root="1795900000.000001", event_id="EvOTHER", stamp="1795900001.000001",
                   user="UOTHER01", text=f"approve {turn.id} approval-1")
    assert denied.value.status_code == 403
    resumed = await send(ctx, root="1795900000.000001", event_id="EvAPPROVE", stamp="1795900002.000001",
                         text=f"approve {turn.id} approval-1")
    saved, _ = await authorize(ctx.ctx, resumed)
    assert saved.slack == prepared.scope.bot.slack
    assert resumed.actor_id == ctx.member.id


async def test_policy_revocation_fences_managed_children_and_approval_continuations(organization_bot):
    ctx, database = organization_bot, organization_bot.product.database
    await policy(ctx)
    turn = await send(ctx)
    assert (await database.claim_next()).id == turn.id
    prepared = await database.admission.prepare(turn.id)
    await DelegationService(database).start(prepared.scope, "child", "Inspect documentation.")
    child = await database.claim_next()
    child_prepared = await database.admission.prepare(child.id)
    assert child_prepared.scope.bot.slack.policy == prepared.scope.bot.slack.policy
    pending = DeferredToolRequests(approvals=[ToolCallPart("create_issue", {}, tool_call_id="approval-1")])
    assert await database.save_result(
        prepared.scope, output="", workspace=None, usage={}, deferred=True,
        conversation=ConversationTypeAdapter.dump_json(Conversation(deferred_tool_requests=pending)).decode(),
    )
    await policy(ctx, "people_with_access")
    await policy(ctx)  # Restoring the same choice cannot revive its old receipts.
    with pytest.raises((HTTPException, PermissionError)):
        await database.authorize_scope(child_prepared.scope)
    with pytest.raises((HTTPException, PermissionError)):
        await send(ctx, root="1795900000.000001", event_id="EvAPPROVE", stamp="1795900001.000001",
                   text=f"approve {turn.id} approval-1")
    async with database.sessions() as db:
        assert len(list(await db.scalars(select(Turn)))) == 2

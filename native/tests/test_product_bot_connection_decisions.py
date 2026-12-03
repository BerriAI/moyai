"""Canonical identity and real PostgreSQL fences; supplementary to app proof."""

import asyncio
import json
import os
from datetime import datetime, timedelta
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from sqlalchemy import select, text, update
from test_bot_authority_fences_postgres import blocked_by, cancel_remaining
from test_bot_execution import active_bot
from test_bot_inference import shared_bot
from test_bots import create
from test_delegated_sessions import finish
from test_product_authority import admitted_product
from test_product_inference import inference, perform

from moyai import bot_connection_decisions
from moyai.bot_configuration_dispatch import BotConfigurationDispatch
from moyai.bot_connection_contracts import (
    BotConnectionGiveDecision,
    BotConnectionGrantRequest,
    BotConnectionRemoveDecision,
    BotConnectionRemoveRequest,
)
from moyai.bot_connection_decisions import PREFIX
from moyai.bot_contracts import BotConnectionRevoke, BotMemberEdit, BotPermissions
from moyai.bot_execution_models import BotInputReceipt, BotTurnAuthority
from moyai.bot_models import Bot
from moyai.bot_resource_models import BotConnectionGrant, BotSecretRequestIndex
from moyai.bot_usage import BotBudgetEdit, BotPricesPending, BotUsageService
from moyai.inference_usage import InferenceUsage
from moyai.models import Connection, Event, Turn, User
from moyai.product_inference import ProductInferenceRequest

__all__ = ["admitted_product", "inference"]
pytestmark = pytest.mark.skipif(not os.getenv("MOYAI_TEST_POSTGRES"), reason="Disposable PostgreSQL required.")


async def ready(product, *, limit_usd=None):
    context = SimpleNamespace(product=product)
    member, bot = await shared_bot(context, connected=True)
    runtime = SimpleNamespace(database=product.database, security=product.database.security)
    async with product.database.sessions.begin() as db:
        account = Connection(
            owner_id=member.id, kind="mcp", name="Requester's MCP", read_only=True,
            credential=product.database.security.seal("synthetic-account-token"),
            policy=json.dumps({
                "mcp": {"url": "https://tools.example.test/mcp"},
                "allowed_tools": ["read_record"], "require_approval": True,
            }),
        )
        db.add(account)
        await db.flush()
    if limit_usd is not None:
        current = await product.database.bots.read(product.actor, bot.id)
        await BotUsageService(product.database).edit(product.actor, bot.id, BotBudgetEdit(
            revision=current.revision, limit_usd=limit_usd,
        ))
    scope = context.scope
    scope.bot_clarifications = scope.bot_coordinator_events = True
    service = product.database.bot_connection_decisions
    request = BotConnectionGrantRequest(kind="mcp", connection_id=account.id, reason="Inspect the requested data.")
    results = await asyncio.gather(*[service.request(scope, scope.root_run_id, request) for _ in range(2)])
    assert results[0] == results[1]
    async with product.database.sessions() as db:
        event = await db.scalar(select(Event).where(Event.identity == PREFIX + scope.turn_id))
    view = await service.review(member, event.id)
    assert [choice.id for choice in view.choices] == [account.id]
    assert view.choices[0].endpoint == "https://tools.example.test/mcp"
    body = BotConnectionGiveDecision(
        revision=view.revision, bot_revision=view.bot_revision,
        connection_id=account.id, connection_revision=account.revision, acknowledge_access=True,
    )
    return SimpleNamespace(
        product=product, runtime=runtime, requester=member, bot=bot, scope=scope,
        service=service, account=account, event_id=event.id, body=body,
    )


async def approve(state):
    await state.service.decide(state.requester, state.event_id, state.body)
    await finish(state.runtime, SimpleNamespace(scope=state.scope), "Preparing access.")


async def state_value(state):
    async with state.product.database.sessions() as db:
        return state.service._load(await db.get(Event, state.event_id))


async def test_concurrent_consent_and_dispatch_commit_one_canonical_grant_and_fresh_receipt(admitted_product):
    state = await ready(admitted_product)
    choices = await asyncio.wait_for(asyncio.gather(*[
        state.service.decide(state.requester, state.event_id, state.body) for _ in range(2)
    ], return_exceptions=True), 10)
    assert sum(result is None for result in choices) == 1
    assert sum(isinstance(result, HTTPException) and result.status_code == 409 for result in choices) == 1
    await finish(state.runtime, SimpleNamespace(scope=state.scope), "Preparing access.")
    async with state.product.database.sessions() as db:
        original = (await db.get(BotTurnAuthority, state.scope.turn_id)).authority
    results = await asyncio.wait_for(asyncio.gather(*[state.service.apply(state.event_id) for _ in range(2)]), 10)
    following = next(result for result in results if result is not None)
    assert sum(result is not None for result in results) == 1
    async with state.product.database.sessions() as db:
        grants = list(await db.scalars(select(BotConnectionGrant).where(BotConnectionGrant.giver_id == state.requester.id)))
        assert len(grants) == 1 and grants[0].giver_product_version == state.requester.product_grant.authority_version
        saved = await state.product.database.bot_execution.saved(db, following)
        receipt = await db.get(BotInputReceipt, saved.input_id)
        assert receipt.source == "connection_grant" and receipt.parent_turn_id == state.scope.turn_id
        assert (await db.get(BotTurnAuthority, state.scope.turn_id)).authority == original
    assert (await state.product.database.claim_next()).id == following.id
    fresh = await state.product.database.admission.prepare(following.id)
    async with state.product.database.sessions() as db:
        assert await state.product.database.human_origin(db, fresh.scope) == state.scope.turn_id


async def test_connection_rotation_serializes_with_grant_and_never_admits_stale_credentials(admitted_product):
    state = await ready(admitted_product)
    await approve(state)
    task = None
    try:
        async with state.product.database.sessions.begin() as db:
            await db.execute(update(Connection).where(Connection.id == state.account.id).values(revision=2))
            task = asyncio.create_task(state.service.apply(state.event_id))
            async with asyncio.timeout(5):
                while True:
                    # PostgreSQL caches statistics snapshots inside this held
                    # writer transaction; each observation must be fresh.
                    await db.execute(text("SELECT pg_stat_clear_snapshot()"))
                    if await db.scalar(text(
                        "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() "
                        "AND wait_event_type='Lock' AND query LIKE '%moyai_connections%')"
                    )):
                        break
                    assert not task.done()
                    await asyncio.sleep(0.01)
        assert await asyncio.wait_for(task, 5) is None
    finally:
        if task is not None and not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
    assert (await state_value(state)).state == "stale"
    async with state.product.database.sessions() as db:
        assert not list(await db.scalars(select(BotConnectionGrant).where(
            BotConnectionGrant.giver_id == state.requester.id,
        )))
        assert not list(await db.scalars(select(BotInputReceipt).where(BotInputReceipt.source == "connection_grant")))


async def test_canonical_identity_change_fences_consent_and_dispatch(admitted_product):
    state = await ready(admitted_product)
    await approve(state)
    async with state.product.source.begin() as db:
        await db.execute(text("SELECT pg_advisory_xact_lock(726941, 'moyai'::regnamespace::oid::int)"))
        await db.execute(text("DELETE FROM moyai.users WHERE id=:id"), {"id": state.requester.id})
    assert await state.service.apply(state.event_id) is None
    assert (await state_value(state)).state == "stale"
    async with state.product.database.sessions() as db:
        assert not list(await db.scalars(select(BotConnectionGrant).where(
            BotConnectionGrant.giver_id == state.requester.id,
        )))


async def test_revocation_immediately_fences_newly_admitted_receipt(admitted_product):
    state = await ready(admitted_product)
    await approve(state)
    following = await state.service.apply(state.event_id)
    assert following is not None
    value = await state_value(state)
    assert value.result is not None
    await state.product.database.bot_resources.revoke(
        state.requester, state.bot.id, value.result.grant_id, BotConnectionRevoke(revision=value.result.grant_revision),
    )
    async with state.product.database.sessions.begin() as db:
        with pytest.raises(PermissionError):
            await state.product.database.bot_execution.authorize(db, await db.get(Turn, following.id))


async def test_independent_reviews_share_requester_fence_without_updating_identity(admitted_product, monkeypatch):
    state = await ready(admitted_product)
    database = admitted_product.database
    other_bot = (await create(state.runtime, admitted_product.actor, "independent-review")).bot
    await database.bots.set_member(admitted_product.actor, other_bot.id, BotMemberEdit(
        revision=other_bot.revision, user_id=state.requester.id,
        permissions=BotPermissions(can_use=True), acknowledge_history=True,
    ))
    _, prepared = await active_bot(
        SimpleNamespace(database=database, admission=database.admission), state.requester, other_bot.id,
    )
    prepared.scope.bot_clarifications = prepared.scope.bot_coordinator_events = True
    await state.service.request(prepared.scope, prepared.scope.root_run_id, BotConnectionGrantRequest(
        kind="mcp", connection_id=state.account.id, reason="Review access for another bot.",
    ))
    async with database.sessions() as db:
        other = await db.scalar(select(Event).where(Event.identity == PREFIX + prepared.scope.turn_id))
        identity_version = await db.scalar(text(
            "SELECT xmin::text FROM moyai_users WHERE id=:id"
        ), {"id": state.requester.id})
    entered, release = asyncio.Event(), asyncio.Event()
    choices = state.service._choices
    first = second = None

    async def held_choices(*args):
        result = await choices(*args)
        if asyncio.current_task() is first:
            entered.set()
            await release.wait()
        return result

    monkeypatch.setattr(state.service, "_choices", held_choices)
    try:
        first = asyncio.create_task(state.service.review(state.requester, state.event_id))
        await asyncio.wait_for(entered.wait(), 10)
        second = asyncio.create_task(state.service.review(state.requester, other.id))
        reviewed = await asyncio.wait_for(asyncio.shield(second), 10)
        assert reviewed.can_decide and [choice.id for choice in reviewed.choices] == [state.account.id]
        assert not first.done(), "An unrelated bot's review must finish while the first review holds its fences."
        release.set()
        assert (await asyncio.wait_for(first, 10)).can_decide
    finally:
        release.set()
        await cancel_remaining(first, second)
    async with database.sessions() as db:
        assert await db.scalar(text(
            "SELECT xmin::text FROM moyai_users WHERE id=:id"
        ), {"id": state.requester.id}) == identity_version


@pytest.mark.parametrize("operation", ["consent", "apply"])
@pytest.mark.parametrize("expired", [False, True])
async def test_connection_expiry_is_rechecked_after_real_account_lock_wait(
    admitted_product, monkeypatch, operation, expired,
):
    state = await ready(admitted_product)
    database = admitted_product.database
    if operation == "apply":
        await state.service.decide(state.requester, state.event_id, state.body)
    await finish(state.runtime, SimpleNamespace(scope=state.scope), "Reviewing account access.")
    expiry = datetime.fromisoformat((await state_value(state)).expires_at)
    clock = [expiry - timedelta(seconds=1)]

    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return clock[0]

    monkeypatch.setattr(bot_connection_decisions, "datetime", Clock)
    deciding = None
    try:
        async with database.sessions.begin() as holder:
            # Hold the selected account, not a synthetic sleep or source fence.
            await holder.get(Connection, state.account.id, with_for_update=True)
            pid = await holder.scalar(text("SELECT pg_backend_pid()"))
            deciding = asyncio.create_task(
                state.service.decide(state.requester, state.event_id, state.body)
                if operation == "consent" else state.service.apply(state.event_id)
            )
            await blocked_by(holder, deciding, pid)
            if expired:
                clock[0] = expiry
        if expired and operation == "consent":
            with pytest.raises(HTTPException, match="expired") as denied:
                await asyncio.wait_for(deciding, 15)
            assert denied.value.status_code == 409
        else:
            result = await asyncio.wait_for(deciding, 15)
            if operation == "apply":
                assert (result is None) == expired
    finally:
        await cancel_remaining(deciding)
    value = await state_value(state)
    assert value.state == (
        "pending" if expired and operation == "consent" else
        "stale" if expired else "ready" if operation == "consent" else "applied"
    )
    if expired:
        assert value.result is None
        if operation == "consent":
            assert value.selection is None and value.revision == state.body.revision
    elif operation == "consent":
        assert await state.service.apply(state.event_id) is not None
    # Retrying cannot revive expired consent or duplicate successful admission.
    assert await state.service.apply(state.event_id) is None
    async with database.sessions() as db:
        grants = list(await db.scalars(select(BotConnectionGrant).where(
            BotConnectionGrant.giver_id == state.requester.id,
        )))
        receipts = list(await db.scalars(select(BotInputReceipt).where(BotInputReceipt.source == "connection_grant")))
        assert len(grants) == len(receipts) == int(not expired)


@pytest.mark.parametrize("first", ["reviewer", "disable"])
async def test_removal_reviewer_identity_is_fenced_before_waiting_for_original_requesters_bot(
    admitted_product, monkeypatch, first,
):
    product = admitted_product
    database = product.database
    context = SimpleNamespace(product=product)
    reviewer, bot = await shared_bot(context, connected=True)
    runtime = SimpleNamespace(database=database, admission=database.admission, security=database.security)
    await finish(runtime, SimpleNamespace(scope=context.scope), "Done.")
    current = await database.bots.read(product.actor, bot.id)
    await database.bots.set_member(product.actor, bot.id, BotMemberEdit(
        revision=current.revision, user_id=reviewer.id,
        permissions=BotPermissions(can_use=True, can_configure=True), acknowledge_history=True,
    ))
    _, prepared = await active_bot(runtime, product.actor, bot.id, key="request-removal")
    prepared.scope.bot_clarifications = prepared.scope.bot_coordinator_events = True
    async with database.sessions() as db:
        grant = await db.scalar(select(BotConnectionGrant).where(BotConnectionGrant.bot_id == bot.id))
    service = database.bot_connection_decisions
    await service.request(prepared.scope, prepared.scope.root_run_id, BotConnectionRemoveRequest(
        grant_id=grant.id, grant_revision=grant.revision, reason="Review removal of this account.",
    ))
    await finish(runtime, prepared, "Confirm removal.")
    async with database.sessions() as db:
        event = await db.scalar(select(Event).where(Event.identity == PREFIX + prepared.scope.turn_id))
    view = await service.review(reviewer, event.id)
    assert view.can_decide and reviewer.id != prepared.scope.actor_id
    body = BotConnectionRemoveDecision(
        revision=view.revision, bot_revision=view.bot_revision, grant_id=grant.id,
        grant_revision=grant.revision, acknowledge_removal=True,
    )
    entered = asyncio.get_running_loop().create_future()
    source = service._source
    deciding = disabling = None

    async def observed_source(db, *args, **kwargs):
        if asyncio.current_task() is deciding and not entered.done():
            entered.set_result(await db.scalar(text("SELECT pg_backend_pid()")))
        return await source(db, *args, **kwargs)

    async def disable_reviewer():
        async with database.sessions.begin() as db:
            await db.execute(update(User).where(User.id == reviewer.id).values(enabled=False))
            return (await db.get(Event, event.id)).kind

    monkeypatch.setattr(service, "_source", observed_source)
    try:
        async with database.sessions.begin() as holder:
            await holder.get(Bot, bot.id, with_for_update=True)
            if first == "disable":
                await holder.execute(update(User).where(User.id == reviewer.id).values(enabled=False))
            pid = await holder.scalar(text("SELECT pg_backend_pid()"))
            deciding = asyncio.create_task(service.decide(reviewer, event.id, body))
            await blocked_by(holder, deciding, pid)
            if first == "reviewer":
                # The reviewer is waiting on Bot while retaining its identity
                # fence; a concurrent disable cannot commit ahead of removal.
                reviewer_pid = await asyncio.wait_for(asyncio.shield(entered), 5)
                disabling = asyncio.create_task(disable_reviewer())
                await blocked_by(holder, disabling, reviewer_pid)
            else:
                assert not entered.done(), "A pending disable must fence the reviewer before the source bot."
        if first == "disable":
            with pytest.raises(HTTPException) as denied:
                await asyncio.wait_for(deciding, 10)
            assert denied.value.status_code == 401
        else:
            result, state_at_disable = await asyncio.wait_for(asyncio.gather(deciding, disabling), 10)
            assert result is None and state_at_disable == "bot_connection_decision.applied"
    finally:
        await cancel_remaining(deciding, disabling)
    async with database.sessions() as db:
        assert not (await db.get(User, reviewer.id)).enabled
        assert (await db.get(BotConnectionGrant, grant.id)).revoked == (first == "reviewer")
        assert service._load(await db.get(Event, event.id)).state == ("applied" if first == "reviewer" else "pending")
        assert not list(await db.scalars(select(BotInputReceipt).where(BotInputReceipt.source == "connection_grant")))


@pytest.mark.parametrize("account_changed", [False, True])
async def test_unpriced_usage_retains_consent_until_reconciled_then_admits_once_or_rejects_changed_account(
    inference, account_changed,
):
    state = await ready(inference.product, limit_usd="1")
    database = inference.product.database
    inference.scope = state.scope
    assert (await perform(inference, cost=None)).status_code == 200
    await approve(state)
    original = await state_value(state)
    assert original.state == "ready"
    async with database.sessions() as db:
        with pytest.raises(BotPricesPending):
            await BotUsageService(database).check(db, state.bot.id)
    dispatch = BotConfigurationDispatch()
    for _ in range(2):
        await dispatch.dispatch(database)
    assert await state_value(state) == original
    async with database.sessions() as db:
        assert (await db.get(BotSecretRequestIndex, state.event_id)).active
        assert not list(await db.scalars(select(BotConnectionGrant).where(
            BotConnectionGrant.giver_id == state.requester.id,
        )))
        assert not list(await db.scalars(select(BotInputReceipt).where(BotInputReceipt.source == "connection_grant")))
    # Same ledger fields as receipt recovery; no second ledger or model call.
    async with database.sessions.begin() as db:
        await db.execute(update(ProductInferenceRequest).where(
            ProductInferenceRequest.turn_id == state.scope.turn_id,
        ).values(cost_usd="0.25", cost_source="gateway"))
        await db.execute(update(InferenceUsage).where(
            InferenceUsage.turn_id == state.scope.turn_id,
        ).values(cost_usd="0.25", cost_status="actual", cost_source="gateway"))
        if account_changed:
            await db.execute(update(Connection).where(Connection.id == state.account.id).values(revision=2))
    await asyncio.wait_for(asyncio.gather(*[
        BotConfigurationDispatch().dispatch(database) for _ in range(2)
    ]), 15)
    value = await state_value(state)
    assert value.state == ("stale" if account_changed else "applied")
    assert await state.service.apply(state.event_id) is None
    async with database.sessions() as db:
        grants = list(await db.scalars(select(BotConnectionGrant).where(
            BotConnectionGrant.giver_id == state.requester.id,
        )))
        receipts = list(await db.scalars(select(BotInputReceipt).where(BotInputReceipt.source == "connection_grant")))
        assert len(grants) == len(receipts) == int(not account_changed)
        assert not (await db.get(BotSecretRequestIndex, state.event_id)).active
        if not account_changed:
            assert receipts[0].sender_id == state.requester.id and receipts[0].parent_turn_id == state.scope.turn_id
            assert value.result.grant_id == grants[0].id and value.result.turn_id == receipts[0].turn_id
    assert len(inference.calls) == 1

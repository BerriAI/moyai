"""Account decisions exercise real admission; controlled SDK tests are supplementary."""

import json
from dataclasses import replace
from datetime import datetime, timedelta
from types import SimpleNamespace

import pytest
from fastapi import FastAPI, HTTPException
from httpx import ASGITransport, AsyncClient
from pydantic_ai import Agent, Conversation, DeferredToolRequests
from pydantic_ai.messages import ModelResponse, ToolCallPart
from pydantic_ai.models.function import FunctionModel
from sqlalchemy import select, update
from test_bot_execution import active_bot, share
from test_bot_resources import access, connection
from test_bots import create, person
from test_delegated_sessions import finish

from moyai.agent import Authority
from moyai.bot_configuration_dispatch import BotConfigurationDispatch
from moyai.bot_connection_contracts import (
    BotConnectionDeclineDecision,
    BotConnectionGiveDecision,
    BotConnectionGrantRequest,
    BotConnectionRemoveDecision,
    BotConnectionRemoveRequest,
)
from moyai.bot_connection_decisions import PREFIX
from moyai.bot_connection_routes import routes
from moyai.bot_connection_tools import BotConnectionTools
from moyai.bot_contracts import BotMemberEdit, BotMemberRemove, BotPermissions
from moyai.bot_execution_models import BotInputReceipt, BotTurnAuthority
from moyai.bot_models import Bot, BotChange
from moyai.bot_resource_models import BotConnectionGrant, BotSecretRequestIndex
from moyai.bot_tool_placement import BotToolPlacement
from moyai.contracts import RunScope
from moyai.delegation import DelegationService
from moyai.effects import EffectReceipts
from moyai.models import Connection, Effect, Event, Message, Turn, User


async def requested(runtime, actor, *, private=False, count=1, request=None, bot=None):
    bot = bot or (await create(runtime, actor)).bot
    requester = actor if private else await person(runtime)
    if not private:
        await share(runtime, actor, bot, requester)
    sources = [await connection(runtime, requester) for _ in range(count)]
    turn, prepared = await active_bot(runtime, requester, bot.id)
    prepared.scope.bot_clarifications = prepared.scope.bot_coordinator_events = True
    service = runtime.database.bot_connection_decisions
    request = request or BotConnectionGrantRequest(kind="github", reason="Inspect the requested release.")
    text = await service.request(prepared.scope, prepared.scope.root_run_id, request)
    async with runtime.database.sessions() as db:
        event = await db.scalar(select(Event).where(Event.identity == PREFIX + turn.id))
    assert f"#bots/connection-decisions?request={event.id}" in text
    return SimpleNamespace(
        service=service, bot=bot, requester=requester, sources=sources, prepared=prepared, event_id=event.id,
        request=request,
    )


async def record(runtime, state):
    async with runtime.database.sessions() as db:
        return state.service._load(await db.get(Event, state.event_id))


async def approve(state):
    view = await state.service.review(state.requester, state.event_id)
    source = state.sources[0]
    body = BotConnectionGiveDecision(
        revision=view.revision, bot_revision=view.bot_revision,
        connection_id=source.id, connection_revision=source.revision, acknowledge_access=True,
    )
    await state.service.decide(state.requester, state.event_id, body)
    return body


@pytest.mark.parametrize("private", [False, True])
async def test_consent_admits_fresh_attributed_input_without_refreshing_old_authority(runtime, actor, private):
    state = await requested(runtime, actor, private=private)
    service, before = state.service, state.prepared.scope
    async with runtime.database.sessions() as db:
        original = (await db.get(BotTurnAuthority, before.turn_id)).authority
    assert (await record(runtime, state)).state == ("ready" if private else "pending")
    if not private:
        with pytest.raises(HTTPException) as hidden:
            await service.review(actor, state.event_id)
        assert hidden.value.status_code == 404
        await approve(state)
    assert await service.apply(state.event_id) is None
    await finish(runtime, state.prepared, "Preparing account access.")
    following = await service.apply(state.event_id)
    assert following is not None and await service.apply(state.event_id) is None
    assert (await record(runtime, state)).state == "applied"
    async with runtime.database.sessions() as db:
        assert (await db.get(BotTurnAuthority, before.turn_id)).authority == original
        assert not (await db.get(BotSecretRequestIndex, state.event_id)).active
        authority = await runtime.database.bot_execution.saved(db, following)
        receipt = await db.get(BotInputReceipt, authority.input_id)
        assert receipt.source == "connection_grant" and receipt.parent_turn_id == before.turn_id
        assert following.connector_budget_root == before.turn_id
        assert following.actor_id == state.requester.id and authority.payer_id == actor.id
        assert len(authority.resources) == 1
        row = await db.get(BotConnectionGrant, authority.resources[0].id)
        assert row.giver_id == state.requester.id and row.connection_id == state.sources[0].id
        message = await db.scalar(select(Message).where(Message.identity == "user:" + following.id))
        assert message.role == "system" and message.author_id is None
        audit = await db.scalar(select(BotChange).where(BotChange.action == "grant_connection"))
        detail = json.loads(runtime.security.unseal(audit.detail))
        assert detail["consent_policy"] == ("private-creator-v1" if private else "explicit-giver-v1")
        assert "synthetic-resource-test-secret" not in json.dumps(detail)
    with pytest.raises(PermissionError):
        async with runtime.database.sessions() as db:
            await runtime.database.authorize_scope(before, db=db)
    assert (await runtime.database.claim_next()).id == following.id
    fresh = await runtime.admission.prepare(following.id)
    async with runtime.database.sessions() as db:
        assert await runtime.database.human_origin(db, fresh.scope) == before.turn_id


async def test_only_requester_can_consent_to_own_exact_account_and_current_restrictions(runtime, actor):
    state = await requested(runtime, actor)
    foreign = await connection(runtime, actor)
    shared = await connection(runtime, state.requester)
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(Connection).where(Connection.id == shared.id).values(shared=True))
    view = await state.service.review(state.requester, state.event_id)
    assert [choice.id for choice in view.choices] == [state.sources[0].id]
    assert not view.choices_truncated and view.can_decide
    assert "synthetic-resource-test-secret" not in view.model_dump_json()
    good = BotConnectionGiveDecision(
        revision=view.revision, bot_revision=view.bot_revision, connection_id=state.sources[0].id,
        connection_revision=1, acknowledge_access=True,
    )
    for changes, status in (
        ({"connection_id": foreign.id}, 403), ({"connection_id": shared.id}, 404),
        ({"connection_revision": 99}, 409), ({"bot_revision": 99}, 409), ({"revision": 99}, 409),
        ({"acknowledge_access": False}, 409), ({"allowed_tools": ["delete_repository"]}, 422),
    ):
        with pytest.raises(HTTPException) as denied:
            await state.service.decide(state.requester, state.event_id, good.model_copy(update=changes))
        assert denied.value.status_code == status
    with pytest.raises(HTTPException) as forbidden:
        await state.service.decide(actor, state.event_id, good)
    assert forbidden.value.status_code == 404
    with pytest.raises(HTTPException) as settings:
        await runtime.database.bot_resources.add(state.requester, state.bot.id, access(
            state.sources[0], revision=view.bot_revision,
        ))
    assert settings.value.status_code == 403
    await state.service.decide(state.requester, state.event_id, BotConnectionDeclineDecision(revision=view.revision))
    assert (await record(runtime, state)).state == "declined"
    assert (await state.service.listing(state.requester)).items == []
    assert await state.service.apply(state.event_id) is None


@pytest.mark.parametrize("count", [0, 2, 51])
async def test_private_selection_requires_one_unambiguous_complete_choice(runtime, actor, count):
    state = await requested(runtime, actor, private=True, count=count)
    assert (await record(runtime, state)).state == "pending"
    view = await state.service.review(actor, state.event_id)
    assert len(view.choices) == min(count, 50)
    assert view.choices_truncated == (count > 50)


@pytest.mark.parametrize("private", [False, True])
@pytest.mark.parametrize("change", ["stop", "expiry", "rotation", "identity", "audience"])
async def test_ready_decision_rechecks_source_identity_account_and_audience(runtime, actor, private, change):
    state = await requested(runtime, actor, private=private)
    if not private:
        await approve(state)
    await finish(runtime, state.prepared, "Preparing access.")
    if change == "stop":
        await runtime.database.stop(state.requester, state.prepared.scope.session_id)
    elif change == "audience":
        other = await person(runtime, "new-viewer")
        await share(runtime, actor, await runtime.database.bots.read(actor, state.bot.id), other)
    else:
        async with runtime.database.sessions.begin() as db:
            if change == "rotation":
                await db.execute(update(Connection).where(Connection.id == state.sources[0].id).values(
                    credential=runtime.security.seal("rotated"),  # fingerprint catches missing revision updates too
                ))
            elif change == "identity":
                await db.execute(update(User).where(User.id == state.requester.id).values(auth_version=99))
            else:
                event, index, value = await state.service._event(db, state.event_id)
                value.expires_at = "2000-01-01T00:00:00+00:00"
                state.service._save(event, index, value)
    assert await state.service.apply(state.event_id) is None
    assert (await record(runtime, state)).state == "stale"
    async with runtime.database.sessions() as db:
        assert not list(await db.scalars(select(BotConnectionGrant)))
        assert not (await db.get(BotSecretRequestIndex, state.event_id)).active


async def test_private_consent_rechecks_transitive_peer_audience(runtime, actor):
    from test_bot_peers import grant

    upstream = (await create(runtime, actor, "upstream")).bot
    target = (await create(runtime, actor, "target")).bot
    await runtime.database.bot_peers.add(actor, upstream.id, grant(upstream, target))
    state = await requested(runtime, actor, private=True, bot=target)
    await finish(runtime, state.prepared, "Preparing access.")
    other = await person(runtime)
    upstream = await runtime.database.bots.read(actor, upstream.id)
    await share(runtime, actor, upstream, other)
    assert await state.service.apply(state.event_id) is None
    assert (await record(runtime, state)).state == "stale"


async def test_grant_waits_for_children_and_uncertain_effects_and_rolls_back_failed_admission(runtime, actor, monkeypatch):
    state = await requested(runtime, actor)
    await approve(state)
    delegated = await DelegationService(runtime.database).start(state.prepared.scope, "child", "Inspect release.")
    await finish(runtime, state.prepared, "Preparing access.")
    assert await state.service.apply(state.event_id) is None
    child = await runtime.database.claim_next()
    assert child.session_id == delegated["session_id"]
    await finish(runtime, await runtime.admission.prepare(child.id), "Done.")
    async with runtime.database.sessions.begin() as db:
        effect = Effect(
            session_id=state.prepared.scope.session_id, turn_id=state.prepared.scope.turn_id,
            actor_id=state.requester.id, tool_name="external_write", id="uncertain", state="review_required",
            arguments="{}", fingerprint="uncertain", reconciliation_required=True,
        )
        db.add(effect)
        await db.flush()
        effect_id = effect.id
    assert await state.service.apply(state.event_id) is None
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(Effect).where(Effect.id == effect_id).values(state="failed"))

    async def fail(*_args, **_kwargs):
        raise RuntimeError("Admission unavailable")

    with monkeypatch.context() as patch:
        patch.setattr(runtime.database.bot_execution, "continue_after_configuration", fail)
        with pytest.raises(RuntimeError, match="Admission unavailable"):
            await state.service.apply(state.event_id)
    assert (await record(runtime, state)).state == "ready"
    async with runtime.database.sessions() as db:
        assert not list(await db.scalars(select(BotConnectionGrant)))
    await BotConfigurationDispatch().dispatch(runtime.database)
    assert (await record(runtime, state)).state == "applied"


async def test_removal_confirmation_revokes_immediately_with_children_without_continuing(runtime, actor):
    bot = (await create(runtime, actor)).bot
    source = await connection(runtime, actor)
    grant = await runtime.database.bot_resources.add(actor, bot.id, access(source))
    _, prepared = await active_bot(runtime, actor, bot.id)
    prepared.scope.bot_clarifications = prepared.scope.bot_coordinator_events = True
    service = runtime.database.bot_connection_decisions
    assert [item.id for item in await service.inventory(prepared.scope, prepared.scope.root_run_id)] == [grant.id]
    await service.request(prepared.scope, prepared.scope.root_run_id, BotConnectionRemoveRequest(
        grant_id=grant.id, grant_revision=grant.revision, reason="Remove this account.",
    ))
    async with runtime.database.sessions() as db:
        event = await db.scalar(select(Event).where(Event.identity == PREFIX + prepared.scope.turn_id))
    assert not (await service.review(actor, event.id)).can_decide
    await DelegationService(runtime.database).start(prepared.scope, "child", "Inspect release.")
    await finish(runtime, prepared, "Confirm account removal.")
    view = await service.review(actor, event.id)
    body = BotConnectionRemoveDecision(
        revision=view.revision, bot_revision=view.bot_revision, grant_id=grant.id,
        grant_revision=grant.revision, acknowledge_removal=True,
    )
    for changed in ({"grant_revision": 99}, {"acknowledge_removal": False}):
        with pytest.raises(HTTPException):
            await service.decide(actor, event.id, body.model_copy(update=changed))
    await service.decide(actor, event.id, body)
    assert (await service.review(actor, event.id)).state == "applied"
    async with runtime.database.sessions() as db:
        assert (await db.get(BotConnectionGrant, grant.id)).revoked
        assert len(list(await db.scalars(select(Turn)))) == 2  # parent and existing child, no new turn
    assert await service.apply(event.id) is None
    with pytest.raises(HTTPException):
        await service.decide(actor, event.id, body)


async def test_no_silent_replacement_and_private_source_refresh(runtime, actor):
    state = await requested(runtime, actor)
    view = await state.service.review(state.requester, state.event_id)
    async with runtime.database.sessions.begin() as db:
        bot = await db.get(Bot, state.bot.id)
        await runtime.database.bot_resources._give_in(db, state.requester, bot, access(
            state.sources[0], revision=view.bot_revision,
        ), consent="explicit-giver-v1")
    with pytest.raises((HTTPException, PermissionError)):
        await approve(state)
    async with runtime.database.sessions.begin() as db:
        cached = await db.get(Connection, state.sources[0].id)
        await db.execute(update(Connection).where(Connection.id == cached.id).values(
            enabled=False,
        ).execution_options(synchronize_session=False))
        assert cached.enabled
        with pytest.raises(HTTPException):
            await runtime.database.bot_resources.owned_source(db, state.requester.id, cached.id)


@pytest.mark.parametrize("change", ["legacy", "child", "peer", "goal", "run"])
async def test_ineligible_contexts_cannot_create_configuration_intents(runtime, actor, change):
    bot = (await create(runtime, actor)).bot
    _, prepared = await active_bot(runtime, actor, bot.id)
    scope = prepared.scope
    scope.bot_clarifications = scope.bot_coordinator_events = True
    run_id = scope.root_run_id
    if change == "legacy":
        scope.bot_clarifications = False
    elif change == "child":
        scope.delegation_depth = 1
    elif change == "peer":
        scope.bot = replace(scope.bot, peer=SimpleNamespace())
    elif change == "goal":
        scope.goal_generation = 1
    else:
        run_id = "not-root"
    service = runtime.database.bot_connection_decisions
    assert not await service.available(scope, run_id)
    with pytest.raises(HTTPException):
        await service.request(scope, run_id, BotConnectionGrantRequest(kind="github", reason="Need access."))
    async with runtime.database.sessions() as db:
        assert not list(await db.scalars(select(BotSecretRequestIndex)))


async def test_public_sdk_output_records_card_and_ends_step_without_approval_or_grant(runtime, actor):
    bot = (await create(runtime, actor)).bot
    _, prepared = await active_bot(runtime, actor, bot.id)
    prepared.scope.bot_clarifications = prepared.scope.bot_coordinator_events = True
    capability = BotConnectionTools(runtime.database.bot_connection_decisions)
    calls = 0

    def respond(_messages, info):
        nonlocal calls
        calls += 1
        assert "bot_connection_request" in {tool.name for tool in info.output_tools}
        assert "bot_connection_grants" in {tool.name for tool in info.function_tools}
        return ModelResponse(parts=[ToolCallPart(
            "bot_connection_request", {"request": {"action": "grant", "kind": "mcp", "reason": "Read the requested data."}},
            tool_call_id="connect",
        )])

    agent = Agent(
        FunctionModel(respond), deps_type=RunScope, output_type=[str, DeferredToolRequests, capability.output],
        capabilities=[Authority(runtime.database), BotToolPlacement(), EffectReceipts(runtime.database), capability],
    )
    result = await agent.run(
        prepared.prompt, deps=prepared.scope, run_id=prepared.scope.root_run_id,
        conversation=Conversation(conversation_id=prepared.scope.conversation_id),
    )
    assert calls == 1 and isinstance(result.output, str) and "#bots/connection-decisions?request=" in result.output
    async with runtime.database.sessions() as db:
        assert not list(await db.scalars(select(BotConnectionGrant)))
        assert not list(await db.scalars(select(Effect)))
        assert await db.scalar(select(Event.id).where(Event.kind == "bot_connection_decision.pending"))


async def test_typed_routes_return_every_domain_field_and_hide_another_requesters_card(runtime, actor):
    state = await requested(runtime, actor)
    current = [state.requester]
    app = FastAPI()
    app.include_router(routes(runtime.database, lambda: current[0]))
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        listing = await client.get("/api/bot-connection-decisions", params={"session_id": state.prepared.scope.session_id})
        expected = await state.service.review(state.requester, state.event_id)
        assert listing.json() == {"items": [expected.model_dump(mode="json")], "next_cursor": None}
        path = f"/api/bot-connection-decisions/{state.event_id}"
        response = await client.get(path)
        assert response.json() == expected.model_dump(mode="json")
        assert response.headers["Cache-Control"] == "no-store"
        current[0] = actor
        assert (await client.get(path)).status_code == 404
        assert (await client.get("/api/bot-connection-decisions")).json()["items"] == []
        current[0] = state.requester
        assert (await client.post(path + "/decide", json={"decision": {
            "action": "decline", "revision": expected.revision,
        }})).json()["state"] == "declined"
    document = app.openapi()
    assert document["paths"]["/api/bot-connection-decisions"]["get"]["operationId"] == "listBotConnectionDecisions"
    assert document["paths"]["/api/bot-connection-decisions/{request_id}"]["get"]["operationId"] == "getBotConnectionDecision"
    assert document["paths"]["/api/bot-connection-decisions/{request_id}/decide"]["post"]["operationId"] == "decideBotConnectionDecision"


async def test_listing_skips_revoked_removal_access_without_hiding_another_card_or_losing_cursor(runtime, actor):
    valid = await requested(runtime, actor)
    await finish(runtime, valid.prepared, "Waiting for consent.")
    bot = (await create(runtime, actor, "removal")).bot
    source = await connection(runtime, actor)
    grant = await runtime.database.bot_resources.add(actor, bot.id, access(source))
    shared = await runtime.database.bots.set_member(actor, bot.id, BotMemberEdit(
        revision=2, username=valid.requester.username,
        permissions=BotPermissions(can_use=True, can_configure=True), acknowledge_history=True,
    ))
    _, prepared = await active_bot(runtime, valid.requester, bot.id)
    prepared.scope.bot_clarifications = prepared.scope.bot_coordinator_events = True
    await valid.service.request(prepared.scope, prepared.scope.root_run_id, BotConnectionRemoveRequest(
        grant_id=grant.id, grant_revision=grant.revision, reason="Remove this account.",
    ))
    await finish(runtime, prepared, "Review removal.")
    async with runtime.database.sessions() as db:
        hidden = await db.scalar(select(Event).where(Event.identity == PREFIX + prepared.scope.turn_id))
    assert (await valid.service.review(valid.requester, hidden.id)).can_decide
    await runtime.database.bots.remove_member(actor, bot.id, BotMemberRemove(
        revision=shared.revision, user_id=valid.requester.id,
    ))
    with pytest.raises(HTTPException) as denied:
        await valid.service.review(valid.requester, hidden.id)
    assert denied.value.status_code == 404
    page = await valid.service.listing(valid.requester, limit=2)
    assert [item.id for item in page.items] == [valid.event_id]
    assert page.items[0].can_decide and page.next_cursor is None
    first = await valid.service.listing(valid.requester, limit=1)
    assert first.items == [] and first.next_cursor == hidden.id
    following = await valid.service.listing(valid.requester, before=first.next_cursor, limit=1)
    assert [item.id for item in following.items] == [valid.event_id]
    assert following.next_cursor is None


@pytest.mark.parametrize("status", [409, 429, 503])
async def test_listing_does_not_hide_non_authorization_review_failures(runtime, actor, monkeypatch, status):
    state = await requested(runtime, actor)

    async def unavailable(_actor, _identity):
        raise HTTPException(status, "Review unavailable.")

    monkeypatch.setattr(state.service, "review", unavailable)
    with pytest.raises(HTTPException) as failure:
        await state.service.listing(state.requester)
    assert failure.value.status_code == status


@pytest.mark.parametrize("tamper", ["authority", "parent", "fingerprint", "lineage", "grant"])
async def test_saved_account_continuation_rejects_replaced_authority_receipt_and_grant(runtime, actor, tamper):
    state = await requested(runtime, actor, private=True)
    await finish(runtime, state.prepared, "Preparing access.")
    following = await state.service.apply(state.event_id)
    assert following is not None
    async with runtime.database.sessions.begin() as db:
        receipt = await db.scalar(select(BotInputReceipt).where(BotInputReceipt.turn_id == following.id))
        if tamper == "authority":
            binding = await db.get(BotTurnAuthority, following.id)
            binding.authority = (await db.get(BotTurnAuthority, state.prepared.scope.turn_id)).authority
        elif tamper == "parent":
            receipt.parent_turn_id = None
        elif tamper == "fingerprint":
            receipt.fingerprint = "changed"
        elif tamper == "lineage":
            (await db.get(Turn, following.id)).connector_budget_root = None
        else:
            event, index, value = await state.service._event(db, state.event_id)
            value.result.grant_revision += 1
            state.service._save(event, index, value)
    async with runtime.database.sessions() as db:
        with pytest.raises(PermissionError):
            await runtime.database.bot_execution.saved(db, await db.get(Turn, following.id))


async def test_expiry_while_admission_waits_rolls_back_grant_and_fresh_input_together(runtime, actor, monkeypatch):
    from moyai import bot_connection_decisions

    state = await requested(runtime, actor, private=True)
    await finish(runtime, state.prepared, "Preparing access.")
    expiry = datetime.fromisoformat((await record(runtime, state)).expires_at)
    clock = [expiry - timedelta(seconds=1)]

    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return clock[0]

    continuation = runtime.database.bot_execution.continue_after_configuration

    async def waited(*args, **kwargs):
        result = await continuation(*args, **kwargs)
        clock[0] = expiry
        return result

    monkeypatch.setattr(bot_connection_decisions, "datetime", Clock)
    monkeypatch.setattr(runtime.database.bot_execution, "continue_after_configuration", waited)
    assert await state.service.apply(state.event_id) is None
    assert (await record(runtime, state)).state == "stale"
    async with runtime.database.sessions() as db:
        assert not list(await db.scalars(select(BotConnectionGrant)))
        assert not list(await db.scalars(select(BotInputReceipt).where(BotInputReceipt.source == "connection_grant")))

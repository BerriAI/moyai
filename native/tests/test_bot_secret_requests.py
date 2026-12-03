"""Canonical identity/PostgreSQL checks; supplementary to actual-app E2E."""

import asyncio
from types import SimpleNamespace

import pytest
from app.credentials import Capability
from fastapi import HTTPException
from sqlalchemy import select, text
from test_bot_secret_grants import (
    admitted_product,
    credentials,
    fresh,
    handle,
    product_database,
    pytestmark,
    ready,
    secret,
)
from test_delegated_sessions import finish

from moyai.bot_contracts import BotCreate
from moyai.bot_execution_models import BotInputReceipt, BotTurnAuthority
from moyai.bot_resource_models import BotSecretGrant, BotSecretRequestIndex
from moyai.bot_secret_requests import PREFIX, BotSecretRequestDecision, BotSecretRequestInput
from moyai.models import Event, Message

__all__ = ["admitted_product", "credentials", "product_database", "pytestmark"]


def request_body():
    return BotSecretRequestInput(
        capability=Capability(provider="generic", name="release-token"),
        reason="Use the release service for the requested task.",
    )


async def requested(f, *, private=False):
    if private:
        await finish(f.runtime, SimpleNamespace(scope=f.scope), "Ready.")
        bot = (await f.product.database.bots.create(
            f.product.actor, BotCreate(name="Private release bot", request_key="private-release"),
        )).bot
        saved = await secret(f, f.product.actor)
        state = SimpleNamespace(bot=bot, member=f.product.actor, secret=saved, grants=f.vault.bot_grants)
    else:
        state = await ready(f)
    await fresh(f, state)
    f.scope.bot_clarifications = f.scope.bot_coordinator_events = True
    requests = state.grants.requests
    await requests.request(f.scope, f.scope.root_run_id, request_body())
    async with f.product.database.sessions() as db:
        event = await db.scalar(select(Event).where(Event.identity == PREFIX + f.scope.turn_id))
    state.event_id, state.requests = event.id, requests
    return state


async def approve(f, state):
    view = await state.requests.review(state.member, state.event_id)
    body = BotSecretRequestDecision(
        revision=view.revision, bot_revision=view.bot_revision,
        secret_id=state.secret["id"], secret_revision=state.secret["revision"], acknowledge_access=True,
    )
    await state.requests.decide(state.member, view.id, revision=view.revision, approval=body)
    return body


async def record(f, state):
    async with f.product.database.sessions() as db:
        return state.requests._load(await db.get(Event, state.event_id))


@pytest.mark.parametrize("private", [False, True])
async def test_grant_commits_with_fresh_input_and_retains_original_human_lineage(credentials, private):
    f = credentials
    state = await requested(f, private=private)
    before = f.scope
    async with f.product.database.sessions() as db:
        sealed = (await db.get(BotTurnAuthority, before.turn_id)).authority
    if private:
        assert (await record(f, state)).state == "ready"
    else:
        assert (await record(f, state)).state == "pending"
        with pytest.raises(HTTPException) as hidden:
            await state.requests.review(f.product.actor, state.event_id)
        assert hidden.value.status_code == 404
        await approve(f, state)
    assert await state.requests.apply(state.event_id) is None
    await finish(f.runtime, SimpleNamespace(scope=f.scope), "Preparing access.")
    following = await state.requests.apply(state.event_id)
    assert following is not None and await state.requests.apply(state.event_id) is None
    assert (await record(f, state)).state == "applied"
    assert (await state.requests.review(state.member, state.event_id)).state == "applied"
    async with f.product.database.sessions() as db:
        assert (await db.get(BotTurnAuthority, before.turn_id)).authority == sealed
        assert not (await db.get(BotSecretRequestIndex, state.event_id)).active
        saved = await f.product.database.bot_execution.saved(db, following)
        receipt = await db.get(BotInputReceipt, saved.input_id)
        assert receipt.parent_turn_id == before.turn_id and receipt.source == "secret_grant"
        assert len(saved.secrets) == 1 and following.connector_budget_root == before.turn_id
        message = await db.scalar(select(Message).where(Message.identity == "user:" + following.id))
        assert message.role == "system" and message.author_id is None
    assert (await f.product.database.claim_next()).id == following.id
    f.scope = (await f.product.database.admission.prepare(following.id)).scope
    async with f.product.database.sessions() as db:
        assert await f.product.database.human_origin(db, f.scope) == before.turn_id
    result = await handle(f, state.secret["id"])
    assert "synthetic-granted-secret" in (await f.service.materialize(f.scope, [result["request_id"]]))[0]["value"]


async def test_requester_consent_is_exact_and_cannot_select_another_persons_resource(credentials):
    f = credentials
    state = await requested(f)
    outsider_secret = await secret(f, f.product.actor)
    view = await state.requests.review(state.member, state.event_id)
    assert [choice.id for choice in view.choices] == [state.secret["id"]]
    body = BotSecretRequestDecision(
        revision=view.revision, bot_revision=view.bot_revision, secret_id=state.secret["id"],
        secret_revision=state.secret["revision"], acknowledge_access=True,
    )
    for changes, code in (
        ({"secret_id": outsider_secret["id"]}, 404), ({"secret_revision": 99}, 409),
        ({"bot_revision": 99}, 409), ({"acknowledge_access": False}, 409),
    ):
        with pytest.raises(HTTPException) as denied:
            await state.requests.decide(state.member, view.id, revision=view.revision, approval=body.model_copy(update=changes))
        assert denied.value.status_code == code
        assert (await record(f, state)).state == "pending"
    await state.requests.decide(state.member, view.id, revision=view.revision, approval=None)
    assert (await record(f, state)).state == "declined"
    with pytest.raises(HTTPException):
        await state.requests.decide(state.member, view.id, revision=view.revision, approval=body)
    assert await state.requests.apply(view.id) is None


@pytest.mark.parametrize("private", [False, True])
@pytest.mark.parametrize("change", ["stop", "expiry", "rotation", "identity"])
async def test_pending_or_ready_request_cannot_outlive_its_source_or_review(credentials, private, change):
    f = credentials
    state = await requested(f, private=private)
    if not private:
        await approve(f, state)
    await finish(f.runtime, SimpleNamespace(scope=f.scope), "Preparing access.")
    if change == "stop":
        await f.product.database.stop(state.member, f.scope.session_id)
    elif change == "identity":
        async with f.product.source.begin() as db:
            await db.execute(text("DELETE FROM moyai.users WHERE id=:id"), {"id": state.member.id})
    elif change == "rotation":
        async with f.product.source.begin() as db:
            await db.execute(text("UPDATE moyai.provider_secrets SET revision=revision+1 WHERE id=:id"), {"id": state.secret["id"]})
    else:
        async with f.product.database.sessions.begin() as db:
            event = await db.get(Event, state.event_id)
            index = await db.get(BotSecretRequestIndex, state.event_id)
            value = state.requests._load(event)
            value.expires_at = "2000-01-01T00:00:00+00:00"
            state.requests._save(event, index, value)
        view = await state.requests.review(state.member, state.event_id)
        assert not view.can_decide and "expired" in view.status
    assert await state.requests.apply(state.event_id) is None
    assert (await record(f, state)).state == "stale"
    async with f.product.database.sessions() as db:
        assert not list(await db.scalars(select(BotSecretGrant)))
        assert not (await db.get(BotSecretRequestIndex, state.event_id)).active


async def test_duplicate_dispatch_and_audit_failure_cannot_split_grant_from_continuation(credentials, monkeypatch):
    f = credentials
    state = await requested(f, private=True)
    await finish(f.runtime, SimpleNamespace(scope=f.scope), "Preparing access.")
    audit = state.grants._audit

    async def fail(*_args):
        raise RuntimeError("audit unavailable")

    monkeypatch.setattr(state.grants, "_audit", fail)
    with pytest.raises(RuntimeError, match="audit unavailable"):
        await state.requests.apply(state.event_id)
    assert (await record(f, state)).state == "ready"
    async with f.product.database.sessions() as db:
        assert not list(await db.scalars(select(BotSecretGrant)))
    monkeypatch.setattr(state.grants, "_audit", audit)
    results = await asyncio.wait_for(asyncio.gather(*(state.requests.apply(state.event_id) for _ in range(3))), 15)
    assert sum(result is not None for result in results) == 1


async def test_private_audience_is_rechecked_when_applying_and_not_assumed_from_ownership(credentials):
    from moyai.bot_contracts import BotMemberEdit, BotPermissions
    from moyai.bot_models import BotMembership

    f = credentials
    state = await requested(f)
    # Making the owner the sender does not make this already-shared bot private.
    await finish(f.runtime, SimpleNamespace(scope=f.scope), "Pending member request.")
    await fresh(f, state, actor=f.product.actor)
    f.scope.bot_clarifications = f.scope.bot_coordinator_events = True
    await secret(f, f.product.actor)
    await state.requests.request(f.scope, f.scope.root_run_id, request_body())
    async with f.product.database.sessions() as db:
        event = await db.scalar(select(Event).where(Event.identity == PREFIX + f.scope.turn_id))
        assert state.requests._load(event).state == "pending"
    await finish(f.runtime, SimpleNamespace(scope=f.scope), "Pending owner request.")
    # A distinct private bot becomes shared after its intent was selected.
    bot = (await f.product.database.bots.create(
        f.product.actor, BotCreate(name="Private then shared", request_key="private-then-shared"),
    )).bot
    await fresh(f, SimpleNamespace(bot=bot, member=f.product.actor))
    f.scope.bot_clarifications = f.scope.bot_coordinator_events = True
    await state.requests.request(f.scope, f.scope.root_run_id, request_body())
    async with f.product.database.sessions() as db:
        event = await db.scalar(select(Event).where(Event.identity == PREFIX + f.scope.turn_id))
        assert state.requests._load(event).state == "ready"
    await finish(f.runtime, SimpleNamespace(scope=f.scope), "Preparing.")
    principal = await f.product.adapter.current(state.member.id)
    await f.product.database.bots.set_member(f.product.actor, bot.id, BotMemberEdit(
        revision=bot.revision, username=principal.email,
        permissions=BotPermissions(can_use=True), acknowledge_history=True,
    ))
    assert await state.requests.apply(event.id) is None
    async with f.product.database.sessions() as db:
        assert state.requests._load(await db.get(Event, event.id)).state == "stale"
        assert await db.get(BotMembership, (bot.id, state.member.id)) is not None
        assert not list(await db.scalars(select(BotSecretGrant)))


async def test_sdk_output_ends_step_without_deferred_input_and_keeps_request_idempotent(credentials):
    from pydantic_ai import Agent, Conversation, DeferredToolRequests
    from pydantic_ai.messages import ModelResponse, ToolCallPart
    from pydantic_ai.models.function import FunctionModel

    from moyai.bot_secret_tools import BotSecretTools
    from moyai.bot_tool_placement import BotToolPlacement
    from moyai.contracts import RunScope

    f = credentials
    state = await ready(f)
    await fresh(f, state)
    f.scope.bot_clarifications = f.scope.bot_coordinator_events = True
    capability = BotSecretTools(state.grants.requests)

    def model(_messages, info):
        assert any(tool.name == "bot_secret_request_access" for tool in info.output_tools)
        return ModelResponse(parts=[ToolCallPart(
            "bot_secret_request_access", {"request": request_body().model_dump()}, tool_call_id="request-access",
        )])

    agent = Agent(
        FunctionModel(model), deps_type=RunScope,
        output_type=[str, DeferredToolRequests, capability.output], capabilities=[BotToolPlacement(), capability],
    )
    result = await agent.run("Access is needed.", deps=f.scope, conversation=Conversation(), run_id=f.scope.root_run_id)
    assert isinstance(result.output, str) and "original requester" in result.output
    assert await state.grants.requests.request(f.scope, f.scope.root_run_id, request_body()) == result.output
    async with f.product.database.sessions() as db:
        assert len(list(await db.scalars(select(BotSecretRequestIndex)))) == 1
        assert not list(await db.scalars(select(BotSecretGrant)))


async def test_bounded_inventory_does_not_infer_uniqueness_from_a_truncated_page(credentials):
    f = credentials
    await finish(f.runtime, SimpleNamespace(scope=f.scope), "Ready.")
    bot = (await f.product.database.bots.create(
        f.product.actor, BotCreate(name="Private with many old keys", request_key="many-keys"),
    )).bot
    # 49 inactive records may hide another valid choice beyond the first page.
    for number in range(52):
        saved = await secret(f, f.product.actor)
        async with f.product.source.begin() as db:
            await db.execute(text(
                "UPDATE moyai.provider_secrets SET id=:new,revoked_at=:revoked WHERE id=:id"
            ), {"id": saved["id"], "new": f"{number:032x}", "revoked": "" if number in {0, 51} else "2026-01-01"})
    await fresh(f, SimpleNamespace(bot=bot, member=f.product.actor))
    f.scope.bot_clarifications = f.scope.bot_coordinator_events = True
    requests = f.vault.bot_grants.requests
    await requests.request(f.scope, f.scope.root_run_id, request_body())
    page = await requests.listing(f.product.actor)
    assert len(page.items) == 1
    assert page.items[0].state == "pending" and page.items[0].choices_truncated
    assert len(page.items[0].choices) == 1


async def test_request_api_is_requester_only_and_never_returns_values_or_internal_authority(credentials):
    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient

    from moyai.bot_secret_routes import routes

    f = credentials
    state = await requested(f)
    viewer = state.member
    app = FastAPI()
    app.include_router(routes(f.product.database, lambda: viewer))
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        response = await client.get("/api/bot-secret-requests")
        assert response.status_code == 200 and response.headers["cache-control"] == "no-store"
        assert [item["id"] for item in response.json()["items"]] == [state.event_id]
        for hidden in ("synthetic-granted-secret", "requester_grant", "source_fingerprint", "authority_digest"):
            assert hidden not in response.text
        view = response.json()["items"][0]
        viewer = f.product.actor
        assert (await client.get("/api/bot-secret-requests")).json()["items"] == []
        assert (await client.get(f"/api/bot-secret-requests/{state.event_id}")).status_code == 404
        viewer = state.member
        body = {
            "revision": view["revision"], "bot_revision": view["bot_revision"],
            "secret_id": state.secret["id"], "secret_revision": state.secret["revision"], "acknowledge_access": True,
        }
        response = await client.post(f"/api/bot-secret-requests/{state.event_id}/give", json=body)
        assert response.status_code == 200 and response.json()["state"] == "ready"
        assert (await client.post(f"/api/bot-secret-requests/{state.event_id}/give", json=body)).status_code == 409


async def test_dispatch_deadline_cannot_starve_another_configuration_domain(credentials, monkeypatch):
    from moyai.bot_configuration_dispatch import BotConfigurationDispatch
    from moyai.bot_peer_models import BotPrivatePeerPending

    f = credentials
    # This earlier peer intent simulates a transiently blocked domain. The later
    # secret intent still uses its real apply transaction and original authority.
    async with f.product.database.sessions.begin() as db:
        peer = Event(session_id=f.scope.session_id, turn_id=f.scope.turn_id, kind="bot_private_peer.pending",
                     identity="blocked-peer", content=f.product.database.security.seal("{}"))
        db.add(peer)
        await db.flush()
        db.add(BotPrivatePeerPending(event_id=peer.id))
    state = await requested(f, private=True)
    await finish(f.runtime, SimpleNamespace(scope=f.scope), "Preparing.")
    entered = asyncio.Event()

    async def blocked(event_id):
        assert event_id == peer.id
        entered.set()
        await asyncio.Event().wait()

    monkeypatch.setattr(f.product.database.bot_peers.private, "apply", blocked)
    dispatch = BotConfigurationDispatch()
    with pytest.raises(TimeoutError):
        async with asyncio.timeout(0.2):
            await dispatch.dispatch(f.product.database, limit=1)
    assert entered.is_set() and dispatch.after == peer.id
    await dispatch.dispatch(f.product.database, limit=1)
    assert (await record(f, state)).state == "applied"
    await dispatch.dispatch(f.product.database, limit=1)
    assert dispatch.after == 0
    async with f.product.database.sessions() as db:
        assert await db.get(BotPrivatePeerPending, peer.id) is not None


async def test_giver_api_paginates_only_their_own_active_grants(credentials):
    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient

    from moyai.bot_secret_grants import BotSecretGrantAdd
    from moyai.bot_secret_routes import routes

    f = credentials
    state = await ready(f)
    granted = []
    for number in range(3):
        saved = state.secret if number == 0 else await secret(f, state.member)
        bot = await f.product.database.bots.read(state.member, state.bot.id)
        granted.append(await state.grants.add(state.member, bot.id, BotSecretGrantAdd(
            bot_revision=bot.revision, secret_id=saved["id"], secret_revision=saved["revision"], acknowledge_access=True,
        )))
    outsider = await secret(f, f.product.actor)
    bot = await f.product.database.bots.read(f.product.actor, state.bot.id)
    await state.grants.add(f.product.actor, bot.id, BotSecretGrantAdd(
        bot_revision=bot.revision, secret_id=outsider["id"], secret_revision=outsider["revision"], acknowledge_access=True,
    ))
    app = FastAPI()
    app.include_router(routes(f.product.database, lambda: state.member))
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        endpoint = "/api/bot-secret-grants/given"
        first = await client.get(endpoint, params={"limit": 2})
        assert first.status_code == 200 and first.headers["cache-control"] == "no-store"
        assert len(first.json()["items"]) == 2
        second = await client.get(endpoint, params={"limit": 2, "after": first.json()["next_cursor"]})
        assert second.status_code == 200 and second.json()["next_cursor"] is None
        items = first.json()["items"] + second.json()["items"]
        assert [item["id"] for item in items] == sorted(item.id for item in granted)
        assert all(item["giver_id"] == state.member.id for item in items)
        assert (await client.get(endpoint, params={"limit": 101})).status_code == 422


async def test_deletion_closes_requests_and_revokes_references_without_deleting_personal_keys(credentials):
    from moyai.bot_contracts import BotDelete
    from moyai.bot_deletion import BotDeletionService

    f = credentials
    state = await requested(f)
    await finish(f.runtime, SimpleNamespace(scope=f.scope), "Waiting for access.")
    granted = await state.grants.add(state.member, state.bot.id, state.body)
    bot = await f.product.database.bots.read(f.product.actor, state.bot.id)
    f.runtime.product_secrets, f.runtime.product_automations = f.vault, None
    service = BotDeletionService(f.runtime)
    body = BotDelete(revision=bot.revision, request_key="delete-secret-bot", confirm_name=bot.name)
    await service.request(f.product.actor, bot.id, body)
    assert (await state.grants.given(state.member)).items == []
    assert (await record(f, state)).state == "stale"
    async with f.product.database.sessions() as db:
        assert not (await db.get(BotSecretRequestIndex, state.event_id)).active
        reference = await db.get(BotSecretGrant, granted.id)
        assert reference.revoked and reference.revision == granted.revision + 1
        personal = await state.grants._metadata(db, state.secret["id"])
        assert personal["revision"] == state.secret["revision"] and not personal["revoked_at"]
    assert (await service.request(f.product.actor, bot.id, body)).state == "deleting"
    assert await state.requests.apply(state.event_id) is None


@pytest.mark.parametrize("tamper", ["authority", "parent", "fingerprint", "lineage"])
async def test_host_continuation_cannot_replace_its_saved_transition(credentials, tamper):
    from moyai.models import Turn

    f = credentials
    state = await requested(f, private=True)
    await finish(f.runtime, SimpleNamespace(scope=f.scope), "Preparing.")
    following = await state.requests.apply(state.event_id)
    assert following is not None
    async with f.product.database.sessions.begin() as db:
        receipt = await db.scalar(select(BotInputReceipt).where(BotInputReceipt.turn_id == following.id))
        if tamper == "authority":
            binding = await db.get(BotTurnAuthority, following.id)
            parent = await db.get(BotTurnAuthority, f.scope.turn_id)
            binding.authority = parent.authority
        elif tamper == "parent":
            receipt.parent_turn_id = None
        elif tamper == "fingerprint":
            receipt.fingerprint = "changed"
        else:
            (await db.get(Turn, following.id)).connector_budget_root = None
    async with f.product.database.sessions() as db:
        with pytest.raises(PermissionError):
            await f.product.database.bot_execution.saved(db, await db.get(Turn, following.id))

"""Typed source consent uses the existing two-party peer request transaction."""

from dataclasses import replace
from datetime import UTC, datetime, timedelta
from typing import Literal
from uuid import UUID, uuid4

import pytest
from fastapi import HTTPException
from pydantic_ai import Agent, Conversation, DeferredToolRequests
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart
from pydantic_ai.models.function import FunctionModel
from sqlalchemy import select
from test_bot_execution import active_bot, share
from test_bot_peer_requests import decision
from test_bots import create, person

from moyai.agent import Authority
from moyai.bot_contracts import BotControl, BotMemberEdit, BotPermissions
from moyai.bot_inbox import BotInboxService
from moyai.bot_inbox_contracts import BotInboxEdit
from moyai.bot_peer_models import BotPeerGrant, BotPeerRequest
from moyai.bot_peer_proposals import BotPeerProposalDecision, BotPeerProposalInput
from moyai.bot_peer_request_contracts import BotPeerRequestEdit
from moyai.bot_peer_tools import BotPeerTools
from moyai.bot_tool_placement import BotToolPlacement
from moyai.contracts import RunScope
from moyai.effects import EffectReceipts
from moyai.models import Effect, Session, Turn


async def proposed(runtime, actor, *, source=None, target_id=None, sender=None, action: Literal["request", "cancel"] = "request"):
    source = source or (await create(runtime, actor, "Source")).bot
    target_id = target_id or str(uuid4())
    _, prepared = await active_bot(runtime, sender or actor, source.id)
    prepared.scope.bot_clarifications = prepared.scope.bot_coordinator_events = True
    body = BotPeerProposalInput(target_bot_id=UUID(target_id), action=action, reason="Release assistance")
    service = runtime.database.bot_peer_requests.proposals
    receipt = await service.propose(prepared.scope, prepared.scope.root_run_id, "propose", body)
    return source, prepared, body, receipt


async def resolve(runtime, actor, source, identity, *, choice: Literal["approve", "decline", "cancel"] = "approve", acknowledge=True):
    return await runtime.database.bot_peer_requests.proposals.decide(
        actor, source.id, identity, BotPeerProposalDecision(decision=choice, acknowledge_audience=acknowledge),
    )


async def test_source_consent_precedes_target_disclosure_and_target_approval_remains_separate(runtime, actor):
    other, requester = await person(runtime), await person(runtime, "requester")
    source, target = (await create(runtime, actor, "Source")).bot, (await create(runtime, other, "Private target")).bot
    await share(runtime, actor, source, requester)
    source, _, body, receipt = await proposed(runtime, actor, source=source, target_id=target.id, sender=requester)
    service = runtime.database.bot_peer_requests.proposals
    assert receipt.state == "pending"
    assert (await runtime.database.bot_peer_requests.reviews(other)).items == []
    async with runtime.database.sessions() as db:
        assert list(await db.scalars(select(BotPeerRequest))) == []
        assert list(await db.scalars(select(BotPeerGrant))) == []
    with pytest.raises(HTTPException):
        await service.listing(requester, source.id)
    with pytest.raises(HTTPException):
        await resolve(runtime, requester, source, receipt.id)
    with pytest.raises(HTTPException, match="Review who"):
        await resolve(runtime, actor, source, receipt.id, acknowledge=False)
    assert (await service.listing(actor, source.id)).proposals[0].state == "pending"
    applied = await resolve(runtime, actor, source, receipt.id)
    assert applied.state == "applied" and applied.result.state == "pending"
    review = (await runtime.database.bot_peer_requests.reviews(other)).items[0]
    assert review.requester_id == actor.id  # The consenting configurer, not the proposing member.
    assert review.reason == body.reason
    async with runtime.database.sessions() as db:
        assert list(await db.scalars(select(BotPeerGrant))) == []
    await runtime.database.bot_peer_requests.decide(other, target.id, review.id, decision(review))
    assert (await runtime.database.bot_peer_requests.status(actor, source.id, target.id)).state == "granted"
    assert (await resolve(runtime, actor, source, receipt.id)).state == "applied"


async def test_proposal_identity_is_immutable_and_child_or_old_scopes_cannot_propose(runtime, actor):
    _, prepared, body, receipt = await proposed(runtime, actor)
    service = runtime.database.bot_peer_requests.proposals
    assert await service.propose(prepared.scope, prepared.scope.root_run_id, "propose", body) == receipt
    with pytest.raises(HTTPException, match="different"):
        await service.propose(prepared.scope, prepared.scope.root_run_id, "propose", body.model_copy(update={"reason": "Changed"}))
    for scope in (
        replace(prepared.scope, bot_clarifications=False),
        replace(prepared.scope, delegation_depth=1),
        replace(prepared.scope, delegation_generated=True),
    ):
        with pytest.raises(HTTPException):
            await service.propose(scope, scope.root_run_id, "new", body)


async def test_unknown_and_private_targets_return_the_same_non_disclosing_shape(runtime, actor):
    other = await person(runtime)
    target = (await create(runtime, other, "Hidden name")).bot
    _, prepared, _, receipt = await proposed(runtime, actor, target_id=target.id)
    missing = await runtime.database.bot_peer_requests.proposals.propose(
        prepared.scope, prepared.scope.root_run_id, "missing",
        BotPeerProposalInput(target_bot_id=uuid4(), action="request"),
    )
    assert receipt.model_dump(exclude={"id"}) == missing.model_dump(exclude={"id"})


async def test_peer_request_and_proposal_resolution_roll_back_together(runtime, actor, monkeypatch):
    source, _, _, receipt = await proposed(runtime, actor)
    service = runtime.database.bot_peer_requests.proposals
    original = service.close

    def fail(*args, **kwargs):
        value = original(*args, **kwargs)
        if value.state == "applied":
            raise RuntimeError("Injected before commit")
        return value

    with monkeypatch.context() as patch:
        patch.setattr(service, "close", fail)
        with pytest.raises(RuntimeError, match="Injected"):
            await resolve(runtime, actor, source, receipt.id)
    async with runtime.database.sessions() as db:
        assert list(await db.scalars(select(BotPeerRequest))) == []
    assert (await service.listing(actor, source.id)).proposals[0].state == "pending"
    assert (await resolve(runtime, actor, source, receipt.id)).state == "applied"


@pytest.mark.parametrize("changed", ["stop", "restart", "expiry", "request"])
async def test_stale_source_or_target_request_never_sends_late_disclosure(runtime, actor, changed):
    source, prepared, body, receipt = await proposed(runtime, actor)
    service = runtime.database.bot_peer_requests.proposals
    if changed == "stop":
        async with runtime.database.sessions.begin() as db:
            turn = await db.get(Turn, prepared.scope.turn_id)
            session = await db.get(Session, prepared.scope.session_id)
            turn.status, session.status, session.active_turn = "completed", "idle", None
        await runtime.database.stop(actor, prepared.scope.session_id)
    elif changed == "restart":
        current = await runtime.database.bots.read(actor, source.id)
        await runtime.database.bots.control(actor, source.id, BotControl(revision=current.revision, action="restart"))
    elif changed == "request":
        await runtime.database.bot_peer_requests.edit(actor, source.id, str(body.target_bot_id), BotPeerRequestEdit(
            revision=0, action="request", acknowledge_audience=True, reason="Independent human request",
        ))
    else:
        async with runtime.database.sessions.begin() as db:
            event = await service.event(db, source.id, receipt.id)
            value = service.load(event)
            value.expires_at = (datetime.now(UTC) - timedelta(seconds=1)).isoformat()
            service.save(event, value)
    assert (await resolve(runtime, actor, source, receipt.id)).state == "stale"
    async with runtime.database.sessions() as db:
        assert len(list(await db.scalars(select(BotPeerRequest)))) == int(changed == "request")


async def test_cancelled_proposal_cannot_be_approved_and_limits_are_bounded(runtime, actor):
    source, prepared, body, receipt = await proposed(runtime, actor)
    service = runtime.database.bot_peer_requests.proposals
    cancelled = await resolve(runtime, actor, source, receipt.id, choice="cancel")
    assert cancelled.state == "cancelled"
    assert await resolve(runtime, actor, source, receipt.id) == cancelled
    for index in range(10):
        await service.propose(prepared.scope, prepared.scope.root_run_id, f"pending-{index}", body)
    with pytest.raises(HTTPException, match="existing connection proposal"):
        await service.propose(prepared.scope, prepared.scope.root_run_id, "overflow", body)
    first = await service.listing(actor, source.id, limit=3)
    second = await service.listing(actor, source.id, limit=3, before=first.next_before)
    assert len(first.proposals) == len(second.proposals) == 3
    assert {value.id for value in first.proposals}.isdisjoint(value.id for value in second.proposals)


async def test_existing_pending_request_cannot_be_presented_as_a_new_exact_note(runtime, actor):
    source = (await create(runtime, actor)).bot
    target_id = str(uuid4())
    await runtime.database.bot_peer_requests.edit(actor, source.id, target_id, BotPeerRequestEdit(
        revision=0, action="request", reason="Original consented note", acknowledge_audience=True,
    ))
    with pytest.raises(HTTPException, match="already pending"):
        await proposed(runtime, actor, source=source, target_id=target_id)
    assert (await runtime.database.bot_peer_requests.proposals.listing(actor, source.id)).proposals == []
    async with runtime.database.sessions() as db:
        request = await db.scalar(select(BotPeerRequest))
        assert runtime.database.security.unseal(request.reason).decode() == "Original consented note"


async def test_configure_only_reviewer_sees_proposal_without_conversation_access(runtime, actor):
    source = (await create(runtime, actor)).bot
    configurer, sender = await person(runtime, "configurer"), await person(runtime, "sender")
    await share(runtime, actor, source, sender)
    source = await runtime.database.bots.read(actor, source.id)
    await runtime.database.bots.set_member(actor, source.id, BotMemberEdit(
        revision=source.revision, username=configurer.username,
        permissions=BotPermissions(can_configure=True), acknowledge_history=True,
    ))
    source, _, _, receipt = await proposed(runtime, actor, source=source, sender=sender)
    inbox = BotInboxService(runtime)
    assert not (await inbox.listing(sender, bot_id=source.id, view="open", before=None, limit=20)).items
    items = await inbox.listing(configurer, bot_id=source.id, view="open", before=None, limit=20)
    link = items.items[0].configuration_proposal
    assert link is not None and link.kind == "peer_request" and link.id == receipt.id
    await inbox.edit(configurer, source.id, items.items[0].id, BotInboxEdit(revision=0, state="dismissed"))
    service = runtime.database.bot_peer_requests.proposals
    assert (await service.listing(configurer, source.id)).proposals[0].state == "pending"
    result = await resolve(runtime, configurer, source, receipt.id)
    assert result.state == "applied"
    assert (await resolve(runtime, actor, source, receipt.id)) == result
    closed = await inbox.listing(configurer, bot_id=source.id, view="closed", before=None, limit=20)
    link = closed.items[0].configuration_proposal
    assert link is not None and link.state == "applied"


async def test_real_sdk_returns_receipt_without_deferred_approval_or_external_effect(runtime, actor):
    source, prepared, body, _ = await proposed(runtime, actor)
    calls = 0

    def respond(_messages, info):
        nonlocal calls
        calls += 1
        assert "bot_peer_propose_request" in {tool.name for tool in info.function_tools}
        return ModelResponse(parts=[
            ToolCallPart("bot_peer_propose_request", {"request": body.model_dump(mode="json")}, tool_call_id="sdk")
            if calls == 1 else TextPart("Ready for a configurer to review.")
        ])

    agent = Agent(
        FunctionModel(respond), deps_type=RunScope, output_type=[str, DeferredToolRequests],
        capabilities=[Authority(runtime.database), BotToolPlacement(), EffectReceipts(runtime.database),
                      BotPeerTools(runtime.database)],
    )
    result = await agent.run(
        prepared.prompt, deps=prepared.scope, run_id=prepared.scope.root_run_id,
        conversation=Conversation(conversation_id=prepared.scope.conversation_id),
    )
    assert result.output == "Ready for a configurer to review."
    returned = next(
        part for message in result.conversation.messages for part in message.parts
        if isinstance(part, ToolReturnPart) and part.tool_call_id == "sdk"
    )
    assert returned.outcome == "success"
    assert len((await runtime.database.bot_peer_requests.proposals.listing(actor, source.id)).proposals) == 2
    async with runtime.database.sessions() as db:
        assert list(await db.scalars(select(Effect))) == []
        assert list(await db.scalars(select(BotPeerRequest))) == []


async def test_http_review_uses_generated_contract_and_cannot_replace_stored_intent(runtime, actor):
    from test_application_boundaries import sign_in

    source, _, _, receipt = await proposed(runtime, actor)
    service = runtime.database.bot_peer_requests.proposals
    async with sign_in(runtime) as client:
        path = f"/api/bots/{source.id}/peer-proposals"
        response = await client.get(path)
        assert response.status_code == 200 and response.headers["Cache-Control"] == "no-store"
        assert response.json() == (await service.listing(actor, source.id)).model_dump(mode="json")
        assert (await client.get(path + "?limit=51")).status_code == 422
        assert (await client.post(path + "/" + receipt.id, json={
            "decision": "approve", "acknowledge_audience": True,
            "target_bot_id": str(uuid4()),
        })).status_code == 422
        assert (await client.post(path + "/" + receipt.id, json={"decision": "approve"})).status_code == 409
        approved = await client.post(path + "/" + receipt.id, json={
            "decision": "approve", "acknowledge_audience": True,
        })
        assert approved.status_code == 200 and approved.json()["state"] == "applied"
        assert approved.json() == (await resolve(runtime, actor, source, receipt.id)).model_dump(mode="json")

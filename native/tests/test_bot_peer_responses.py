"""Human peer responses retain native authority without target membership."""

import json
from dataclasses import replace

import pytest
from fastapi import HTTPException
from pydantic_ai import Conversation, ConversationTypeAdapter, DeferredToolRequests
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart
from sqlalchemy import select
from test_application_boundaries import sign_in
from test_bot_execution import active_bot, share
from test_bot_peer_execution import pair
from test_bot_peers import grant
from test_bots import create, person
from test_delegated_sessions import finish

from moyai import bot_peer_responses
from moyai.bot_clarifications import ANSWERED, PENDING, BotClarifications
from moyai.bot_contracts import BotControl, BotMemberRemove
from moyai.bot_execution_models import BotInputReceipt
from moyai.bot_peer_contracts import BotPeerInput
from moyai.bot_peer_execution import BotPeerExecution
from moyai.bot_peer_responses import BotPeerResponses
from moyai.contracts import ApprovalReply, NewMessage
from moyai.delegation import DelegationService
from moyai.models import Session, Turn, User
from moyai.security import password_hash


async def wait_for_human(runtime, prepared, *, secure=False, approval=False, detached=False):
    if detached:
        prepared.scope.bot_coordinator_events = prepared.scope.bot_clarifications = True
    pending = DeferredToolRequests(
        calls=[ToolCallPart(
            "request_browser_login" if secure else "ask_user_question",
            {"questions": [{
                "header": "Color", "question": "Which color?", "options": [{"label": "Red"}, {"label": "Blue"}],
            }]}, tool_call_id="ask-color",
        )],
        approvals=[ToolCallPart("account_create_issue", {"title": "Release"}, tool_call_id="create-issue")]
        if approval else [],
    )
    assert await runtime.database.save_result(
        prepared.scope,
        conversation=ConversationTypeAdapter.dump_json(Conversation(deferred_tool_requests=pending)).decode(),
        output="", workspace=None, usage={}, deferred=True,
    )


def reply(turn_id, *, key="answer", color="Blue", approval=None):
    return ApprovalReply(
        turn_id=turn_id, request_key=key,
        answers={"ask-color": {"answers": [{"header": "Color", "selected": [color]}]}},
        approvals={"create-issue": approval} if approval is not None else {},
    )


async def waiting_peer(runtime, actor, *, resources=False, **options):
    source, target, member, added, parent, prepared = await pair(runtime, actor, resources=resources)
    submitted = await BotPeerExecution(runtime.database).send(
        prepared.scope, "peer", BotPeerInput(target_bot_id=target.id, message="Check the release."),
    )
    assert (await runtime.database.claim_next()).id == submitted.turn_id
    context = await runtime.admission.prepare(submitted.turn_id)
    await wait_for_human(runtime, context, **options)
    return source, target, member, added, parent, prepared, submitted, context


async def test_detached_peer_question_answers_as_new_input_without_target_membership(runtime, actor):
    _, target, member, _, parent, _, submitted, original = await waiting_peer(
        runtime, actor, detached=True, resources=True,
    )
    service = BotPeerResponses(runtime.database)
    async with runtime.database.sessions() as db:
        assert (await BotClarifications(runtime.database).item(db, submitted.turn_id)).kind == PENDING
        assert (await db.get(Session, submitted.session_id)).active_turn is None
    other = await runtime.database.bot_execution.submit(
        actor, target.id, NewMessage(prompt="An unrelated task.", request_key="other"),
    )
    assert (await runtime.database.claim_next()).id == other.id
    other_context = await runtime.admission.prepare(other.id)
    assert [item.turn_id for item in (await service.pending(member, parent.session_id)).items] == [submitted.turn_id]
    assert (await service.pending(actor, parent.session_id)).items == []
    answer = await service.answer(member, parent.session_id, reply(submitted.turn_id))
    assert (await service.answer(member, parent.session_id, reply(submitted.turn_id))).id == answer.id
    async with runtime.database.sessions() as db:
        assert (await db.get(Session, submitted.session_id)).active_turn == other.id
        assert (await db.get(Turn, other.id)).status == "running"
        assert (await db.get(Turn, submitted.turn_id)).status == "resumed"
        assert (await BotClarifications(runtime.database).item(db, submitted.turn_id)).kind == ANSWERED
    assert await runtime.database.save_result(
        other_context.scope, output="CURRENT_SHARED_HISTORY", usage={}, workspace=None,
        conversation=ConversationTypeAdapter.dump_json(Conversation(
            conversation_id=other_context.scope.conversation_id,
            messages=[ModelResponse(parts=[TextPart("CURRENT_SHARED_HISTORY")])],
        )).decode(),
    )
    await runtime.database.settle(other.id)
    assert (await runtime.database.claim_next()).id == answer.id
    resumed = await runtime.admission.prepare(answer.id)
    assert "CURRENT_SHARED_HISTORY" in resumed.conversation
    assert "Blue" in resumed.prompt and submitted.turn_id in resumed.prompt
    assert resumed.deferred_results is None
    assert resumed.scope.actor_id == member.id != actor.id
    assert resumed.scope.payer_id == original.scope.payer_id
    assert resumed.scope.product_grant == original.scope.product_grant
    assert resumed.scope.grants == original.scope.grants
    assert len(resumed.scope.grants) == 1
    assert replace(resumed.scope.bot, input_id=original.scope.bot.input_id) == original.scope.bot
    assert answer.connector_budget_root == (parent.connector_budget_root or parent.id)
    await runtime.database.authorize_scope(resumed.scope)
    for operation in (
        runtime.database.bots.read(member, target.id),
        runtime.database.session(member, submitted.session_id),
        runtime.database.messages(member, submitted.session_id),
    ):
        with pytest.raises(HTTPException) as hidden:
            await operation
        assert hidden.value.status_code == 404


@pytest.mark.parametrize("change", [
    None, "uncommitted_answer", "fingerprint", "cycle", "bound", "requester", "revoked",
])
async def test_answer_descendants_keep_verified_source_ancestry(runtime, actor, monkeypatch, change):
    source, target, member, added, parent, prepared = await pair(runtime, actor)
    third = (await create(runtime, actor, "Third")).bot
    await runtime.database.bot_peers.add(actor, target.id, grant(await runtime.database.bots.read(actor, target.id), third))
    execution, service = BotPeerExecution(runtime.database), BotPeerResponses(runtime.database)
    sent = await execution.send(prepared.scope, "first", BotPeerInput(target_bot_id=target.id, message="First."))
    assert (await runtime.database.claim_next()).id == sent.turn_id
    await wait_for_human(runtime, await runtime.admission.prepare(sent.turn_id), detached=True)
    answer = await service.answer(member, parent.session_id, reply(sent.turn_id))
    assert (await runtime.database.claim_next()).id == answer.id
    context = await runtime.admission.prepare(answer.id)
    await DelegationService(runtime.database).start(context.scope, "child", "Ask a question.")
    child = await runtime.database.claim_next()
    await wait_for_human(runtime, await runtime.admission.prepare(child.id), approval=True)
    second = await execution.send(context.scope, "second", BotPeerInput(target_bot_id=third.id, message="Second."))
    assert (await runtime.database.claim_next()).id == second.turn_id
    await wait_for_human(runtime, await runtime.admission.prepare(second.turn_id), detached=True)
    await wait_for_human(runtime, context, detached=True)
    if change == "revoked":
        await runtime.database.bot_peers.revoke(actor, source.id, added.id, added.revision)
    elif change == "bound":
        monkeypatch.setattr(bot_peer_responses, "MAX_ANCESTORS", 2)
    elif change:
        async with runtime.database.sessions.begin() as db:
            receipt = await db.scalar(select(BotInputReceipt).where(BotInputReceipt.turn_id == answer.id))
            if change == "uncommitted_answer":
                (await BotClarifications(runtime.database).item(db, sent.turn_id)).kind = PENDING
            elif change == "fingerprint":
                receipt.fingerprint = "not-the-accepted-answer"
            elif change == "cycle":
                receipt.parent_turn_id = answer.id
            else:
                (await db.get(Turn, answer.id)).actor_id = actor.id
    page = await service.pending(member, parent.session_id, limit=1)
    if change is not None:
        # Rejection also applies to a delegated child: validating the leaf alone
        # would skip the accepted-answer proof on this intermediate ancestor.
        assert page.items == []
        for turn_id in (answer.id, child.id, second.turn_id):
            with pytest.raises((HTTPException, PermissionError)):
                await service.answer(member, parent.session_id, reply(
                    turn_id, key=turn_id, approval=True if turn_id == child.id else None,
                ))
        return
    items = list(page.items)
    while page.next_before:
        page = await service.pending(member, parent.session_id, before=page.next_before, limit=1)
        items.extend(page.items)
    assert {item.turn_id for item in items} == {answer.id, child.id, second.turn_id}
    for turn_id in (child.id, second.turn_id, answer.id):
        result = await service.answer(member, parent.session_id, reply(
            turn_id, key=turn_id, approval=True if turn_id == child.id else None,
        ))
        assert result.actor_id == member.id
    assert (await service.pending(member, parent.session_id)).items == []


@pytest.mark.parametrize("approval", [True, False])
async def test_original_human_answers_and_approves_through_source_without_membership(runtime, actor, approval):
    _, target, member, _, parent, prepared, submitted, context = await waiting_peer(runtime, actor, approval=True)
    service = BotPeerResponses(runtime.database)
    page = await service.pending(member, parent.session_id)
    assert len(page.items) == 1 and page.items[0].bot_name == target.name
    assert page.items[0].pending.questions[0].questions[0].question == "Which color?"
    assert page.items[0].pending.approvals[0].args == {"title": "Release"}
    assert (await service.pending(actor, parent.session_id)).items == []
    body = reply(submitted.turn_id, approval=approval)
    resumed = await service.answer(member, parent.session_id, body)
    assert resumed.actor_id == member.id and resumed.session_id == submitted.session_id
    assert (await service.answer(member, parent.session_id, body)).id == resumed.id
    async with runtime.database.sessions() as db:
        saved = await db.get(Turn, resumed.id)
        results = json.loads(runtime.security.unseal(saved.deferred_results))
    assert results["approvals"]["create-issue"] is approval
    assert (await runtime.database.claim_next()).id == resumed.id
    after = await runtime.admission.prepare(resumed.id)
    assert after.scope.bot.peer == context.scope.bot.peer
    assert after.scope.product_grant == context.scope.product_grant
    assert after.scope.payer_id == context.scope.payer_id
    assert after.scope.grants == context.scope.grants
    await runtime.database.authorize_scope(after.scope)
    await finish(runtime, after, "The original task continued.")
    assert (await BotPeerExecution(runtime.database).result(
        prepared.scope, target.id, submitted.turn_id,
    )).output == "The original task continued."
    assert (await service.pending(member, parent.session_id)).items == []
    for operation in (
        runtime.database.bots.read(member, target.id),
        runtime.database.session(member, submitted.session_id),
        runtime.database.messages(member, submitted.session_id),
    ):
        with pytest.raises(HTTPException) as hidden:
            await operation
        assert hidden.value.status_code == 404


@pytest.mark.parametrize("change", ["member", "grant", "regrant", "source_stop", "source_archive", "target_archive"])
async def test_changed_authority_hides_pending_and_rejects_reply(runtime, actor, change):
    source, target, member, added, parent, _, submitted, _ = await waiting_peer(runtime, actor)
    service = BotPeerResponses(runtime.database)
    assert (await service.pending(member, parent.session_id)).items
    bots = runtime.database.bots
    if change == "member":
        source = await bots.read(actor, source.id)
        await bots.remove_member(actor, source.id, BotMemberRemove(revision=source.revision, user_id=member.id))
    elif change in {"grant", "regrant"}:
        await runtime.database.bot_peers.revoke(actor, source.id, added.id, added.revision)
        if change == "regrant":
            await runtime.database.bot_peers.add(actor, source.id, grant(
                await bots.read(actor, source.id), await bots.read(actor, target.id),
            ))
    elif change == "source_stop":
        await runtime.database.stop(member, parent.session_id)
    else:
        bot = await bots.read(actor, source.id if change == "source_archive" else target.id)
        await bots.control(actor, bot.id, BotControl(revision=bot.revision, action="archive"))
    try:
        assert (await service.pending(member, parent.session_id)).items == []
    except HTTPException as error:
        assert error.status_code in {403, 404}
    with pytest.raises((HTTPException, PermissionError)):
        await service.answer(member, parent.session_id, reply(submitted.turn_id))
    async with runtime.database.sessions() as db:
        assert (await db.get(Turn, submitted.turn_id)).status != "resumed"


async def test_another_source_user_or_unrelated_source_cannot_answer(runtime, actor):
    source, _, member, _, parent, _, submitted, _ = await waiting_peer(runtime, actor)
    other = await person(runtime, "other-reader")
    await share(runtime, actor, await runtime.database.bots.read(actor, source.id), other)
    unrelated = (await create(runtime, member, "Unrelated")).bot
    other_turn, _ = await active_bot(runtime, member, unrelated.id, key="unrelated")
    service = BotPeerResponses(runtime.database)
    for user, source_id in ((other, parent.session_id), (actor, parent.session_id), (member, other_turn.session_id)):
        assert (await service.pending(user, source_id)).items == []
        with pytest.raises((HTTPException, PermissionError)):
            await service.answer(user, source_id, reply(submitted.turn_id))


async def test_retries_cannot_change_answers_or_resume_later_human_turn(runtime, actor):
    _, target, member, _, parent, _, submitted, _ = await waiting_peer(runtime, actor)
    service = BotPeerResponses(runtime.database)
    first = await service.answer(member, parent.session_id, reply(submitted.turn_id))
    with pytest.raises(HTTPException) as conflict:
        await service.answer(member, parent.session_id, reply(submitted.turn_id, color="Red"))
    assert conflict.value.status_code == 409
    assert (await runtime.database.claim_next()).id == first.id
    await finish(runtime, await runtime.admission.prepare(first.id), "Done.")
    later, context = await active_bot(runtime, actor, target.id, key="later")
    await wait_for_human(runtime, context)
    assert (await service.pending(member, parent.session_id)).items == []
    with pytest.raises(HTTPException):
        await service.answer(member, parent.session_id, reply(later.id))


async def test_secure_requests_are_not_exposed_or_resolved_through_peer_path(runtime, actor):
    _, _, member, _, parent, _, submitted, _ = await waiting_peer(runtime, actor, secure=True)
    service = BotPeerResponses(runtime.database)
    item = (await service.pending(member, parent.session_id)).items[0]
    assert item.pending is None and "secure input" in item.blocked_reason
    with pytest.raises(HTTPException) as blocked:
        await service.answer(member, parent.session_id, reply(submitted.turn_id))
    assert blocked.value.status_code == 409


async def test_source_human_can_answer_peer_child_and_second_peer_hop(runtime, actor):
    _, target, member, _, parent, prepared = await pair(runtime, actor)
    third = (await create(runtime, actor, "Third")).bot
    await runtime.database.bot_peers.add(actor, target.id, grant(await runtime.database.bots.read(actor, target.id), third))
    execution = BotPeerExecution(runtime.database)
    first = await execution.send(prepared.scope, "first", BotPeerInput(target_bot_id=target.id, message="First."))
    assert (await runtime.database.claim_next()).id == first.turn_id
    target_context = await runtime.admission.prepare(first.turn_id)
    await DelegationService(runtime.database).start(target_context.scope, "child", "Ask a question.")
    child = await runtime.database.claim_next()
    await wait_for_human(runtime, await runtime.admission.prepare(child.id))
    second = await execution.send(target_context.scope, "second", BotPeerInput(target_bot_id=third.id, message="Second."))
    assert (await runtime.database.claim_next()).id == second.turn_id
    await wait_for_human(runtime, await runtime.admission.prepare(second.turn_id))
    service = BotPeerResponses(runtime.database)
    page = await service.pending(member, parent.session_id, limit=1)
    assert len(page.items) == 1 and page.next_before
    tail = await service.pending(member, parent.session_id, before=page.next_before, limit=1)
    assert {item.turn_id for item in [*page.items, *tail.items]} == {child.id, second.turn_id}
    for target_turn in (child.id, second.turn_id):
        resumed = await service.answer(member, parent.session_id, reply(target_turn, key=target_turn))
        assert resumed.actor_id == member.id
    assert (await service.pending(member, parent.session_id)).items == []


async def test_invalid_cursor_and_incomplete_or_unknown_answers_fail_without_resuming(runtime, actor):
    _, _, member, _, parent, _, submitted, _ = await waiting_peer(runtime, actor, approval=True)
    service = BotPeerResponses(runtime.database)
    for cursor in ("invalid", runtime.security.seal({"source": "other"})):
        with pytest.raises(HTTPException) as invalid:
            await service.pending(member, parent.session_id, before=cursor)
        assert invalid.value.status_code == 422
    for body in (
        reply(submitted.turn_id), ApprovalReply(turn_id=submitted.turn_id, request_key="empty"),
        reply(submitted.turn_id, approval=True).model_copy(update={"answers": {"unknown": {}}}),
    ):
        with pytest.raises(HTTPException) as incomplete:
            await service.answer(member, parent.session_id, body)
        assert incomplete.value.status_code == 422
    async with runtime.database.sessions() as db:
        assert len(list(await db.scalars(select(Turn).where(Turn.deferred_results.is_not(None))))) == 0


@pytest.mark.parametrize("revoked", [False, True])
async def test_http_contract_uses_source_authority_and_reports_revocation(runtime, actor, revoked):
    source, target, member, added, parent, _, submitted, _ = await waiting_peer(runtime, actor)
    async with runtime.database.sessions.begin() as db:
        saved = await db.get(User, member.id)
        assert saved is not None
        saved.password = password_hash("peer-test-password")
    service = BotPeerResponses(runtime.database)
    async with sign_in(runtime) as client:
        login = await client.post("/api/login", json={
            "username": member.username, "password": "peer-test-password",
        })
        assert login.status_code == 200
        client.headers["X-Moyai-CSRF"] = login.json()["csrf"]
        path = f"/api/sessions/{parent.session_id}"
        response = await client.get(path + "/peer-requests")
        assert response.status_code == 200 and response.headers["Cache-Control"] == "no-store"
        assert response.json() == (await service.pending(member, parent.session_id)).model_dump(mode="json")
        assert (await client.get(path + "/peer-requests?limit=51")).status_code == 422
        assert (await client.get(f"/api/sessions/{submitted.session_id}")).status_code == 404
        if revoked:
            await runtime.database.bot_peers.revoke(actor, source.id, added.id, added.revision)
        response = await client.post(path + "/peer-answers", json=reply(submitted.turn_id).model_dump(mode="json"))
        if revoked:
            assert response.status_code == 403
            assert (await client.get(path + "/peer-requests")).json()["items"] == []
        else:
            assert response.status_code == 202 and response.json()["session_id"] == submitted.session_id
            assert (await client.post(
                path + "/peer-answers", json=reply(submitted.turn_id).model_dump(mode="json"),
            )).json()["id"] == response.json()["id"]
        assert (await client.get(f"/api/bots/{target.id}")).status_code == 404

"""A human child follow-up is new bot input, never a new parent assignment."""

import pytest
from fastapi import HTTPException
from sqlalchemy import select
from test_application_boundaries import sign_in
from test_bot_execution import active_bot, share
from test_bot_resources import access, connection
from test_bots import create, person
from test_delegated_sessions import finish

from moyai.bot_execution_models import BotInputReceipt, BotSession
from moyai.contracts import ExecutionContext, NewMessage, NewSession
from moyai.delegation import DelegationService
from moyai.models import Message


async def child_session(runtime, actor, bot_id):
    parent, prepared = await active_bot(runtime, actor, bot_id)
    service = DelegationService(runtime.database)
    child = await service.start(prepared.scope, "child", "Check this bounded assignment.")
    turn = await runtime.database.claim_next()
    context = await runtime.admission.prepare(turn.id)
    await finish(runtime, context, "Original child handoff.")
    return parent, prepared, child["session_id"], context, service


async def test_shared_human_followup_stays_in_child_without_replacing_original_handoff(runtime, actor):
    bot = (await create(runtime, actor)).bot
    source = await connection(runtime, actor)
    await runtime.database.bot_resources.add(actor, bot.id, access(source))
    member = await person(runtime)
    personal = await connection(runtime, member)
    await share(runtime, actor, await runtime.database.bots.read(actor, bot.id), member)
    parent, prepared, child_id, initial, service = await child_session(runtime, actor, bot.id)
    report = await service.report(prepared.scope, child_id)
    follow = await runtime.database.bot_execution.submit(member, bot.id, NewMessage(
        prompt="Explain the result.", request_key="follow",
    ), session_id=child_id)
    assert follow.session_id == child_id != parent.session_id
    assert (await runtime.database.claim_next()).id == follow.id
    context = await runtime.admission.prepare(follow.id)
    assert context.scope.actor_id == member.id and context.scope.payer_id == actor.id
    assert context.scope.bot.bot_id == bot.id and not context.scope.delegation_generated
    assert context.scope.delegation_depth == 1
    assert context.scope.authority == ExecutionContext("bot", "bot")
    assert [grant.id for grant in context.scope.grants] == [source.id]
    assert personal.id not in follow.connections
    assert context.scope.conversation_id == initial.scope.conversation_id
    assert context.conversation is not None
    async with runtime.database.sessions() as db:
        receipt = await db.get(BotInputReceipt, context.scope.bot.input_id)
        message = await db.scalar(select(Message).where(Message.turn_id == follow.id))
        assert receipt.source == "web" and receipt.parent_turn_id is None
        assert message.role == "user" and message.author_id == member.id
        view = await runtime.database.bot_execution.conversation(db, member, child_id)
        assert view.role == "child" and view.can_send
    await finish(runtime, context, "A new human follow-up response.")
    assert await service.report(prepared.scope, child_id) == report
    assert (await runtime.database.session(actor, parent.session_id)).active_turn == parent.id


async def test_child_request_identity_cannot_move_between_coordinator_and_child(runtime, actor):
    bot = (await create(runtime, actor)).bot
    parent, _, child_id, _, _ = await child_session(runtime, actor, bot.id)
    body = NewMessage(prompt="Explain the result.", request_key="same")
    follow = await runtime.database.bot_execution.submit(actor, bot.id, body, session_id=child_id)
    assert (await runtime.database.bot_execution.submit(actor, bot.id, body, session_id=child_id)).id == follow.id
    for target in (None, parent.session_id):
        with pytest.raises(HTTPException) as denied:
            await runtime.database.bot_execution.submit(actor, bot.id, body, session_id=target)
        assert denied.value.status_code == 409


@pytest.mark.parametrize("change", ["generation", "audience", "foreign_bot", "ordinary_session"])
async def test_child_followups_cannot_cross_bot_generation_audience_or_ownership(runtime, actor, change):
    bot = (await create(runtime, actor)).bot
    _, _, child_id, _, _ = await child_session(runtime, actor, bot.id)
    if change == "foreign_bot":
        bot = (await create(runtime, actor, "other")).bot
    elif change == "ordinary_session":
        child_id = (await runtime.database.create_session(actor, NewSession(visibility="private"))).id
    else:
        async with runtime.database.sessions.begin() as db:
            link = await db.get(BotSession, child_id)
            if change == "generation":
                link.generation += 1
            else:
                link.audience = "slack:another-channel"
    with pytest.raises(HTTPException) as denied:
        await runtime.database.bot_execution.submit(actor, bot.id, NewMessage(
            prompt="Wrong destination.", request_key="denied",
        ), session_id=child_id)
    assert denied.value.status_code in (404, 409)


async def test_child_http_endpoint_keeps_generic_submission_blocked(runtime, actor):
    bot = (await create(runtime, actor)).bot
    _, _, child_id, _, _ = await child_session(runtime, actor, bot.id)
    async with sign_in(runtime) as client:
        body = {"prompt": "Explain the result.", "request_key": "api-child"}
        response = await client.post(f"/api/bots/{bot.id}/sessions/{child_id}/messages", json=body)
        assert response.status_code == 202, response.text
        assert response.json()["session_id"] == child_id
        assert response.json()["actor_id"] == actor.id
        assert (await client.post(f"/api/sessions/{child_id}/messages", json=body)).status_code == 409
        view = (await client.get(f"/api/sessions/{child_id}")).json()["bot"]
        assert view["role"] == "child" and view["can_send"] is True

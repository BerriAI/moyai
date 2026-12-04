import asyncio
import json
from dataclasses import replace

import pytest
from test_bot_execution import authorize, share
from test_bot_resources import access, connection
from test_bots import create, person

from moyai.bot_authority import BotConnectionAuthority
from moyai.bot_contracts import BotPersonalConnectionGrant
from moyai.contracts import NewMessage
from moyai.models import Session


async def test_account_continuation_adds_only_the_approved_grant_in_connection_order(runtime, actor):
    database = runtime.database
    resources, execution = database.bot_resources, database.bot_execution
    bot = (await create(runtime, actor)).bot
    sender = await person(runtime)
    await share(runtime, actor, bot, sender)
    existing = await connection(runtime, actor)
    await resources.add(actor, bot.id, access(existing, revision=2))
    parent = await execution.submit(sender, bot.id, NewMessage(prompt="Read my account", request_key="ask"))
    original, _ = await authorize(runtime, parent)
    # Another admissible grant appeared while this requester was deciding.
    async def personal(owner, revision):
        account = await connection(runtime, owner)
        return BotPersonalConnectionGrant(revision=revision, connection_id=account.id,
                                          connection_revision=account.revision, acknowledge_access=True)
    await resources.give_personal(actor, bot.id, await personal(actor, 3))
    choice = await personal(sender, 4)
    async with database.sessions.begin() as db:
        locked = await database.bots.require(db, sender, bot.id, "use", lock=True)
        grant = await resources.give_personal_in(db, sender, locked, choice)
        ref = BotConnectionAuthority(grant.id, grant.revision)
        session = await db.get(Session, parent.session_id)
        admitted = await execution.continuation(db, parent, session, source="account_consent",
                                                approved_resource=ref, request_key="decision", fingerprint="accepted")
        assert admitted.authority == replace(original, input_id=admitted.authority.input_id,
                                             resources=[*original.resources, ref])
        assert admitted.model == parent.model and admitted.authority.payer_id == actor.id
        child = await database.admission.submit(sender, session.id, NewMessage(prompt="Continue", request_key="follow"),
                                                db=db, bot_input=admitted)
        assert child.connections == json.dumps([existing.id, choice.connection_id])
        assert child.actor_id == sender.id and child.deferred_results is None


@pytest.mark.parametrize("grant_access", [True, False])
async def test_requester_decides_once_while_other_work_can_finish(runtime, actor, grant_access):
    from fastapi import HTTPException
    from pydantic_ai import Conversation, ConversationTypeAdapter, DeferredToolRequests
    from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart
    from test_bot_execution import active_bot
    from test_bot_parked_questions import view

    from moyai.bot_account_contracts import BotAccountDecline, BotAccountGrant
    from moyai.bot_account_decisions import decide
    from moyai.models import Turn

    database = runtime.database
    bot = (await create(runtime, actor)).bot
    requester = await person(runtime)
    await share(runtime, actor, bot, requester)
    account = await connection(runtime, requester)
    other_account = await connection(runtime, requester)
    original, prepared = await active_bot(runtime, requester, bot.id)
    assert prepared.scope.bot_account_requests
    prepared.scope.bot_questions = True
    call = ToolCallPart("request_bot_account", {"provider": "github", "reason": "Read release notes",
                                                "connection_id": account.id}, tool_call_id="read-release")
    pending = DeferredToolRequests(calls=[call])
    conversation = Conversation(conversation_id=prepared.scope.conversation_id,
                                messages=[ModelResponse(parts=[call])], deferred_tool_requests=pending)
    assert await database.save_result(prepared.scope, conversation=ConversationTypeAdapter.dump_json(conversation).decode(),
                                      output="", workspace=None, usage={}, deferred=True)
    await database.settle(original.id)
    sid = original.session_id
    pending_view = (await view(runtime, requester, sid)).bot_questions[0]
    assert pending_view.pending.account_request.connection_id == account.id and not pending_view.can_reply_with_text
    assert not (await view(runtime, actor, sid)).bot_questions
    work = await database.bot_execution.submit(actor, bot.id, NewMessage(prompt="Separate work", request_key="B"))
    assert (await database.claim_next()).id == work.id
    second = await runtime.admission.prepare(work.id)
    marker = "Other participant finished the checklist"
    history = Conversation(conversation_id=second.scope.conversation_id, messages=[ModelResponse(parts=[TextPart(marker)])])
    await database.save_result(second.scope, conversation=ConversationTypeAdapter.dump_json(history).decode(),
                               output=marker, workspace=None, usage={})
    await database.settle(work.id)
    assert (await view(runtime, requester, sid)).bot_questions[0].turn_id == original.id

    grant = BotAccountGrant(action="grant", tool_call_id=call.tool_call_id, revision=2, connection_id=account.id,
                            connection_revision=account.revision, acknowledge_access=True)
    decline = BotAccountDecline(action="decline", tool_call_id=call.tool_call_id)
    with pytest.raises(HTTPException) as wrong_sender:
        await decide(database, actor, bot.id, sid, original.id, decline)
    assert wrong_sender.value.status_code == 404
    with pytest.raises(HTTPException) as wrong_account:
        await decide(database, requester, bot.id, sid, original.id, grant.model_copy(update={"connection_id": other_account.id}))
    assert wrong_account.value.status_code == 422 and not (await database.bot_resources.list(requester, bot.id)).items
    with pytest.raises(HTTPException) as ordinary_reply:
        await database.resume(requester, sid, original.id, "ordinary", {"calls": {call.tool_call_id: "yes"}})
    assert ordinary_reply.value.status_code == 409
    choice, opposite = (grant, decline) if grant_access else (decline, grant)
    first, duplicate = await asyncio.gather(*(decide(database, requester, bot.id, sid, original.id, choice) for _ in range(2)))
    assert duplicate == first
    assert await decide(database, requester, bot.id, sid, original.id, choice) == first
    with pytest.raises(HTTPException) as conflict:
        await decide(database, requester, bot.id, sid, original.id, opposite)
    assert conflict.value.status_code == 409
    assert not (await view(runtime, requester, sid)).bot_questions
    if grant_access:
        assert (await database.claim_next()).id == first.turn_id
        prepared_again = await runtime.admission.prepare(first.turn_id)
        assert marker in prepared_again.conversation and database.security.unseal(original.prompt).decode() in prepared_again.prompt
        async with database.sessions.begin() as db:
            resumed = await db.get(Turn, first.turn_id)
            authority, grants = await database.bot_execution.authorize(db, resumed)
            assert [item.id for item in grants] == [account.id]
            assert resumed.actor_id == requester.id and authority.payer_id == actor.id
        # A follow-up proposal can create a private bot without transferring the account just granted.
        from test_bot_creation_proposals import propose, respond
        assert prepared_again.scope.can_propose_bots
        await propose(runtime, prepared_again)
        await respond(runtime, requester, resumed)
        created, = [item for item in await database.bots.list(requester) if item.id != bot.id]
        assert created.owner_id == requester.id and not created.shared
        assert not (await database.bot_resources.list(requester, created.id)).items
    else:
        assert first.turn_id is None and not (await database.bot_resources.list(requester, bot.id)).items

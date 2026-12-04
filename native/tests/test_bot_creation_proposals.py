"""A reviewed bot starts under its requester's identity with isolated resources."""

import asyncio
from datetime import UTC, datetime, timedelta

import pytest
from fastapi import HTTPException
from pydantic import TypeAdapter
from pydantic_ai import (
    Agent,
    Conversation,
    ConversationTypeAdapter,
    DeferredToolRequests,
    DeferredToolResults,
    RunContext,
)
from pydantic_ai.messages import ModelRequest, ModelResponse, TextPart, ToolCallPart, ToolReturnPart
from pydantic_ai.models.function import FunctionModel
from pydantic_ai.models.test import TestModel
from pydantic_ai.usage import RunUsage
from sqlalchemy import select
from test_bot_execution import active_bot, share
from test_bot_parked_questions import view
from test_bot_resources import access, connection
from test_bots import create, person

from moyai.agent import DurableQuestions
from moyai.bot_contracts import BotConnectionRevoke
from moyai.bot_creation_proposals import TOOL_NAME
from moyai.bot_execution_models import BotRuntimeState
from moyai.bot_models import BotMembership, BotSharedMemory
from moyai.bot_resource_models import BotConnectionGrant
from moyai.contracts import NewMessage
from moyai.models import Turn

DEFINITION = {"name": "Release reviewer", "description": "Review PRs", "avatar": "code", "instructions": "Ask before posting a review."}


async def propose(runtime, prepared):
    call = ToolCallPart(TOOL_NAME, DEFINITION, tool_call_id="proposal-id")
    conversation = Conversation(
        conversation_id=prepared.scope.conversation_id, messages=[ModelResponse(parts=[call])],
        deferred_tool_requests=DeferredToolRequests(approvals=[call]),
    )
    prepared.scope.bot_questions = True
    assert await runtime.database.save_result(
        prepared.scope, conversation=ConversationTypeAdapter.dump_json(conversation).decode(),
        output="", workspace=None, usage={}, deferred=True,
    )
    await runtime.database.settle(prepared.scope.turn_id)


async def respond(runtime, actor, turn, decision=True, *, key="review", explicit=True):
    approvals = {"proposal-id": decision}
    return await runtime.database.resume(
        actor, turn.session_id, turn.id, key, {"approvals": approvals},
        reviewed_bot_decisions=approvals if explicit else None,
    )


async def test_shared_creation_is_private_owned_by_reviewer_and_concurrent_approvals_create_once(runtime, actor):
    database = runtime.database
    source = (await create(runtime, actor)).bot
    await database.bot_resources.add(actor, source.id, access(await connection(runtime, actor)))
    requester = await person(runtime)
    await share(runtime, actor, await database.bots.read(actor, source.id), requester)
    turn, prepared = await active_bot(runtime, requester, source.id)
    await propose(runtime, prepared)
    detail = await view(runtime, requester, turn.session_id)
    card = detail.bot_questions[0].pending.approvals[0].bot_creation
    assert card and card.model_dump() == DEFINITION
    assert not (await view(runtime, actor, turn.session_id)).bot_questions
    assert [b.id for b in await database.bots.list(requester)] == [source.id]
    other_work = await database.bot_execution.submit(actor, source.id, NewMessage(prompt="Continue my task", request_key="other"))
    assert (await database.claim_next()).id == other_work.id
    with pytest.raises(HTTPException):
        await respond(runtime, actor, turn)
    with pytest.raises(HTTPException, match="original web conversation"):
        await respond(runtime, requester, turn, explicit=False)
    a, b = await asyncio.gather(respond(runtime, requester, turn), respond(runtime, requester, turn))
    assert a.id == b.id and a.deferred_results is None
    assert (await database.session(actor, turn.session_id)).active_turn == other_work.id
    new, = [bot for bot in await database.bots.list(requester) if bot.id != source.id]
    assert new.owner_id == requester.id and not new.shared and new.name == DEFINITION["name"]
    assert (await database.bots.settings(requester, new.id)).instructions == DEFINITION["instructions"]
    assert [bot.id for bot in await database.bots.list(actor)] == [source.id]
    async with database.sessions() as db:
        assert (await db.get(BotRuntimeState, new.id)).payer_id == requester.id
        assert await db.get(BotSharedMemory, new.id)
        assert not await db.scalar(select(BotMembership.user_id).where(BotMembership.bot_id == new.id))
        assert not await db.scalar(select(BotConnectionGrant.id).where(BotConnectionGrant.bot_id == new.id))
    with pytest.raises(HTTPException):
        await respond(runtime, requester, turn, key="different-review")


@pytest.mark.parametrize("action", ["approve", "decline", "expire", "override", "stop"])
async def test_private_proposal_decision_uses_exact_saved_definition(runtime, actor, active, action):
    _, turn, prepared = active
    await propose(runtime, prepared)
    if action == "expire":
        async with runtime.database.sessions.begin() as db:
            saved = await db.get(Turn, turn.id)
            saved.finished_at = (datetime.now(UTC) - timedelta(days=8)).isoformat()
        with pytest.raises(HTTPException, match="expired"):
            await respond(runtime, actor, turn)
        await respond(runtime, actor, turn, False)
    elif action == "stop":
        await runtime.database.stop(actor, turn.session_id)
        with pytest.raises(HTTPException):
            await respond(runtime, actor, turn)
    elif action == "override":
        with pytest.raises(HTTPException):
            await runtime.database.resume(actor, turn.session_id, turn.id, "changed", {
                "approvals": {"proposal-id": {"kind": "tool-approved", "override_args": {"name": "Different"}}},
            }, reviewed_bot_decisions={"proposal-id": True})
    else:
        result = await respond(runtime, actor, turn, action == "approve")
        assert result.deferred_results is not None
    bots = await runtime.database.bots.list(actor)
    assert [b.name for b in bots] == ([DEFINITION["name"]] if action == "approve" else [])


async def test_revoked_source_cannot_create_a_bot(runtime, actor):
    source = (await create(runtime, actor)).bot
    grant = await runtime.database.bot_resources.add(actor, source.id, access(await connection(runtime, actor)))
    turn, prepared = await active_bot(runtime, actor, source.id)
    await propose(runtime, prepared)
    await runtime.database.bot_resources.revoke(actor, source.id, grant.id, BotConnectionRevoke(revision=grant.revision))
    with pytest.raises((HTTPException, PermissionError)):
        await respond(runtime, actor, turn)
    assert [b.id for b in await runtime.database.bots.list(actor)] == [source.id]


async def test_model_sees_review_tool_only_in_interactive_root(active):
    scope = active[2].scope
    ctx = RunContext(deps=scope, model=TestModel(), usage=RunUsage(), run_id=scope.root_run_id)
    tools = DurableQuestions(answerer=None, id="ask_user").get_toolset()
    assert (await tools.get_tools(ctx))[TOOL_NAME].tool_def.kind == "unapproved"
    ctx.run_id = "child-run"
    assert TOOL_NAME not in await tools.get_tools(ctx)
    ctx.run_id = scope.root_run_id
    scope.goal_generation = 1
    assert TOOL_NAME not in await tools.get_tools(ctx)


async def test_creation_rolls_back_when_shared_continuation_fails(runtime, actor, monkeypatch):
    source = (await create(runtime, actor)).bot
    turn, prepared = await active_bot(runtime, actor, source.id)
    await propose(runtime, prepared)
    async def reject(*args, **kwargs):
        raise HTTPException(409, "No capacity for this input.")
    with monkeypatch.context() as patch:
        patch.setattr(runtime.database.admission, "submit", reject)
        with pytest.raises(HTTPException, match="No capacity"):
            await respond(runtime, actor, turn)
    assert [b.id for b in await runtime.database.bots.list(actor)] == [source.id]
    assert (await view(runtime, actor, turn.session_id)).bot_questions
    await respond(runtime, actor, turn)
    assert len(await runtime.database.bots.list(actor)) == 2


async def test_sdk_persists_the_same_definition_the_requester_reviews(runtime, actor, active):
    _, turn, prepared = active
    def request(messages, info):
        for message in messages:
            if isinstance(message, ModelRequest):
                for part in message.parts:
                    if isinstance(part, ToolReturnPart) and part.tool_name == TOOL_NAME:
                        return ModelResponse(parts=[TextPart(str(part.content))])
        tool = next(t for t in info.function_tools if t.name == TOOL_NAME)
        assert set(tool.parameters_json_schema["properties"]) == set(DEFINITION)
        return ModelResponse(parts=[ToolCallPart(tool.name, DEFINITION, tool_call_id="proposal-id")])
    agent = Agent(FunctionModel(request), capabilities=[DurableQuestions(answerer=None, id="ask_user")],
                  output_type=[str, DeferredToolRequests])
    scope = prepared.scope
    run = await agent.run("Create a release reviewer", deps=scope, run_id=scope.root_run_id, conversation_id=scope.conversation_id)
    assert run.output.approvals[0].args_as_dict() == DEFINITION
    assert await runtime.database.save_result(scope, conversation=ConversationTypeAdapter.dump_json(run.conversation).decode(),
                                              output="", workspace=None, usage={}, deferred=True)
    await runtime.database.settle(turn.id)
    assert not await runtime.database.bots.list(actor)
    followup = await respond(runtime, actor, turn)
    assert (await runtime.database.claim_next()).id == followup.id
    continued = await runtime.database.admission.prepare(followup.id)
    receipt = await agent.run(deps=continued.scope, run_id=continued.scope.root_run_id,
                              conversation=ConversationTypeAdapter.validate_json(continued.conversation),
                              deferred_tool_results=TypeAdapter(DeferredToolResults).validate_python(continued.deferred_results))
    assert "created the private bot Release reviewer" in receipt.output
    created, = await runtime.database.bots.list(actor)
    assert (await runtime.database.bots.settings(actor, created.id)).instructions == DEFINITION["instructions"]

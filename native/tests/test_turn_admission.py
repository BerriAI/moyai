"""Admission through its public interface with real PostgreSQL concurrency."""

import asyncio

import pytest
from fastapi import HTTPException
from pydantic_ai import Agent, Conversation, ConversationTypeAdapter, DeferredToolRequests, RunUsage
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart
from pydantic_ai.models.test import TestModel
from sqlalchemy import func, select
from test_bot_execution import active_bot
from test_bots import create
from test_dispatch_capacity import postgres_database
from test_product_role_authority import role

from moyai.contracts import NewMessage, NewSession
from moyai.models import Event, Message, Turn
from moyai.product_role_authority import ProductOwnershipLost

__all__ = ["postgres_database", "role"]


async def test_concurrent_duplicates_keep_one_input_and_preparation(postgres_database):
    database, actor = postgres_database
    session = await database.create_session(actor, NewSession())
    body = NewMessage(prompt="One admitted message", request_key="same-request")
    turns = await asyncio.wait_for(asyncio.gather(*(
        database.admission.submit(actor, session.id, body) for _ in range(8)
    )), 10)
    assert len({turn.id for turn in turns}) == 1
    with pytest.raises(HTTPException) as conflict:
        await database.admission.submit(
            actor, session.id, body.model_copy(update={"prompt": "Different message"}),
        )
    assert conflict.value.status_code == 409
    claimed = await database.claim_next()
    assert claimed is not None and claimed.id == turns[0].id
    first = await database.admission.prepare(claimed.id)
    assert first.prompt == body.prompt
    assert await database.admission.prepare(claimed.id) == first
    async with database.sessions() as db:
        assert await db.scalar(select(func.count()).select_from(Turn)) == 1
        assert await db.scalar(select(func.count()).select_from(Message)) == 1
        assert list(await db.scalars(select(Event.kind).order_by(Event.id))) == [
            "performance.v1.received", "performance.v1.worker",
        ]


async def test_late_role_factory_fences_both_new_input_and_cached_preparation(postgres_database, role):
    database, actor = postgres_database
    admission = database.admission
    session = await database.create_session(actor, NewSession())
    turn = await admission.submit(actor, session.id, NewMessage(prompt="Saved", request_key="saved"))
    await database.claim_next()
    original_sessions = database.sessions
    # Runtime.start installs this real factory after constructing admission.
    database.sessions = role.authority.sessions(database.engine)
    prepared = await admission.prepare(turn.id)
    assert prepared.prompt == "Saved"
    await role.admin.execute(
        f'UPDATE "{role.schema}".runtime_api_policy SET fingerprint=$1', "c" * 64,
    )
    with pytest.raises(ProductOwnershipLost):
        await admission.submit(actor, session.id, NewMessage(prompt="Revoked", request_key="revoked"))
    with pytest.raises(ProductOwnershipLost):
        await admission.prepare(turn.id)
    async with original_sessions() as db:
        assert await db.scalar(select(func.count()).select_from(Turn)) == 1
        assert (await db.get(Turn, turn.id)).status == "running"


@pytest.mark.parametrize("bot", [False, True])
async def test_new_prompt_after_stopped_question_closes_old_calls_without_losing_usage(runtime, actor, bot):
    database = runtime.database
    if bot:
        created = (await create(runtime, actor)).bot
        first, prepared = await active_bot(runtime, actor, created.id)
    else:
        session = await database.create_session(actor, NewSession())
        first = await database.admission.submit(actor, session.id, NewMessage(prompt="Ask me", request_key="ask"))
        await database.claim_next()
        prepared = await database.admission.prepare(first.id)
    question = ToolCallPart("ask_user_question", {}, tool_call_id="question")
    approval = ToolCallPart("write_file", {"path": "never-written.txt"}, tool_call_id="write")
    conversation = Conversation(
        conversation_id=prepared.scope.conversation_id,
        messages=[ModelResponse(parts=[TextPart("Saved context"), question, approval])],
        usage=RunUsage(requests=4, tool_calls=2),
        deferred_tool_requests=DeferredToolRequests(calls=[question], approvals=[approval]),
    )
    assert await database.save_result(
        prepared.scope, conversation=ConversationTypeAdapter.dump_json(conversation).decode(),
        output="", workspace=None, usage={}, deferred=True,
    )
    await database.stop(actor, first.session_id)
    await database.stopped(first.id)
    body = NewMessage(prompt="Continue with a new task", request_key="new-task")
    follow = (
        await database.bot_execution.submit(actor, created.id, body) if bot
        else await database.admission.submit(actor, first.session_id, body)
    )
    assert (await database.claim_next()).id == follow.id
    following = await database.admission.prepare(follow.id)
    assert following.conversation is not None
    history = ConversationTypeAdapter.validate_json(following.conversation)
    assert history.conversation_id == conversation.conversation_id
    assert history.usage == conversation.usage
    result = await Agent(TestModel(custom_output_text="New task accepted")).run(
        following.prompt, conversation=history,
    )
    assert result.output == "New task accepted"
    assert history.deferred_tool_requests is None
    returns = [part for message in history.messages for part in message.parts if isinstance(part, ToolReturnPart)]
    assert {part.tool_call_id for part in returns} == {"question", "write"}
    assert all(part.metadata["pydantic_ai_synthesized_tool_return"] for part in returns)
    assert "Saved context" in following.conversation


async def test_explicit_answer_keeps_deferred_calls_for_authorized_resume(runtime, actor):
    first, prepared = await active_bot(runtime, actor, (await create(runtime, actor)).bot.id)
    question = ToolCallPart("ask_user_question", {}, tool_call_id="question")
    conversation = Conversation(
        conversation_id=prepared.scope.conversation_id,
        messages=[ModelResponse(parts=[question])],
        usage=RunUsage(requests=3),
        deferred_tool_requests=DeferredToolRequests(calls=[question]),
    )
    assert await runtime.database.save_result(
        prepared.scope, conversation=ConversationTypeAdapter.dump_json(conversation).decode(),
        output="", workspace=None, usage={}, deferred=True,
    )
    resumed = await runtime.database.resume(
        actor, first.session_id, first.id, "answer", {"calls": {"question": "Blue"}},
    )
    assert (await runtime.database.claim_next()).id == resumed.id
    following = await runtime.database.admission.prepare(resumed.id)
    assert following.conversation is not None
    history = ConversationTypeAdapter.validate_json(following.conversation)
    assert history == conversation
    assert following.deferred_results is not None
    assert following.deferred_results["calls"] == {"question": "Blue"}

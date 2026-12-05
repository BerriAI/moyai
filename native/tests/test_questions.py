"""Deferred question ordering, reply identity and durable optional deadlines."""

import json

import pytest
from pydantic_ai import Conversation, ConversationTypeAdapter, DeferredToolRequests
from pydantic_ai.messages import ModelRequest, ModelResponse, ToolCallPart, UserPromptPart
from sqlalchemy import select

from moyai.api_views import PendingRequests
from moyai.contracts import NewMessage, NewSession
from moyai.models import Event


@pytest.mark.parametrize("string_arguments", [False, True])
def test_question_response_uses_the_validated_harness_schema(string_arguments):
    arguments = {"questions": [{
        "header": "Color", "question": "Blue or green?",
        "options": [{"label": "Blue"}, {"label": "Green", "description": "Use green."}],
    }]}
    pending = PendingRequests.model_validate({
        "calls": [{"tool_name": "ask_user_question", "tool_call_id": "color",
                   "args": json.dumps(arguments) if string_arguments else arguments, "part_kind": "tool-call"},
                  {"tool_name": "credentials_request", "tool_call_id": "credential",
                   "args": {"provider": "github"}, "part_kind": "tool-call"}],
        "approvals": [], "metadata": {},
    }).model_dump(mode="json")
    assert pending["questions"] == [{"id": "color", "questions": [{
        **arguments["questions"][0], "multi_select": False,
        "options": [{"label": "Blue", "description": None}, {"label": "Green", "description": "Use green."}],
    }]}]
    assert len(pending["calls"]) == 2


async def waiting(runtime, actor, *, optional=False, extra=None):
    session = await runtime.database.create_session(actor, NewSession(visibility="shared"))
    turn = await runtime.admission.submit(actor, session.id, NewMessage(prompt="Choose a color.", request_key="first"))
    await runtime.database.claim_next()
    prepared = await runtime.admission.prepare(turn.id)
    call = ToolCallPart("ask_user_question", {"questions": [{
        "header": "Color", "question": "Blue or green?",
        "options": [{"label": "Blue"}, {"label": "Green"}],
    }]}, tool_call_id="color")
    pending = DeferredToolRequests(
        calls=[call, *([extra] if extra and extra.tool_name != "write_file" else [])],
        approvals=[extra] if extra and extra.tool_name == "write_file" else [],
        metadata={"color": {"moyai_question_required": False}} if optional else {},
    )
    conversation = Conversation(
        conversation_id=prepared.scope.conversation_id,
        messages=[ModelRequest(parts=[UserPromptPart("Choose a color.")]), ModelResponse(parts=[call])],
        deferred_tool_requests=pending,
    )
    assert await runtime.database.save_result(
        prepared.scope, conversation=ConversationTypeAdapter.dump_json(conversation).decode(),
        output="", workspace=None, usage={}, deferred=True,
    )
    return session, turn, pending


async def expire_deadline(runtime, turn):
    async with runtime.database.sessions.begin() as db:
        event = await db.scalar(select(Event).where(Event.identity == f"optional-question:{turn.id}"))
        assert event is not None
        event.content = runtime.security.seal({"deadline": "2000-01-01T00:00:00+00:00"})

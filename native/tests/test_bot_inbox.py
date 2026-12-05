"""Inbox presentation never answers requests or grants execution authority."""


import pytest
from pydantic import ValidationError
from pydantic_ai import Conversation, ConversationTypeAdapter, DeferredToolRequests
from pydantic_ai.messages import ModelResponse, ToolCallPart
from test_dispatch_capacity import postgres_database

from moyai.bot_inbox import BotInboxService, create_notice
from moyai.bot_inbox_contracts import BotNoticeInput

__all__ = ["postgres_database"]


async def listing(runtime, actor, bot_id=None, *, view="open", before=None, limit=50):
    return await BotInboxService(runtime).listing(actor, bot_id=bot_id, view=view, before=before, limit=limit)


async def notice(runtime, prepared, kind="report", call_id="report", url=None):
    return await create_notice(
        runtime.database, prepared.scope, prepared.scope.root_run_id, call_id,
        BotNoticeInput(kind=kind, title="Release result", summary="Checked the release.", url=url),
    )


async def waiting(runtime, prepared, *, permission=False, optional=False):
    call = ToolCallPart("ask_user_question", {"questions": [{
        "header": "Color", "question": "Blue or green?", "options": [{"label": "Blue"}, {"label": "Green"}],
    }]}, tool_call_id="color")
    approval = ToolCallPart("write_file", {"path": "release.txt"}, tool_call_id="write")
    pending = DeferredToolRequests(calls=[call], approvals=[approval] if permission else [],
                                   metadata={"color": {"moyai_question_required": False}} if optional else {})
    conversation = Conversation(
        conversation_id=prepared.scope.conversation_id,
        messages=[ModelResponse(parts=[call, *([approval] if permission else [])])],
        deferred_tool_requests=pending,
    )
    assert await runtime.database.save_result(
        prepared.scope, conversation=ConversationTypeAdapter.dump_json(conversation).decode(),
        output="", workspace=None, usage={}, deferred=True,
    )
    return pending


@pytest.mark.parametrize("body", [
    {"kind": "report", "title": "", "summary": "x"},
    {"kind": "report", "title": "x", "summary": "x", "url": "https://example.com"},
    {"kind": "merge_pr", "title": "x", "summary": "x"},
    {"kind": "review_pr", "title": "x", "summary": "x", "url": "javascript:alert(1)"},
])
def test_notice_contract_rejects_ambiguous_or_unsafe_content(body):
    with pytest.raises(ValidationError):
        BotNoticeInput.model_validate(body)

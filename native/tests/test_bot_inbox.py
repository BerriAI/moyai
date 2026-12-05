"""Inbox presentation never answers requests or grants execution authority."""

import asyncio
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from pydantic import ValidationError
from pydantic_ai import Conversation, ConversationTypeAdapter, DeferredToolRequests
from pydantic_ai.messages import ModelResponse, ToolCallPart
from test_bots import create
from test_dispatch_capacity import postgres_database

from moyai.bot_inbox import BotInboxService, create_notice
from moyai.bot_inbox_contracts import BotInboxEdit, BotNoticeInput
from moyai.links import LinkInput, save_link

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


async def test_postgres_simultaneous_first_preferences_have_one_cas_winner(postgres_database):
    database, actor = postgres_database
    runtime = SimpleNamespace(database=database, product=None)
    bot = (await create(runtime, actor)).bot
    session = await database.bot_execution.open(actor, bot.id)
    link = await save_link(database, actor, session.id, LinkInput(
        kind="pull_request", url="https://github.com/example/release/pull/1",
    ))
    service = BotInboxService(runtime)
    results = await asyncio.gather(*(
        service.edit(actor, bot.id, "link:" + link.id, BotInboxEdit(revision=0, state=state))
        for state in ("dismissed", "open")
    ), return_exceptions=True)
    assert sum(not isinstance(value, Exception) for value in results) == 1
    assert [value.status_code for value in results if isinstance(value, HTTPException)] == [409]
    assert (await listing(runtime, actor, view="all")).items[0].revision == 1

"""Discovery boundaries and durable owner choices; live proof is documented separately."""

from __future__ import annotations

import pytest
from pydantic_ai import Conversation, ConversationTypeAdapter
from pydantic_ai.messages import ModelRequest, ToolReturnPart

from moyai.dot_contracts import DotJudgment, DotResearch
from moyai.dot_sources import provider_complete, provider_partial


async def research(runtime, prepared, *, version="one", coverage="complete", title="Customer reply needed",
                   source="https://example.test/item", source_state="open"):
    account = prepared.scope.grants[0].id
    evidence = {"connection_id": account, "source": source, "source_version": version, "quote": title}
    read_tool = prepared.scope.grants[0].policy["allowed_tools"][0]
    report = DotResearch.model_validate({
        "coverage": coverage, "observations": [{"title": title, "summary": title, "evidence": [evidence]}],
    })
    conversation = ConversationTypeAdapter.dump_json(Conversation(messages=[
        ModelRequest(parts=[ToolReturnPart(
            tool_name=f"mcp_{account[:8]}_{read_tool}", tool_call_id="scan",
            content={"dot_scan": True, "scanned": True, "limited": False, "error": False,
                     "records": [{"url": evidence["source"], "version": version, "title": title, "state": source_state}]},
        )]),
    ])).decode()
    payload = await runtime.database.dots.discovery.judgment_input(prepared.scope, report.model_dump_json(), conversation)
    return payload, conversation


async def publish(runtime, prepared, conversation, *, notify=True, state="open"):
    judgment = DotJudgment.model_validate({
        "items": [{"observation": 0, "state": state}],
        "notify_observation": 0 if notify else None,
        "message": "A customer is waiting. Would you like a reply draft?" if notify else "",
    })
    assert await runtime.database.save_result(
        prepared.scope, output=judgment.model_dump_json(), conversation=conversation, workspace=None, usage={},
    )
    await runtime.database.settle(prepared.scope.turn_id)


@pytest.mark.parametrize("payload", [
    {"items": [{"id": 1}], "total_count": 190},
    {"items": [], "incomplete_results": True},
    {"nodes": [], "pageInfo": {"hasNextPage": True}},
    {"items": [], "nextPageToken": "later"},
    {"items": [], "has_next_page": True},
    {"items": [], "coverage": {"has_more": False, "complete": False}},
    {"messages": [], "coverage": {"has_more": False, "partial": True}},
    {"id": "message", "content_complete": False},
])
def test_provider_pagination_is_partial(payload):
    assert provider_partial(payload)
    assert not provider_complete(payload)


@pytest.mark.parametrize("payload", [
    {"items": [], "coverage": {"has_more": False, "complete": True}},
    {"messages": [], "coverage": {"has_more": False, "partial": False, "page_complete": True}},
    {"id": "message", "content_complete": True},
])
def test_google_complete_reads_keep_explicit_coverage(payload):
    assert not provider_partial(payload)
    assert provider_complete(payload)

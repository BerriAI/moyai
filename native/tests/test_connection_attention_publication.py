"""Real PostgreSQL publication and owner controls with synthetic provider evidence."""

from __future__ import annotations

import test_connection_attention as connection_fixtures
from pydantic_ai import Conversation, ConversationTypeAdapter
from pydantic_ai.messages import ModelRequest, ToolReturnPart

from moyai.attention_policy import attention_reads
from moyai.dot_contracts import DotJudgment, DotResearch

pytestmark = connection_fixtures.pytestmark
admitted_product = connection_fixtures.admitted_product
automations = connection_fixtures.automations
canonical_connections = connection_fixtures.canonical_connections
google = connection_fixtures.google
remote_reads = connection_fixtures.remote_reads


async def publish_item(ctx, prepared, *, version="one"):
    grant = prepared.scope.grants[0]
    title, source = "Synthetic attention review item", "https://example.test/review-item"
    report = DotResearch.model_validate({
        "coverage": "complete", "observations": [{
            "title": title, "summary": title,
            "evidence": [{
                "connection_id": grant.id, "source": source, "source_version": version, "quote": title,
            }],
        }],
    })
    operation = min(attention_reads(grant))
    conversation = ConversationTypeAdapter.dump_json(Conversation(messages=[
        ModelRequest(parts=[ToolReturnPart(
            tool_name=f"{grant.kind}_{grant.id[:8]}_{operation}", tool_call_id="review-read",
            content={
                "dot_scan": True, "scanned": True, "limited": False, "error": False,
                "records": [{"url": source, "version": version, "title": title, "state": "open"}],
            },
        )]),
    ])).decode()
    await ctx.product.database.dots.discovery.judgment_input(
        prepared.scope, report.model_dump_json(), conversation,
    )
    judgment = DotJudgment.model_validate({
        "items": [{"observation": 0, "state": "open"}], "notify_observation": None, "message": "",
    })
    assert await ctx.product.database.save_result(
        prepared.scope, output=judgment.model_dump_json(), conversation=conversation, workspace=None, usage={},
    )
    await ctx.product.database.settle(prepared.scope.turn_id)

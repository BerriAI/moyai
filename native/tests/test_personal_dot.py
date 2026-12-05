"""Dot identity and delivery contracts. Fixtures are supplementary to live proof."""
from __future__ import annotations

import json
from uuid import uuid4

import pytest
from pydantic_ai import Conversation, ConversationTypeAdapter
from pydantic_ai.messages import ModelRequest, ToolReturnPart

from moyai.automations.product_automation_context_models import ProductAutomationExecutionContext
from moyai.automations.product_automation_models import ProductAutomationBinding
from moyai.automations.product_automations import ProductAutomationService
from moyai.contracts import Grant, NewMessage, NewSession
from moyai.database import grant_fingerprint
from moyai.dot import validate_decision
from moyai.models import Connection


async def observer(
    runtime, actor, destination=None, connection=None, automation=None, *,
    discovery=False, shared_context=False, sources=None,
):
    database = runtime.database
    destination = destination or await database.dots.open(actor)
    async with database.sessions.begin() as db:
        if connection is None:
            connection = Connection(
                owner_id=actor.id, kind="mcp", name="Reviewed reader", credential=runtime.security.seal("synthetic"),
                read_only=True, policy=json.dumps({"allowed_tools": ["read_item"]}),
            )
            db.add(connection)
            await db.flush()
        grants = await database.dots.grants(db, actor.id, [connection.id])
        if automation is None:
            automation = ProductAutomationBinding(
                id=uuid4().hex, owner_id=actor.id, authority_version="synthetic",
                source_revision=1, generation=1, state="active", definition_digest="a" * 64,
            )
            db.add(automation)
            if database.product_authority_enabled:
                # Product runs require the immutable consent captured by the
                # automation service. Reused bindings keep their original capture.
                await db.flush()
                connections = [connection.id]
                workspace = {"format": "moyai-attention-v1", "grants_key": grant_fingerprint(grants)}
                db.add(ProductAutomationExecutionContext(
                    automation_id=automation.id, generation=automation.generation, owner_id=actor.id,
                    authority_version=automation.authority_version, connection_ids=json.dumps(connections),
                    workspace_context=json.dumps(workspace),
                    fingerprint=ProductAutomationService._context_fingerprint(
                        automation.id, automation.generation, actor.id,
                        automation.authority_version, connections, workspace,
                    ),
                ))
        session = await database.create_session(actor, NewSession(visibility="private"), db=db)
        session.surface = "automation"
        turn = await database.admission.submit(actor, session.id, NewMessage(
            prompt="Check the review deadline.", request_key=uuid4().hex, connections=[connection.id],
        ), db=db, automation_generated=True)
        await database.dots.bind_attention(
            db, turn, automation_id=automation.id, generation=1,
            destination=destination, grants_key=grant_fingerprint(grants),
            discovery=discovery,
            scan_accounts=[connection.id] if shared_context else None,
            sources=sources,
        )
    await database.claim_batch(20)
    prepared = await database.admission.prepare(turn.id)
    return destination, connection, automation, prepared


def decision(prepared, *, action="notify", version="2026-11-24T19:00:00Z", quote="Review is due tomorrow."):
    grant = prepared.scope.grants[0]
    item = {"connection_id": grant.id, "source": "event-123", "source_version": version, "quote": quote}
    output = json.dumps({
        "action": action, "message": "Your review is due tomorrow. Shall I prepare the notes?" if action == "notify" else "",
        "evidence": [item] if action == "notify" else [],
    })
    conversation = ConversationTypeAdapter.dump_json(Conversation(messages=[
        ModelRequest(parts=[ToolReturnPart(
            tool_name=f"mcp_{grant.id[:8]}_read_item", tool_call_id="source",
            content={"id": item["source"], "updated_at": version, "title": quote},
        )]),
    ])).decode()
    return output, conversation


async def finish(runtime, prepared, **values):
    output, conversation = decision(prepared, **values)
    accepted = await runtime.database.save_result(
        prepared.scope, output=output, conversation=conversation, workspace=None, usage={},
    )
    if accepted:
        await runtime.database.settle(prepared.scope.turn_id)
    return accepted


def test_evidence_uses_one_record_and_canonical_account_identity():
    accounts = [Grant(id=str(uuid4()), kind="mcp", revision=1, credential="", policy={"allowed_tools": ["read_item"]})
                for _ in range(2)]
    record = {"id": "item-1", "html_url": "https://provider.test/items/1", "updated_at": "v1", "version": "revision-1", "title": "Review due."}

    def resolve(account, *, source="item-1", version="v1", content=record):
        return validate_decision(json.dumps({
            "action": "notify", "message": "Prepare the review.", "evidence": [{
                "connection_id": account.id, "source": source, "source_version": version, "quote": "Review due.",
            }],
        }), ConversationTypeAdapter.dump_json(Conversation(messages=[ModelRequest(parts=[ToolReturnPart(
            tool_name=f"mcp_{account.id[:8]}_read_item", tool_call_id="read",
            content={"content": [{"type": "text", "text": json.dumps(content)}]},
        )])])).decode(), accounts)[1]

    assert resolve(accounts[0]) == resolve(accounts[0], source=record["html_url"])
    assert resolve(accounts[0]) == resolve(accounts[0], version="revision-1")
    assert resolve(accounts[0]) != resolve(accounts[1])
    with pytest.raises(ValueError, match="one connected account"):
        resolve(accounts[0], content=[
            {"id": "item-1", "updated_at": "v1", "title": "Nothing due."},
            {"id": "item-2", "updated_at": "v2", "title": "Review due."},
        ])
    with pytest.raises(ValueError, match="one connected account"):
        resolve(accounts[0], content={"id": "real-item", "body": json.dumps(record)})


def test_focused_evidence_survives_sdk_decoded_mcp_text_blocks():
    account = Grant(id=str(uuid4()), kind="mcp", revision=1, credential="", policy={"allowed_tools": ["read_item"]})
    first = {"id": "item-1", "updated_at": "v1", "title": "Review due."}
    second = {"id": "item-2", "updated_at": "v2", "title": "Another item."}
    decision = json.dumps({
        "action": "notify", "message": "Prepare the review.", "evidence": [{
            "connection_id": account.id, "source": "item-1", "source_version": "v1", "quote": "Review due.",
        }],
    })
    fingerprints = []
    for content in [
        [first, second],
        [[first], [second]],  # SDK decoding of separate JSON-array text blocks.
        {"content": [{"type": "text", "text": json.dumps([row])} for row in (first, second)]},
    ]:
        conversation = ConversationTypeAdapter.dump_json(Conversation(messages=[ModelRequest(parts=[ToolReturnPart(
            tool_name=f"mcp_{account.id[:8]}_read_item", tool_call_id="read", content=content,
        )])])).decode()
        fingerprints.append(validate_decision(decision, conversation, [account])[1])
    assert fingerprints[0] is not None and len(set(fingerprints)) == 1

"""Real Temporal discovery/validation/replay; synthetic transport and model are supplementary."""

from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace
from typing import cast
from uuid import uuid4

from pydantic_ai import ConversationTypeAdapter
from pydantic_ai.durable_exec.temporal import PydanticAIPlugin
from pydantic_ai.messages import ModelResponse, RetryPromptPart, TextPart, ToolCallPart, ToolReturnPart
from temporalio import activity, workflow
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Replayer
from test_personal_dot import observer

from moyai.connection_policy import ConnectionPolicy
from moyai.dot_discovery import DiscoverySnapshot
from moyai.dot_models import DotAttentionTurn, DotDiscoveryTurn
from moyai.dot_sync import SyncInput
from moyai.models import Connection, Turn
from moyai.oauth_models import OAuthCredential
from moyai.product_connections import ProductConnections
from moyai.storage import encrypted_converter
from moyai.worker import make_worker
from moyai.worker_capacity import ActivityCapacity
from moyai.workflow import TurnWorkflow


async def test_gmail_tool_search_grounding_and_replay_stay_inside_temporal_boundaries(
    runtime, actor, monkeypatch,
):
    async with runtime.database.sessions.begin() as db:
        connection = Connection(
            owner_id=actor.id, kind="gmail", name="Synthetic inbox",
            credential=runtime.security.seal(""), read_only=True,
            policy=ConnectionPolicy(
                oauth=True, oauth_account="synthetic-account",
                allowed_tools=["search", "message"], use_proactively=True,
                attention_tools=["search", "message"],
            ).model_dump_json(),
        )
        db.add(connection)
        await db.flush()
        db.add(OAuthCredential(
            connection_id=connection.id, encrypted=runtime.security.seal({}), revision=1,
        ))
    _, _, _, prepared = await observer(runtime, actor, connection=connection, discovery=True)
    calls, constructions, phases = [], [], []
    replaying = False
    record = {"id": "abc123", "revision": "100", "text": "The review is due tomorrow."}

    async def no_prefetch(
        database, scope, *, include_calendar=False, include_calendar_watch=False, include_gmail_watch=False,
    ):
        assert not replaying and activity.in_activity() and not workflow.in_workflow()
        assert include_calendar and include_calendar_watch
        await database.authorize_scope(scope)
        return SyncInput()

    # Force the ordinary fallback. A successful host prefetch must not hide a
    # broken search_tools hook or the SDK's workflow-side output validator.
    monkeypatch.setattr("moyai.dot_sync.prepare", no_prefetch)

    async def execute(scope, grant, name, arguments):
        assert not replaying and activity.in_activity() and not workflow.in_workflow()
        assert activity.info().activity_type.endswith("__call_tool")
        assert grant.id == connection.id and name == "gmail_message"
        assert arguments["message_id"] == record["id"]
        await runtime.database.authorize_scope(scope)
        calls.append(name)
        return record

    service = SimpleNamespace(execution=SimpleNamespace(tool=execute))

    def toolset(scope, grant):
        assert not replaying and activity.in_activity() and not workflow.in_workflow()
        constructions.append(activity.info().activity_type)
        # Keep the actual canonical Gmail schemas, consent filters, deferred
        # discovery and tool invocation closure; replace only provider execution.
        return ProductConnections._canonical_tools(cast(ProductConnections, service), scope, grant)

    service.toolset = toolset
    runtime.product_connections = service
    name = f"gmail_{connection.id[:8]}_message"

    def response(messages, info):
        assert not replaying and activity.in_activity() and not workflow.in_workflow()
        schema = info.model_request_parameters.output_object.json_schema
        research = "observations" in schema["properties"]
        phases.append("research" if research else "judgment")
        parts = [part for message in messages for part in message.parts]
        if research:
            names = {tool.name for tool in info.function_tools}
            if name not in names:
                assert not any(
                    isinstance(part, ToolReturnPart) and part.tool_name == "search_tools"
                    for part in parts
                ), "Gmail discovery failed to reveal the canonical read schema."
                return ModelResponse(parts=[ToolCallPart("search_tools", {"queries": [name]}, "discover")])
            definition = next(tool for tool in info.function_tools if tool.name == name)
            assert "message_id" in definition.parameters_json_schema["required"]
            if not any(isinstance(part, ToolReturnPart) and part.tool_name == name for part in parts):
                return ModelResponse(parts=[ToolCallPart(name, {"message_id": record["id"]}, "read")])
            corrected = any(isinstance(part, RetryPromptPart) for part in parts)
            return ModelResponse(parts=[TextPart(json.dumps({
                "coverage": "complete",
                "observations": [{
                    "title": "Review deadline", "summary": record["text"],
                    "evidence": [{
                        "connection_id": connection.id, "source": record["id"],
                        "source_version": record["revision"],
                        "quote": record["text"] if corrected else "This quote was never returned.",
                    }],
                }],
            }))])
        return ModelResponse(parts=[TextPart(json.dumps({
            "items": [], "notify_observation": None, "message": "",
        }))])

    runtime.models["test"].function = response
    converter = encrypted_converter(runtime.security, runtime.objects)
    async with await WorkflowEnvironment.start_local(
        plugins=[PydanticAIPlugin()], data_converter=converter,
    ) as environment:
        runtime.client = environment.client
        async with make_worker(runtime):
            handle = await runtime.client.start_workflow(
                TurnWorkflow.run, prepared.scope.turn_id, id=f"gmail-discovery-{uuid4()}",
                task_queue=runtime.settings.temporal_queue,
            )
            assert (await asyncio.wait_for(handle.result(), 60))["status"] == "completed"
            history = await handle.fetch_history()
        assert calls == ["gmail_message"]
        assert any(value.endswith("__get_tools") for value in constructions)
        assert phases == ["research"] * 4 + ["judgment"]
        async with runtime.database.sessions() as db:
            turn = await db.get(Turn, prepared.scope.turn_id)
            occurrence = await db.get(DotDiscoveryTurn, turn.id)
            snapshot = DiscoverySnapshot.model_validate_json(runtime.security.unseal(occurrence.snapshot))
            assert turn.result_accepted and turn.status == "completed"
            assert snapshot.research.coverage == "complete" and snapshot.research_complete is True
            assert snapshot.research.observations[0].evidence[0].quote == record["text"]
            assert (await db.get(DotAttentionTurn, turn.id)).outcome == "quiet"
            conversation = ConversationTypeAdapter.validate_json(runtime.security.unseal(turn.conversation))
            returns = [
                part for message in conversation.messages for part in message.parts
                if isinstance(part, ToolReturnPart) and part.tool_name in {"search_tools", name}
            ]
            assert [part.tool_name for part in returns] == ["search_tools", name]
            assert all(part.outcome == "success" for part in returns)
        before = (list(calls), list(constructions), list(phases))
        replaying = True
        await Replayer(
            workflows=[TurnWorkflow], plugins=[PydanticAIPlugin()], data_converter=converter,
            interceptors=[ActivityCapacity()],
        ).replay_workflow(history)
        assert (calls, constructions, phases) == before

from __future__ import annotations

import asyncio
import json
from datetime import timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, PropertyMock

import httpx2
import pytest
from opentelemetry import baggage, propagate
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from pydantic import ValidationError
from pydantic_ai import Agent
from pydantic_ai.capabilities import Instrumentation
from pydantic_ai.exceptions import ModelRetry, ToolFailed
from pydantic_ai.messages import (
    BinaryContent,
    ModelRequest,
    ModelResponse,
    TextContent,
    TextPart,
    ThinkingPart,
    ToolCallPart,
    UserPromptPart,
)
from pydantic_ai.models.function import FunctionModel
from pydantic_ai.workspaces import WorkspaceUnavailableError
from temporalio import activity, workflow
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Worker

from moyai import tracing
from moyai.inference_usage import InferenceUsageTransport
from moyai.settings import Settings
from moyai.worker import dispatch_once

PARENT = "00-12345678901234567890123456789012-1234567890123456-01"


@pytest.mark.parametrize("endpoint", [
    "https://gateway.example/v1/traces",
    "https://gateway.example/lens-ingest/v1/traces",
    "http://127.0.0.1:4318/v1/traces",
    "http://lens.lens.svc.cluster.local:4318/v1/traces",
])
def test_trace_configuration_preserves_complete_endpoint(endpoint):
    settings = Settings(_env_file=None, trace_endpoint=endpoint, trace_api_key="synthetic")
    assert settings.trace_endpoint == endpoint
    assert "synthetic" not in repr(settings)


@pytest.mark.parametrize("endpoint,key", [
    ("https://gateway.example/v1/traces", ""),
    ("", "synthetic"),
    ("http://public.example/v1/traces", "synthetic"),
    ("https://user:password@gateway.example/v1/traces", "synthetic"),
    ("https://gateway.example/v1/traces?token=secret", "synthetic"),
    ("https://gateway.example/v1/traces#fragment", "synthetic"),
    ("https://gateway.example/incorrect", "synthetic"),
])
def test_invalid_or_incomplete_tracing_configuration_is_rejected(endpoint, key):
    with pytest.raises(ValidationError):
        Settings(_env_file=None, trace_endpoint=endpoint, trace_api_key=key)


def test_trace_forwarding_does_not_forward_baggage_or_invalid_parents():
    assert tracing.trace_headers({"traceparent": PARENT, "baggage": "private=secret"}) == {
        "traceparent": PARENT,
    }
    for value in ("invalid", PARENT.replace("1234567890123456-01", "0000000000000000-01"), "x" * 10000):
        assert tracing.trace_headers({"traceparent": value}) == {}


async def test_real_inference_transport_propagates_current_span_and_keeps_broker_parent():
    seen = []

    async def wire(request):
        seen.append(dict(request.headers))
        return httpx2.Response(200, json={})

    provider = TracerProvider()
    try:
        async with httpx2.AsyncClient(transport=InferenceUsageTransport(httpx2.MockTransport(wire))) as client:
            with provider.get_tracer("test").start_as_current_span("model") as span:
                await client.post("https://gateway.invalid/v1/responses", json={})
                await client.post("https://gateway.invalid/v1/responses", json={}, headers={"traceparent": PARENT})
            assert seen[0]["traceparent"].split("-")[1] == f"{span.get_span_context().trace_id:032x}"
            assert seen[1]["traceparent"] == PARENT
            assert "baggage" not in seen[0]
    finally:
        provider.shutdown()


async def test_opt_in_captures_conversation_but_not_private_context_or_private_tools(monkeypatch):
    exporter = InMemorySpanExporter()
    monkeypatch.setattr(tracing, "OTLPSpanExporter", lambda **kwargs: exporter)
    capture = tracing.LensTracing(Settings(
        _env_file=None, trace_endpoint="http://127.0.0.1:4318/v1/traces",
        trace_api_key="synthetic-export-key", gateway_key="synthetic-gateway-key",
        trace_include_content=True,
    ))
    observed = []

    def respond(messages, info):
        observed.append(messages)
        if not any(isinstance(m, ModelResponse) for m in messages):
            return ModelResponse(parts=[ToolCallPart("read_memory", {"query": "private-tool-argument"})])
        return ModelResponse(parts=[
            ThinkingPart("private-reasoning"),
            TextPart("Visible reply synthetic-gateway-key"),
        ])

    def read_memory(query: str) -> str:
        return "private-tool-result"

    session_id = "01234567-89ab-4cde-8f01-23456789abcd"
    agent = Agent(
        FunctionModel(respond), tools=[read_memory], name="moyai",
        instructions="private-system-instruction",
        capabilities=[Instrumentation(settings=capture.instrumentation)],
        metadata={
            "moyai_session_id": session_id,
            "session_cookie": "private-cookie-value",
            "other_session_id": "12345678-1234-1234-1234-123456789012",
        },
    )
    history = [
        ModelRequest(parts=[UserPromptPart([
            TextContent("private-preference", metadata="moyai.private-context:preferences"),
            TextContent("private-bot-configuration", metadata="moyai.private-context:bot-configuration"),
        ])]),
        ModelRequest(parts=[UserPromptPart([
            TextContent("private-memory", metadata="pydantic-ai-harness.memory.v1:scope"),
            BinaryContent(data=b"private-binary", media_type="image/png"),
        ])]),
    ]
    try:
        result = await agent.run("Visible user prompt", message_history=history)
        assert result.output == "Visible reply synthetic-gateway-key"
        assert capture.logfire.force_flush()
        spans = exporter.get_finished_spans()
        serialized = json.dumps([dict(span.attributes or {}) for span in spans])
        assert "Visible user prompt" in serialized
        assert "Visible reply [redacted]" in serialized
        assert "read_memory" in serialized
        assert session_id in serialized
        for excluded in (
            "private-preference", "private-bot-configuration", "private-memory", "private-binary", "private-system-instruction",
            "private-reasoning", "private-tool-argument", "private-tool-result",
            "private-cookie-value", "12345678-1234-1234-1234-123456789012",
            "synthetic-gateway-key", "synthetic-export-key",
        ):
            assert excluded not in serialized
        # Tracing changes only the exported representation, not model history.
        assert "private-preference" in str(observed[0])
        assert "private-memory" in str(observed[0])
        assert "private-tool-result" in str(observed[1])
        assert history[0].parts[0].content[0].content == "private-preference"
        assert capture.instrumentation.include_content is True
    finally:
        await capture.close()


@workflow.defn(name="MoyaiPydanticTurnV1", sandboxed=False)
class SessionTurn:
    @workflow.run
    async def run(self, turn: str) -> None:
        await workflow.execute_activity("work", start_to_close_timeout=timedelta(seconds=10))


async def test_a_dispatched_turn_has_its_session_on_every_span_and_never_sends_it_out(monkeypatch):
    exporter, chat, sent = InMemorySpanExporter(), "01234567-89ab-4cde-8f01-23456789abcd", {}
    monkeypatch.setattr(tracing, "OTLPSpanExporter", lambda **kwargs: exporter)
    settings = Settings(_env_file=None, trace_endpoint="http://127.0.0.1:4318/v1/traces", trace_api_key="k")
    capture = tracing.LensTracing(settings)
    runtime = AsyncMock(product_drain=None, product_automations=None, settings=settings)
    type(runtime.database).sessions = PropertyMock(side_effect=RuntimeError)  # other dispatch steps stop here
    runtime.database.starting_turns.return_value = [SimpleNamespace(id="t", session_id=chat, workflow_id="w")]

    @activity.defn(name="work")
    async def work() -> None:
        propagate.inject(sent)
    try:
        async with await WorkflowEnvironment.start_local(plugins=[capture.plugin]) as env, Worker(
            env.client, task_queue=settings.temporal_queue, workflows=[SessionTurn], activities=[work],
        ):
            runtime.connect.return_value = env.client
            assert await dispatch_once(runtime) == 1
            await asyncio.wait_for(env.client.get_workflow_handle("w").result(), 30)
        assert capture.logfire.force_flush()
        spans = [(span.name, span.attributes.get("session.id")) for span in exporter.get_finished_spans()]
        assert ("RunActivity:work", chat) in spans and {session for _, session in spans} == {chat}
        assert list(sent) == ["traceparent"] and not baggage.get_all(propagate.extract({"baggage": "a=b"}))
    finally:
        await capture.close()


@pytest.mark.parametrize("session_value", ["not-a-uuid", "session-cookie-secret", {"token": "private-value"}])
async def test_session_scrubbing_exception_rejects_non_uuid_values(monkeypatch, session_value):
    exporter = InMemorySpanExporter()
    monkeypatch.setattr(tracing, "OTLPSpanExporter", lambda **kwargs: exporter)
    capture = tracing.LensTracing(Settings(
        _env_file=None, trace_endpoint="http://127.0.0.1:4318/v1/traces", trace_api_key="synthetic",
    ))
    try:
        with capture.instrumentation.tracer.start_as_current_span(
            "moyai", attributes={"metadata": json.dumps({"moyai_session_id": session_value})},
        ):
            pass
        assert capture.logfire.force_flush()
        metadata = json.loads(exporter.get_finished_spans()[0].attributes["metadata"])
        assert metadata["moyai_session_id"] == "[Scrubbed due to 'session']"
    finally:
        await capture.close()


@pytest.mark.parametrize("include_content", [False, True])
@pytest.mark.parametrize("failure", [None, ToolFailed, ModelRetry, WorkspaceUnavailableError])
async def test_tool_content_and_diagnostics_follow_flag(monkeypatch, include_content, failure):
    """Exercise the SDK's actual tool spans, message summaries and exception paths."""
    exporter = InMemorySpanExporter()
    monkeypatch.setattr(tracing, "OTLPSpanExporter", lambda **kwargs: exporter)
    capture = tracing.LensTracing(Settings(
        _env_file=None, trace_endpoint="http://127.0.0.1:4318/v1/traces",
        trace_api_key="synthetic-export-key", gateway_key="synthetic-gateway-key",
        trace_include_content=include_content,
    ))
    arguments = {
        "query": "trace-diagnostic-query",
        "options": {"api_key": "unconfigured-sensitive-value", "token_count": 4},
    }
    detail = (
        "Search unavailable: missing_scope channels:history. "
        "Authorization: Bearer unconfigured-bearer-value; key synthetic-gateway-key"
    )
    observed = []

    def search(query: str, options: dict) -> dict:
        observed.append((query, options))
        if failure:
            raise failure(detail)
        return {"text": "Authentication guide found", "api_key": "unconfigured-sensitive-result",
                "clientSecret": "unconfigured-camelcase-secret",
                "gateway": "synthetic-gateway-key", "token_count": 4}

    def respond(messages, info):
        if not any(isinstance(message, ModelResponse) for message in messages):
            return ModelResponse(parts=[ToolCallPart("search", arguments, tool_call_id="trace-proof-call")])
        return ModelResponse(parts=[TextPart("Trace review completed.")])

    agent = Agent(FunctionModel(respond), tools=[search], instructions="private-system-instruction",
                  capabilities=[Instrumentation(settings=capture.instrumentation)])
    try:
        if failure is WorkspaceUnavailableError:
            with pytest.raises(WorkspaceUnavailableError, match="missing_scope"):
                await agent.run("Review this trace.")
        else:
            await agent.run("Review this trace.")
        assert capture.logfire.force_flush()
        spans = exporter.get_finished_spans()
        tools = [span for span in spans if span.attributes.get("gen_ai.tool.name") == "search"]
        assert len(tools) == 1
        tool = tools[0]
        payload = json.dumps([{
            "attributes": dict(span.attributes or {}), "status": span.status.description,
            "events": [dict(event.attributes or {}) for event in span.events],
        } for span in spans])
        assert ("trace-diagnostic-query" in payload) is include_content
        if include_content:
            exported_args = json.loads(tool.attributes["gen_ai.tool.call.arguments"])
            assert exported_args["query"] == arguments["query"]
            assert exported_args["options"]["token_count"] == 4
            assert exported_args["options"]["api_key"] != arguments["options"]["api_key"]
            if failure:
                assert tool.attributes["error.type"] == tool.attributes["exception.type"]
                assert "missing_scope channels:history" in tool.attributes["exception.message"]
                assert any("missing_scope" in event.attributes.get("exception.message", "")
                           for event in tool.events)
                assert any("exception.stacktrace" in event.attributes for event in tool.events)
                if failure is not WorkspaceUnavailableError:
                    assert "missing_scope" in tool.attributes["gen_ai.tool.call.result"]
            else:
                assert "error.type" not in tool.attributes
                output = json.loads(tool.attributes["gen_ai.tool.call.result"])
                assert output["text"] == "Authentication guide found"
                assert output["token_count"] == 4
        else:
            assert "gen_ai.tool.call.arguments" not in tool.attributes
            assert "gen_ai.tool.call.result" not in tool.attributes
            assert "missing_scope" not in payload
            assert "Authentication guide found" not in payload
        for excluded in (
            "synthetic-gateway-key", "synthetic-export-key", "unconfigured-sensitive-value",
            "unconfigured-camelcase-secret",
            "unconfigured-sensitive-result", "unconfigured-bearer-value", "private-system-instruction",
        ):
            assert excluded not in payload
        assert observed == [(arguments["query"], arguments["options"])]
        assert arguments["options"]["api_key"] == "unconfigured-sensitive-value"
    finally:
        await capture.close()

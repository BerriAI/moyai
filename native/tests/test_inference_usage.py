from __future__ import annotations

import json
from contextlib import contextmanager

import httpx2 as httpx
import pytest
from pydantic_ai.durable_exec.temporal import PydanticAIWorkflow
from pydantic_ai.messages import ModelRequest, ModelResponse, TextPart, UserPromptPart
from sqlalchemy import select
from temporalio import workflow

from moyai import inference_usage
from moyai.contracts import RunScope
from moyai.inference_usage import (
    INFERENCE_ACTIVITY,
    InferenceActivity,
    InferenceUsage,
    InferenceUsageTransport,
    money,
)

SCOPE = RunScope("session", "turn", "actor", "route-alias")


@workflow.defn(sandboxed=False)
class CompactionQualification(PydanticAIWorkflow):
    @workflow.run
    async def run(self, scope: RunScope) -> str:
        agent = self.__pydantic_ai_agents__[0]
        result = await agent.run(
            "Continue the task.", deps=scope, message_history=[
                ModelRequest(parts=[UserPromptPart("Earlier task context.")]),
                ModelResponse(parts=[TextPart("Earlier answer.")]),
            ],
        )
        return result.output


@pytest.fixture(autouse=True)
def accounting_result_deadline(monkeypatch):
    # Content/receipt assertions should not depend on a loaded CI runner
    # committing to PostgreSQL within the production best-effort deadline.
    # The contention test below sets its own short deadline and verifies that
    # database stalls cannot cause another paid model request.
    monkeypatch.setattr(inference_usage, "WRITE_TIMEOUT_SECONDS", 10.0)


class WireStream(httpx.AsyncByteStream):
    def __init__(self, body: bytes, *, size: int = 17, fail: bool = False):
        self.body, self.size, self.fail = body, size, fail
        self.closed = False

    async def __aiter__(self):
        for offset in range(0, len(self.body), self.size):
            yield self.body[offset:offset + self.size]
        if self.fail:
            raise httpx.ReadError("synthetic transport interruption")

    async def aclose(self):
        self.closed = True


@contextmanager
def bound(runtime, *, scope=SCOPE, attempt="workflow/activity/1"):
    context = InferenceActivity(runtime.database, scope, attempt)
    token = INFERENCE_ACTIVITY.set(context)
    try:
        yield context
    finally:
        INFERENCE_ACTIVITY.reset(token)


def payload(*, cost=None, identifier="response-one"):
    usage = {
        "input_tokens": 11, "output_tokens": 7, "total_tokens": 18,
        "input_tokens_details": {"cached_tokens": 3, "cache_write_tokens": 2},
        "output_tokens_details": {"reasoning_tokens": 4},
    }
    if cost is not None:
        usage["x_litellm_response_cost"] = cost
    return {
        "id": identifier, "object": "response", "created_at": 1_792_051_200,
        "model": "provider-model", "status": "completed", "error": None,
        "output": [{
            "id": "msg_1", "type": "message", "role": "assistant", "status": "completed",
            "content": [{"type": "output_text", "text": "Private response content.", "annotations": []}],
        }],
        "usage": usage,
    }


def event(value):
    return b"data: " + json.dumps(value).encode() + b"\n\n"


def sse(*, cost=None):
    terminal = payload(cost=cost)
    created = {**terminal, "status": "in_progress", "usage": None, "output": []}
    return b"".join([
        event({"type": "response.created", "sequence_number": 0, "response": created}),
        event({
            "type": "response.output_item.added", "sequence_number": 1, "output_index": 0,
            "item": {**terminal["output"][0], "content": []},
        }),
        event({
            "type": "response.content_part.added", "sequence_number": 2,
            "output_index": 0, "content_index": 0, "item_id": "msg_1",
            "part": {"type": "output_text", "text": "", "annotations": []},
        }),
        event({
            "type": "response.output_text.delta", "sequence_number": 3,
            "output_index": 0, "content_index": 0, "item_id": "msg_1", "delta": "Private response content.",
        }),
        event({"type": "response.completed", "sequence_number": 4, "response": terminal}),
        b"data: [DONE]\n\n",
    ])


async def rows(runtime):
    async with runtime.database.sessions() as db:
        return list((await db.scalars(select(InferenceUsage).order_by(InferenceUsage.created_at))).all())


def transport(body, *, headers=None, status=200, size=17, fail=False):
    stream = WireStream(body, size=size, fail=fail)
    async def handler(request):
        return httpx.Response(status, headers=headers or {"content-type": "application/json"}, stream=stream)
    return InferenceUsageTransport(httpx.MockTransport(handler)), stream


async def request(runtime, body, *, headers=None, attempt="workflow/activity/1", scope=SCOPE, **kwargs):
    adapter, stream = transport(body, headers=headers, **kwargs)
    with bound(runtime, scope=scope, attempt=attempt) as context:
        async with httpx.AsyncClient(transport=adapter) as client:
            response = await client.post(
                "https://gateway.invalid/v1/responses",
                json={"model": "route-alias", "input": "Private prompt content."},
                headers={"Authorization": "Bearer synthetic-never-persist"},
            )
        return response, context, stream


@pytest.mark.parametrize("value", [None, True, False, "-1", "NaN", "Infinity", "1e100000", "1e-100000", {}, []])
def test_money_rejects_untrusted_or_unbounded_values(value):
    assert money(value) is None


@pytest.mark.parametrize(("value", "expected"), [(0, "0"), ("0.0000", "0"), ("0.012300", "0.0123"), ("1e-6", "0.000001")])
def test_money_preserves_reported_precision_and_actual_zero(value, expected):
    assert money(value) == expected

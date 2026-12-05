"""Assembled API + real PostgreSQL boundaries; supplementary to real-app UI proof."""

import json
import os
from contextlib import asynccontextmanager
from types import SimpleNamespace

import httpx
import pytest
import test_product_credential_execution as credential_tests
from fastapi import APIRouter
from pydantic_ai import Conversation, ConversationTypeAdapter, DeferredToolRequests
from pydantic_ai.messages import (
    FunctionToolCallEvent,
    FunctionToolResultEvent,
    ModelRequest,
    ModelResponse,
    ToolCallPart,
    ToolReturnPart,
)
from test_product_credential_execution import provide, request_body
from test_product_identity import google_cookie

from moyai.api import create_app
from moyai.models import Turn
from moyai.presentation import public_event, saved_activity
from moyai.product_slack_controls import question_results, record_replies

pytestmark = pytest.mark.skipif(not os.getenv("MOYAI_TEST_POSTGRES"), reason="Disposable local PostgreSQL required.")
admitted_product = credential_tests.admitted_product
product_database = credential_tests.product_database
credentials = credential_tests.credentials


async def mixed_request(f):
    args = request_body()
    result = await f.service.request(f.scope, f.scope.turn_id, "credential-call", args)
    credential = ToolCallPart("credentials_request", {"request": args.model_dump(mode="json")}, tool_call_id="credential-call")
    question = ToolCallPart("ask_user_question", {"questions": [{
        "header": "Destination", "question": "Choose the receiver.", "multi_select": False,
        "options": [
            {"label": "Local", "description": "Only the disposable local receiver."},
            {"label": "Skip", "description": "Do not configure a receiver."},
        ],
    }]}, tool_call_id="question-call")
    approval = ToolCallPart("authorized_action", {}, tool_call_id="approval-call")
    pending = DeferredToolRequests(
        calls=[credential, question], approvals=[approval],
        metadata={"credential-call": {"kind": "credential_request", **result}},
    )
    conversation = Conversation(messages=[ModelResponse(parts=[credential, question, approval])], deferred_tool_requests=pending)
    await f.product.database.save_result(
        f.scope, conversation=ConversationTypeAdapter.dump_json(conversation).decode(),
        output="", workspace=None, usage={}, deferred=True,
    )
    return result, pending


@asynccontextmanager
async def assembled_client(f, runtime, monkeypatch, *, sub=None, email="admin@example.test"):
    # Use the real app factory and auth/CSRF dependencies. Unrelated OAuth routes
    # are empty because this SQL fixture seeds only canonical identity/vault data.
    def oauth_routes(*, authorize):
        return APIRouter()

    with monkeypatch.context() as patch:
        patch.setattr(runtime, "database", f.product.database)
        patch.setattr(runtime, "security", f.runtime.security)
        patch.setattr(runtime, "product", f.runtime.product)
        patch.setattr(runtime, "product_identity", f.product.adapter)
        patch.setattr(runtime, "product_secrets", f.vault)
        patch.setattr(runtime, "settings", f.product.settings.model_copy(update={
            "public_url": f.runtime.product.settings.public_url,
        }))
        for provider in ("google", "okta", "entra"):
            patch.setattr(f.runtime.product, provider, SimpleNamespace(routes=oauth_routes), raising=False)
        patch.setattr(f.runtime, "product_secrets", f.vault, raising=False)
        cookie, csrf = google_cookie(f.product.adapter, sub=sub or f.product.subject, email=email)
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=create_app(runtime, run_dispatcher=False)),
            base_url=runtime.settings.public_url, cookies={"workspace_session": cookie},
            headers={"Origin": runtime.settings.public_url, "X-CSRF-Token": csrf},
        ) as client:
            yield client


def answers(turn_id):
    return {
        "turn_id": turn_id, "request_key": "mixed-api-answer",
        "approvals": {"approval-call": True},
        "answers": {"question-call": {"answers": [{"header": "Destination", "selected": ["Local"]}]}},
    }


async def test_last_credential_resolution_resumes_previously_recorded_slack_answers(credentials):
    f = credentials
    pending, requests = await mixed_request(f)
    async with f.product.database.sessions() as db:
        turn = await db.get(Turn, f.turn.id)
    await record_replies(
        f.runtime, f.product.actor, turn,
        calls=question_results(requests, "Local"), approvals={"approval-call": False},
    )
    response = await f.service.resolve(None, f.product.principal, pending["request_id"], provide())
    assert response["resumed"]
    async with f.product.database.sessions() as db:
        resumed = await db.get(Turn, response["turn_id"])
        results = json.loads(f.runtime.security.unseal(resumed.deferred_results))
        assert results["calls"]["credential-call"]["status"] == "provided"
        assert results["approvals"]["approval-call"] is False
        assert "Local" in json.dumps(results["calls"]["question-call"])


def test_live_and_saved_credential_details_stay_private_and_failures_stay_failed():
    call = ToolCallPart("credentials_run", {"request": {"command": "sensitive command context"}}, tool_call_id="one")
    result = ToolReturnPart("credentials_run", "sensitive command output", tool_call_id="one", outcome="failed")
    live = [public_event(FunctionToolCallEvent(call)), public_event(FunctionToolResultEvent(result))]
    saved = saved_activity([ModelResponse(parts=[call], run_id="run"), ModelRequest(parts=[result], run_id="run")], "run")
    assert saved == live and live[1]["failed"] is True
    assert live[0]["arguments"] is None and live[1]["content"] is None
    assert "sensitive" not in json.dumps(saved)

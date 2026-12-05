"""Google account changes preserve computers without preserving tool authority."""

from __future__ import annotations

import time
from dataclasses import replace
from typing import Protocol

import pytest
import requests
import test_google_personal_oauth as google_fixtures
from app.google_apps import GoogleProvider
from pydantic import JsonValue, TypeAdapter
from pydantic_ai import Conversation, ConversationTypeAdapter
from pydantic_ai.messages import ModelRequest, ModelResponse, TextPart, ToolCallPart, ToolReturnPart

from moyai.contracts import ExecutionContext, Grant, NewSession, RunScope
from moyai.dot_models import DotSlackConversation
from moyai.models import Connection
from moyai.oauth_models import OAuthCredential
from moyai.personal_oauth import connection_id
from moyai.runtime import Runtime

oauth = google_fixtures.oauth
google_oauth = google_fixtures.google_oauth

COMPUTER = {"provider": "modal", "id": "synthetic-retained-google-computer"}
PRIVATE_TRACE = "Private provider response from the previous account authority."
PUBLIC_REPLY = "The requested notes are ready."


class GoogleBackend(Protocol):
    queue: list[dict[str, JsonValue]]
    requests: list[requests.PreparedRequest]


async def expired_google_credential(runtime: Runtime, identity: str) -> tuple[str, int, int]:
    async with runtime.database.sessions.begin() as db:
        saved = await db.get(OAuthCredential, identity)
        account = await db.get(Connection, identity)
        assert saved is not None and account is not None
        tokens = TypeAdapter(dict[str, JsonValue]).validate_json(runtime.security.unseal(saved.encrypted))
        tokens["expires_at"] = time.time() - 1
        saved.encrypted = runtime.security.seal(tokens)
        return saved.encrypted, saved.revision, account.revision


async def assert_google_credential_unchanged(
    runtime: Runtime, identity: str, expected: tuple[str, int, int],
) -> None:
    async with runtime.database.sessions() as db:
        saved = await db.get(OAuthCredential, identity)
        account = await db.get(Connection, identity)
        assert saved is not None and account is not None and account.enabled
        assert (saved.encrypted, saved.revision, account.revision) == expected


def google_read(provider: GoogleProvider) -> tuple[str, dict[str, object]]:
    if provider == "gmail":
        return "gmail_message", {"message_id": "18f000001"}
    return "google_calendar_event", {"event_id": "event-123"}


async def destination(runtime, actor, target):
    dot = await runtime.database.dots.open(actor)
    if target == "dot":
        return dot
    root = await runtime.database.create_session(actor, NewSession(visibility="private"))
    async with runtime.database.sessions.begin() as db:
        db.add(DotSlackConversation(session_id=root.id, dot_session_id=dot))
    return root.id


async def prepare(runtime, client, session_id, key, *, selections=()):
    response = await client.post(f"/api/sessions/{session_id}/messages", json={
        "prompt": "Continue with my currently connected accounts.", "request_key": key,
        "connections": list(selections),
    })
    assert response.status_code == 202, response.text
    turn = await runtime.database.claim_next()
    assert turn.id == response.json()["id"]
    return await runtime.admission.prepare(turn.id)


async def preserve_computer(runtime, prepared, *, finish=True):
    await runtime.database.save_workspace_reference(prepared.scope, COMPUTER)
    if finish:
        conversation = ConversationTypeAdapter.dump_json(Conversation(
            conversation_id=prepared.scope.conversation_id,
            messages=[
                ModelResponse(parts=[ToolCallPart("private_read", {}, "original-read")]),
                ModelRequest(parts=[ToolReturnPart("private_read", PRIVATE_TRACE, "original-read")]),
                ModelResponse(parts=[TextPart(PUBLIC_REPLY)]),
            ],
        )).decode()
        assert await runtime.database.save_result(
            prepared.scope, conversation=conversation, output=PUBLIC_REPLY, workspace=None, usage={},
        )
        await runtime.database.settle(prepared.scope.turn_id)


async def opt_out(runtime, actor, client):
    async with runtime.database.sessions() as db:
        account = await db.get(Connection, connection_id(actor.id, "gmail"))
        revision = account.revision
    response = await client.patch("/api/personal-connections/gmail/attention", json={
        "revision": revision, "use_proactively": False,
    })
    assert response.status_code == 200, response.text


def scope(grants, **kwargs):
    return RunScope("session", "turn", "owner", "model", grants=grants, **kwargs)


def google_grant(provider="gmail", **kwargs):
    return Grant("google-account", provider, 1, "encrypted-empty", policy={"oauth": True}, **kwargs)


@pytest.mark.parametrize("provider", ["gmail", "google_calendar"])
@pytest.mark.parametrize("surface", ["web", "automation"])
def test_private_google_computer_identity_is_separate_from_read_authority(provider, surface):
    grant = google_grant(provider)
    original = scope([grant], surface=surface)
    changed = replace(original, grants=[replace(grant, revision=2)])
    assert original.workspace_key == changed.workspace_key == replace(original, grants=[]).workspace_key
    assert original.grants_key != changed.grants_key
    assert original.conversation_id != changed.conversation_id
    assert original.memory_namespace != changed.memory_namespace
    assert replace(original, actor_id="another-owner").workspace_key != original.workspace_key
    assert replace(original, visibility="shared").workspace_key != original.workspace_key


@pytest.mark.parametrize("boundary", [
    "writable", "not_oauth", "product_account", "shared_session", "shared_authority", "slack_authority",
])
def test_google_exemption_does_not_apply_outside_private_host_read_grants(boundary):
    grant = google_grant()
    original = scope([grant])
    if boundary == "writable":
        grant.read_only = False
    elif boundary == "not_oauth":
        grant.policy = {"oauth": False}
    elif boundary == "product_account":
        grant.policy["product"] = {}
    elif boundary == "shared_session":
        original.visibility = "shared"
    elif boundary == "shared_authority":
        original.execution_context = ExecutionContext("shared", "web")
    else:
        original.execution_context = ExecutionContext("private", "slack")
    assert original.workspace_key != replace(original, grants=[replace(grant, revision=2)]).workspace_key


def test_existing_shared_slack_github_exemption_and_other_grant_fences_remain():
    github = Grant("personal-github", "github", 1, "encrypted-empty", policy={"oauth": True})
    computer = Grant("computer-account", "mcp", 1, "encrypted-computer-credential")
    original = scope([github, computer], visibility="shared", surface="slack")
    next_owner = replace(original, actor_id="another-owner", grants=[replace(github, revision=2), computer])
    assert original.workspace_key == next_owner.workspace_key
    assert original.grants_key != next_owner.grants_key
    assert original.memory_namespace != next_owner.memory_namespace
    assert original.workspace_key != replace(
        original, grants=[github, replace(computer, revision=2)],
    ).workspace_key
    private = replace(original, visibility="private", surface="web")
    assert private.workspace_key != replace(private, grants=[replace(github, revision=2), computer]).workspace_key

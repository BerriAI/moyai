"""Host synchronization uses real authorization/persistence; provider fixtures are supplemental."""

from __future__ import annotations

from unittest.mock import AsyncMock

import pytest
from pydantic_ai import Conversation, ConversationTypeAdapter
from test_personal_dot import observer

from moyai import dot_sync
from moyai.connection_policy import ConnectionPolicy
from moyai.dot_contracts import DotJudgment, DotResearch
from moyai.models import Connection
from moyai.oauth_models import OAuthCredential

EMPTY = ConversationTypeAdapter.dump_json(Conversation()).decode()
QUIET = DotJudgment(items=[], notify_observation=None, message="").model_dump_json()


@pytest.fixture
def google(monkeypatch):
    probe = AsyncMock(return_value={
        "status": "full_sync_required", "scan_start_history_id": "100", "checkpoint_history_id": None,
    })
    recent = AsyncMock(return_value={
        "messages": [{"id": "abc123", "revision": "99", "text": "The weekly newsletter."}],
        "complete": True, "older_messages_available": True,
    })
    monkeypatch.setattr(dot_sync, "access_token", AsyncMock(return_value="synthetic"))
    monkeypatch.setattr(dot_sync.gmail_sync, "probe", probe)
    monkeypatch.setattr(dot_sync.gmail_sync, "read_recent", recent)
    return probe, recent


async def gmail_observer(runtime, actor):
    async with runtime.database.sessions.begin() as db:
        account = Connection(
            owner_id=actor.id, kind="gmail", name="Test inbox", credential=runtime.security.seal(""),
            read_only=True, enabled=True, shared=False,
            policy=ConnectionPolicy(
                oauth=True, oauth_account="test-account", allowed_tools=["search", "message"],
            ).model_dump_json(),
        )
        db.add(account)
        await db.flush()
        db.add(OAuthCredential(connection_id=account.id, encrypted=runtime.security.seal({}), revision=1))
    return await observer(runtime, actor, connection=account, discovery=True)


async def finish(runtime, prepared, *, complete=True):
    await runtime.database.dots.discovery.judgment_input(
        prepared.scope, DotResearch(coverage="complete" if complete else "partial", observations=[]).model_dump_json(),
        EMPTY,
    )
    assert await runtime.database.save_result(
        prepared.scope, conversation=EMPTY, output=QUIET, workspace=None, usage={"requests": 1},
    )
    await runtime.database.settle(prepared.scope.turn_id)


async def seeded(runtime, actor, google, *, complete=True):
    destination, connection, automation, prepared = await gmail_observer(runtime, actor)
    first = await dot_sync.prepare(runtime.database, prepared.scope)
    assert not first.skip and "weekly newsletter" in first.prompt
    await finish(runtime, prepared, complete=complete)
    google[0].return_value = {
        "status": "unchanged", "checkpoint_history_id": "100", "scan_start_history_id": None,
    }
    return destination, connection, automation, prepared


async def later(runtime, actor, setup):
    return (await observer(runtime, actor, *setup[:3], discovery=True))[3]

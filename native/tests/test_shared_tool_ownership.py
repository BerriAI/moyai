"""Shared web tool rights are bound to a turn and evaluated separately for each reviewer."""
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException
from pydantic import TypeAdapter
from pydantic_ai import DeferredToolRequests
from pydantic_ai.messages import ToolCallPart

from moyai.contracts import Grant, PreparedTurn, RunScope
from moyai.models import Session, Turn, User
from moyai.shared_tool_reviews import visible_requests


@pytest.mark.parametrize('mode,reviewer,expected', [
    ('message_sender', 'alice', {'common'}), ('message_sender', 'bob', {'common', 'personal'}),
    ('message_sender', 'carol', {'common'}), ('session_creator', 'alice', {'common', 'personal'}),
    ('session_creator', 'bob', set()), ('session_creator', 'carol', set()),
])
async def test_review_projects_only_calls_on_the_reviewers_connections(mode, reviewer, expected):
    owner = 'alice' if mode == 'session_creator' else 'bob'
    common = Grant('11111111-common', 'mcp', 4, 'sealed', False)
    personal = Grant('22222222-personal', 'mcp', 2, 'sealed', False)
    scope = RunScope('room', 'turn', 'bob', 'model', [common, personal], visibility='shared', billing_payer_id=owner, tool_ownership=mode)
    prepared = PreparedTurn(scope, prompt='Use inventory', conversation=None, workspace=None)
    turn = Turn(id='turn', session_id='room', actor_id='bob', billing_payer_id=owner, billing_payer_version='v1', tool_ownership=mode,
                preparation=TypeAdapter(PreparedTurn).dump_json(prepared).decode())
    session = Session(id='room', owner_id='alice', surface='restricted_web')
    user = User(id=reviewer)

    async def resolve(_db, account, ids, **_kwargs):
        if ids == [common.id]:
            return [common]
        if account == owner and ids == [personal.id]:
            return [personal]
        raise HTTPException(403)

    database = SimpleNamespace(_identity=lambda: SimpleNamespace(authorize_admission=AsyncMock()), security=SimpleNamespace(unseal=lambda x: x),
        _actor_product_grant=AsyncMock(), allowed_session=AsyncMock(), resolve_grants=resolve,
        same_person=AsyncMock(side_effect=lambda db, user, identity: user.id == identity))
    pending = DeferredToolRequests(approvals=[ToolCallPart('mcp_11111111_write', {}, 'common'),
                                             ToolCallPart('mcp_22222222_write', {}, 'personal')],
                                   metadata={'personal': {'detail': 'personal'}, 'common': {'detail': 'common'}})
    db = SimpleNamespace(get=AsyncMock(return_value=User(id=owner, enabled=True)))
    projection = await visible_requests(database, db, session, turn, user, pending, {})
    assert ({call.tool_call_id for call in projection.approvals} if projection else set()) == expected
    assert (set(projection.metadata) if projection else set()) == expected
    assert scope.tool_actor_id == turn.tool_actor_id == owner
    assert scope.workspace_key == RunScope('room', 'another', 'carol', 'model', [], visibility='shared').workspace_key

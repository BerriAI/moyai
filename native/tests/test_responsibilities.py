from __future__ import annotations

import json
from uuid import uuid4

import pytest
from pydantic import ValidationError
from sqlalchemy import update

from moyai.contracts import NewMessage, NewSession
from moyai.responsibility_contracts import NewResponsibility, ResponsibilityEvidence
from moyai.responsibility_models import Responsibility, ResponsibilityAssignment


async def enroll(runtime, actor, source=None, **values):
    source = source or await runtime.database.create_session(actor, NewSession(visibility="private"))
    row = await runtime.database.responsibilities.create(actor, NewResponsibility(
        source_session_id=source.id, request_key=str(uuid4()), model="test",
        objective="Tell me when launch readiness changes.", **values,
    ))
    return source, row


async def source_answer(runtime, actor, source, output="The release is now ready.", settle=True):
    turn = await runtime.admission.submit(actor, source.id, NewMessage(prompt="Check readiness.", request_key=str(uuid4())))
    await runtime.database.claim_batch(20)
    prepared = await runtime.admission.prepare(turn.id)
    await runtime.database.save_result(prepared.scope, conversation='{"messages":[]}', output=output, workspace=None, usage={})
    if settle:
        await runtime.database.settle(turn.id)
    return turn


async def tick(runtime, identity):
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(Responsibility).where(Responsibility.id == identity).values(next_check_at="2000"))
    await runtime.database.responsibilities.tick(identity)


async def assignment(runtime, identity):
    async with runtime.database.sessions() as db:
        row = await db.get(Responsibility, identity)
        return await db.get(ResponsibilityAssignment, row.active_turn_id) if row.active_turn_id else None


async def worker(runtime, identity):
    binding = await assignment(runtime, identity)
    assert binding
    await runtime.database.claim_batch(20)
    prepared = await runtime.admission.prepare(binding.turn_id)
    evidence = json.loads(runtime.security.unseal(binding.evidence))
    decision = json.dumps({
        "action": "notify", "summary": "Launch readiness changed. Review the release.",
        "evidence": [{"message_id": evidence[0]["message_id"], "quote": evidence[0]["text"]}],
    })
    return binding, prepared, decision


async def finish(runtime, prepared, decision):
    accepted = await runtime.database.save_result(
        prepared.scope, conversation='{"messages":[]}', output=decision, workspace=None, usage={"input_tokens": 50},
    )
    if accepted:
        await runtime.database.settle(prepared.scope.turn_id)
    return accepted


def test_whitespace_is_not_source_evidence():
    with pytest.raises(ValidationError):
        ResponsibilityEvidence(message_id=1, quote=" \n\t")

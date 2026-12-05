"""Saved owner controls and activity explanations through their actual services."""

from uuid import uuid4

from pydantic_ai import RunContext, RunUsage
from pydantic_ai.models.test import TestModel
from test_dot_discovery import publish, research
from test_personal_dot import observer

from moyai.contracts import NewMessage


async def finding(runtime, actor, *, coverage="complete", notify=True):
    destination, connection, _, prepared = await observer(runtime, actor, discovery=True)
    _, conversation = await research(runtime, prepared, coverage=coverage)
    await publish(runtime, prepared, conversation, notify=notify)
    item = (await runtime.database.dots.discovery.list(actor)).items[0]
    return destination, connection, prepared, item


async def human(runtime, actor, destination):
    turn = await runtime.database.admission.submit(actor, destination, NewMessage(
        prompt="Dismiss the customer reply follow-up.", request_key=uuid4().hex,
    ))
    await runtime.database.claim_batch(20)
    prepared = await runtime.database.admission.prepare(turn.id)
    return RunContext(
        deps=prepared.scope, model=TestModel(), usage=RunUsage(),
        run_id=prepared.scope.root_run_id, tool_call_id="owner-edit", messages=[],
    )

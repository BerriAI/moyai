from __future__ import annotations

from uuid import uuid4

import pytest
from fastapi import HTTPException
from pydantic_ai import RunContext, RunUsage
from pydantic_ai.models.test import TestModel

from moyai.contracts import NewMessage, NewSession
from moyai.goal_models import Goal, GoalTurn
from moyai.goal_tools import GoalCapability
from moyai.goals import is_goal_command, parse_command
from moyai.models import Connection, User
from moyai.product_schema import GOAL_SCHEMA_VERSION, MESSAGE_SOURCE_SCHEMA_VERSION, application_metadata


async def command(runtime, actor, session_id, text, key=None, **kwargs):
    return await runtime.database.goals.command(
        actor, session_id, NewMessage(prompt=text, request_key=key or str(uuid4()), **kwargs),
    )


async def start(runtime, actor, prompt="/goal Finish the verified task."):
    session = await runtime.database.create_session(actor, NewSession(visibility="private"))
    result = await command(runtime, actor, session.id, prompt)
    return session, result["id"]


async def goal(runtime, session_id):
    async with runtime.database.sessions() as db:
        return runtime.database.goals.view(await db.get(Goal, session_id))


async def finish(runtime, *, decision=None, evidence="Verified", usage=None, deferred=False):
    turn = await runtime.database.claim_next()
    assert turn is not None
    prepared = await runtime.admission.prepare(turn.id)
    if decision:
        async with runtime.database.sessions.begin() as db:
            binding = await db.get(GoalTurn, turn.id)
            binding.decision = decision
            binding.evidence = runtime.security.seal(evidence)
    await runtime.database.save_result(
        prepared.scope, conversation='{"messages":[]}', output="Progress saved.",
        workspace=None, usage=usage or {}, deferred=deferred,
    )
    if not deferred:
        await runtime.database.settle(turn.id)
    return turn, prepared


@pytest.mark.parametrize("text,expected", [
    ("/goal", True), ("/goal Do it", True), ("  /goal pause", True),
    ("/goals", False), ("/goal/file", False), ("Discuss /goal pause", False),
    ("    /goal pause", False), ("\t/goal pause", False),
])
def test_only_leading_command(text, expected):
    assert is_goal_command(text) is expected


@pytest.mark.parametrize("text", ["/goal edit", "/goal --budget 0 task", "/goal " + "x" * 4001])
def test_invalid_goal(text):
    with pytest.raises(HTTPException):
        parse_command(text)


def test_versioned_migration_preserves_previous_inventory():
    old = application_metadata("native", version=MESSAGE_SOURCE_SCHEMA_VERSION)
    new = application_metadata("native", version=GOAL_SCHEMA_VERSION)
    assert set(new.tables) - set(old.tables) == {
        "native.moyai_goals", "native.moyai_goal_turns", "native.moyai_goal_receipts",
    }


async def report_complete(runtime, prepared, *, input_id=None, call_id="verified-goal"):
    ctx = RunContext(
        deps=prepared.scope, model=TestModel(), usage=RunUsage(),
        run_id=prepared.scope.turn_id, tool_call_id=call_id,
        metadata={"moyai_input_id": input_id} if input_id else {},
    )
    tools = GoalCapability(runtime.database.goals).tools.tools
    return await tools["update_goal"].function(ctx, "complete", "Verified the objective and current guidance.")


async def mismatched_followup(runtime, actor, session_id, mismatch):
    selected_actor, options = actor, {}
    if mismatch == "actor":
        async with runtime.database.sessions.begin() as db:
            selected_actor = User(username="teammate", display_name="Teammate", password="unused")
            db.add(selected_actor)
    elif mismatch == "model":
        runtime.settings.model_catalog = "other"
        options["model"] = "other"
    else:
        async with runtime.database.sessions.begin() as db:
            connection = Connection(
                owner_id=actor.id, name="Other account", kind="github", shared=True,
                credential=runtime.security.seal("synthetic credential"),
            )
            db.add(connection)
            await db.flush()
            options["connections"] = [connection.id]
    return await runtime.admission.submit(selected_actor, session_id, NewMessage(
        prompt="Queue separate follow-up work.", request_key=f"followup-{mismatch}", **options,
    ))

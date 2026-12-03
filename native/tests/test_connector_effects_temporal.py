"""Temporal contract/replay regressions with fixture model/provider, not live E2E."""

import asyncio
import json

import httpx
import pytest
from pydantic_ai.durable_exec.temporal import PydanticAIPlugin
from pydantic_ai.messages import ToolReturnPart
from pydantic_ai.models.function import DeltaToolCall
from pydantic_ai.toolsets import FunctionToolset
from sqlalchemy import select
from temporalio import activity, workflow
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Replayer

from moyai.connections import SERVICES
from moyai.connector_budgets import SourceState
from moyai.contracts import NewMessage, NewSession
from moyai.models import Connection, ConnectorBudget, Effect, new_id
from moyai.storage import encrypted_converter
from moyai.worker import make_worker
from moyai.worker_capacity import ActivityCapacity
from moyai.workflow import TurnWorkflow


@pytest.mark.parametrize(("legacy", "legacy_budget", "failing"), [
    (False, False, False), (True, True, False), (False, True, False), (False, False, True),
])
async def test_connector_receipts_replay_pre_marker_and_current_histories(
    runtime, actor, monkeypatch, legacy, legacy_budget, failing,
):
    calls, replaying = [], False

    class Provider:
        def __init__(self, **kwargs):
            assert activity.in_activity() and not replaying

        def get_toolset(self):
            tools = FunctionToolset()

            @tools.tool_plain(metadata={"annotations": {"readOnlyHint": failing}})
            async def write() -> dict:
                assert activity.in_activity() and not replaying
                calls.append(True)
                if failing:
                    raise httpx.ReadTimeout("Fixture read timeout")
                return {"id": "fixture-provider-receipt"}

            return tools

    monkeypatch.setitem(SERVICES, "notion", Provider)
    async with runtime.database.sessions.begin() as db:
        connection = Connection(
            id=new_id(), owner_id=actor.id, kind="notion", name="Receipt provider",
            credential=runtime.security.seal("test-only"), read_only=False,
            policy=json.dumps({"require_approval": False}),
        )
        db.add(connection)
    name = f"notion_{connection.id[:8]}_write"

    async def stream(messages, info):
        returned = [
            part for message in messages for part in message.parts
            if isinstance(part, ToolReturnPart) and part.tool_name == name
        ]
        available = {tool.name for tool in info.function_tools}
        if returned and (not failing or len(returned) >= 6 or name not in available):
            yield "The source is unavailable." if failing else "The action completed."
        elif name not in available:
            yield {0: DeltaToolCall(
                name="search_tools", json_args=json.dumps({"queries": [name]}), tool_call_id="discover",
            )}
        else:
            yield {0: DeltaToolCall(name=name, json_args="{}", tool_call_id=f"durable-call-{len(returned)}")}

    runtime.models["test"].stream_function = stream
    session = await runtime.database.create_session(actor, NewSession(visibility="private"))
    turn = await runtime.admission.submit(actor, session.id, NewMessage(
        prompt="Exercise the selected connector.", request_key="connector-replay", connections=[connection.id],
    ))
    await runtime.database.claim_next()
    converter = encrypted_converter(runtime.security, runtime.objects)
    original_patched = workflow.patched
    if legacy or legacy_budget:
        # Generate the pre-marker branch without inserting a marker into its
        # history. This tests compatibility logic, not a production-history corpus.
        disabled = {
            *({"moyai-connector-effects-v1"} if legacy else set()),
            *({"moyai-connector-budgets-v1"} if legacy_budget else set()),
        }
        monkeypatch.setattr(workflow, "patched", lambda key: False if key in disabled else original_patched(key))
    async with await WorkflowEnvironment.start_local(
        plugins=[PydanticAIPlugin()], data_converter=converter,
    ) as environment:
        runtime.client = environment.client
        async with make_worker(runtime):
            handle = await runtime.client.start_workflow(
                TurnWorkflow.run, turn.id, id=turn.workflow_id, task_queue=runtime.settings.temporal_queue,
            )
            assert (await asyncio.wait_for(handle.result(), 60))["status"] == "completed"
            history = await handle.fetch_history()
        monkeypatch.setattr(workflow, "patched", original_patched)
        replaying = True
        await Replayer(
            interceptors=[ActivityCapacity()], workflows=[TurnWorkflow],
            plugins=[PydanticAIPlugin()], data_converter=converter,
        ).replay_workflow(history)
    assert calls == [True] * (3 if failing else 1)
    async with runtime.database.sessions() as db:
        rows = list(await db.scalars(select(Effect).where(Effect.turn_id == turn.id)))
        budget = await db.get(ConnectorBudget, (turn.id, connection.id))
        assert (budget is None) == legacy_budget
        if failing:
            assert not rows and budget is not None
            assert SourceState.model_validate_json(runtime.security.unseal(budget.state)).failures == 3
            return
    assert len(rows) == 1 and rows[0].state == "confirmed"
    assert rows[0].reconciliation_required is (None if legacy else True)
    if not legacy:
        assert json.loads(runtime.security.unseal(rows[0].resolution))["connector_phase"] == "confirmed"

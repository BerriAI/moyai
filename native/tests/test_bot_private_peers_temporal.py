"""Real SDK and Temporal transitions/replay; controlled model is supplementary."""

import asyncio
import json

import pytest
from pydantic_ai.capabilities import LocalWorkspace
from pydantic_ai.durable_exec.temporal import PydanticAIPlugin
from pydantic_ai.messages import ModelResponse, RetryPromptPart, TextPart, ToolCallPart, ToolReturnPart
from pydantic_ai.models import Model
from pydantic_ai.models.function import DeltaToolCall, FunctionModel
from sqlalchemy import select
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Replayer
from test_bots import create

from moyai.agent import make_agent
from moyai.bot_execution_models import BotInputReceipt
from moyai.bot_peer_models import BotPeerGrant
from moyai.bot_private_peers import APPLIED, PENDING
from moyai.contracts import NewMessage
from moyai.models import Event, Turn
from moyai.storage import encrypted_converter
from moyai.worker import dispatch_once, make_worker
from moyai.worker_capacity import ActivityCapacity
from moyai.workflow import TurnWorkflow


@pytest.mark.parametrize("rejected_first", [False, True])
async def test_output_settlement_fresh_admission_and_both_histories_replay(runtime, actor, monkeypatch, rejected_first):
    source, target = [(await create(runtime, actor, name)).bot for name in ("source", "target")]
    corrected = []

    def respond(messages, info):
        tools = {tool.name for tool in info.function_tools}
        if "bot_peer_list" not in tools:
            assert "bot_peer_connect_private" in {tool.name for tool in info.output_tools}
            retried = any(isinstance(part, RetryPromptPart) for message in messages for part in message.parts)
            if retried:
                corrected.append(True)
            return ModelResponse(parts=[ToolCallPart(
                "bot_peer_connect_private", {"target_bot_id": source.id if rejected_first and not retried else target.id},
                tool_call_id="private-connect",
            )])
        if not any(isinstance(part, ToolReturnPart) and part.tool_name == "bot_peer_list"
                   for message in messages for part in message.parts):
            return ModelResponse(parts=[ToolCallPart("bot_peer_list", {}, tool_call_id="new-access")])
        return ModelResponse(parts=[TextPart("Continued with the new connection.")])

    async def stream(messages, info):
        for index, part in enumerate(respond(messages, info).parts):
            if isinstance(part, TextPart):
                yield part.content
            else:
                assert isinstance(part, ToolCallPart)
                yield {index: DeltaToolCall(name=part.tool_name, json_args=json.dumps(part.args), tool_call_id=part.tool_call_id)}

    models: dict[str, Model] = {"test": FunctionModel(respond, stream_function=stream)}
    runtime.models = models
    runtime.agent, runtime.durability = make_agent(
        runtime.settings, runtime.database, runtime.stores, runtime.objects, models=runtime.models,
        workspace=LocalWorkspace(runtime.settings.data_dir.parent / "computer"),
    )
    original = runtime.admission.prepare

    async def staged(*args, **kwargs):
        prepared = await original(*args, **kwargs)
        prepared.scope.bot_clarifications = prepared.scope.bot_coordinator_events = True
        return prepared

    # Exercise the staged contract without enabling it for production histories.
    monkeypatch.setattr(runtime.admission, "prepare", staged)
    turn = await runtime.database.bot_execution.submit(actor, source.id, NewMessage(
        prompt="Connect my private specialist and continue.", request_key="connect",
    ))
    assert (await runtime.database.claim_next()).id == turn.id
    converter = encrypted_converter(runtime.security, runtime.objects)
    async with await WorkflowEnvironment.start_local(plugins=[PydanticAIPlugin()], data_converter=converter) as environment:
        runtime.client = environment.client
        histories = []
        async with make_worker(runtime):
            first = await environment.client.start_workflow(
                TurnWorkflow.run, turn.id, id=turn.workflow_id, task_queue=runtime.settings.temporal_queue,
            )
            assert (await asyncio.wait_for(first.result(), 45))["status"] == "completed"
            assert bool(corrected) is rejected_first
            histories.append(await first.fetch_history())
            async with runtime.database.sessions() as db:
                assert not list(await db.scalars(select(BotPeerGrant)))
                assert await db.scalar(select(Event.id).where(Event.kind == PENDING)) is not None
            # The ordinary dispatcher owns admission and subsequent execution.
            await dispatch_once(runtime)
            async with runtime.database.sessions() as db:
                event = await db.scalar(select(Event).where(Event.kind == APPLIED))
                record = runtime.database.bot_peers.private._load(event)
                following = await db.get(Turn, record.result.turn_id)
                receipt = await db.scalar(select(BotInputReceipt).where(BotInputReceipt.turn_id == following.id))
                assert receipt.parent_turn_id == turn.id
                assert following.connector_budget_root == turn.id
            await dispatch_once(runtime)
            second = environment.client.get_workflow_handle(following.workflow_id)
            assert (await asyncio.wait_for(second.result(), 45))["status"] == "completed"
            histories.append(await second.fetch_history())
        for history in histories:
            await Replayer(
                workflows=[TurnWorkflow], plugins=[PydanticAIPlugin()], data_converter=converter,
                interceptors=[ActivityCapacity()],
            ).replay_workflow(history)

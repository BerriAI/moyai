"""Real SDK tools and Temporal replay; deterministic model is supplementary."""

import asyncio
import json

from pydantic import BaseModel
from pydantic_ai.capabilities import LocalWorkspace
from pydantic_ai.durable_exec.temporal import PydanticAIPlugin
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart
from pydantic_ai.models.function import DeltaToolCall, FunctionModel
from sqlalchemy import select
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Replayer
from test_bot_execution import share
from test_bot_peers import grant
from test_bots import person
from test_delegation_temporal import dispatching

from moyai.agent import make_agent
from moyai.bot_contracts import BotCreate
from moyai.bot_execution_models import BotInputReceipt
from moyai.contracts import NewMessage
from moyai.models import Turn
from moyai.storage import encrypted_converter
from moyai.worker import make_worker
from moyai.worker_capacity import ActivityCapacity
from moyai.workflow import TurnWorkflow


async def test_peer_wait_releases_worker_capacity_and_both_workflows_replay(runtime, actor):
    bots = runtime.database.bots
    source = (await bots.create(actor, BotCreate(
        name="Coordinator", request_key="source", instructions="COORDINATOR_ONLY",
    ))).bot
    target = (await bots.create(actor, BotCreate(
        name="Specialist", request_key="target", instructions="SPECIALIST_ONLY",
    ))).bot
    member = await person(runtime)
    await share(runtime, actor, source, member)
    await runtime.database.bot_peers.add(actor, source.id, grant(await bots.read(actor, source.id), target))

    def returned(messages, name):
        for message in reversed(messages):
            for part in message.parts:
                if isinstance(part, ToolReturnPart) and part.tool_name == name:
                    value = part.content
                    return value.model_dump() if isinstance(value, BaseModel) else json.loads(value) if isinstance(value, str) else value
        return None

    def respond(messages, info):
        if "SPECIALIST_ONLY" in str(messages):
            assert "bot_peer_send" not in {tool.name for tool in info.function_tools}
            return ModelResponse(parts=[TextPart("Verified release: cedar harbor.")])
        receipt = returned(messages, "bot_peer_send")
        if receipt is None:
            assert "bot_peer_send" in {tool.name for tool in info.function_tools}
            return ModelResponse(parts=[ToolCallPart("bot_peer_send", {
                "request": {"target_bot_id": target.id, "message": "Check the release."},
            }, tool_call_id="send-peer")])
        result = returned(messages, "bot_peer_wait")
        if result is None or result["status"] in {"queued", "running"}:
            return ModelResponse(parts=[ToolCallPart("bot_peer_wait", {
                "target_bot_id": target.id, "turn_id": receipt["turn_id"], "timeout_seconds": 30,
            }, tool_call_id="wait-peer")])
        assert result["status"] == "completed"
        assert result["output"] == "Verified release: cedar harbor."
        return ModelResponse(parts=[TextPart("The specialist verified cedar harbor.")])

    async def stream(messages, info):
        for index, part in enumerate(respond(messages, info).parts):
            if isinstance(part, TextPart):
                yield part.content
            else:
                yield {index: DeltaToolCall(
                    name=part.tool_name, json_args=json.dumps(part.args), tool_call_id=part.tool_call_id,
                )}

    runtime.models = {"test": FunctionModel(respond, stream_function=stream)}
    runtime.settings.temporal_worker_activities = 1
    runtime.agent, runtime.durability = make_agent(
        runtime.settings, runtime.database, runtime.stores, runtime.objects, models=runtime.models,
        workspace=LocalWorkspace(runtime.settings.data_dir.parent / "computer"),
    )
    turn = await runtime.database.bot_execution.submit(member, source.id, NewMessage(
        prompt="Ask the specialist to check this release.", request_key="peer-workflow",
    ))
    converter = encrypted_converter(runtime.security, runtime.objects)
    async with await WorkflowEnvironment.start_local(
        plugins=[PydanticAIPlugin()], data_converter=converter,
    ) as environment:
        runtime.client = environment.client
        async with make_worker(runtime), dispatching(runtime):
            handle = runtime.client.get_workflow_handle(turn.workflow_id)
            async with asyncio.timeout(60):
                while True:
                    async with runtime.database.sessions() as db:
                        saved = await db.get(Turn, turn.id)
                        if saved.status in {"completed", "failed", "stopped"}:
                            assert saved.status == "completed"
                            break
                    await asyncio.sleep(0.1)
            assert (await handle.result())["status"] == "completed"
            async with runtime.database.sessions() as db:
                receipt = await db.scalar(select(BotInputReceipt).where(BotInputReceipt.source == "peer"))
                peer_turn = await db.get(Turn, receipt.turn_id)
                assert peer_turn.actor_id == member.id and peer_turn.status == "completed"
                assert len(list(await db.scalars(select(BotInputReceipt).where(BotInputReceipt.source == "peer")))) == 1
            histories = [
                await handle.fetch_history(),
                await runtime.client.get_workflow_handle(peer_turn.workflow_id).fetch_history(),
            ]
        for history in histories:
            await Replayer(
                workflows=[TurnWorkflow], plugins=[PydanticAIPlugin()], data_converter=converter,
                interceptors=[ActivityCapacity()],
            ).replay_workflow(history)

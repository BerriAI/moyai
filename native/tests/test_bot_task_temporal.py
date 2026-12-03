"""SDK dispatch/update integration and real Temporal replay; model is a fixture."""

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
from test_bot_coordinator_temporal import completed
from test_bots import create
from test_delegation_temporal import dispatching

from moyai.agent import make_agent
from moyai.bot_task_contracts import BotTaskCreate
from moyai.contracts import NewMessage
from moyai.delegation_models import DelegatedSession
from moyai.models import Turn
from moyai.storage import encrypted_converter
from moyai.worker import make_worker
from moyai.worker_capacity import ActivityCapacity
from moyai.workflow import TurnWorkflow


async def test_task_dispatch_and_child_update_share_native_execution_and_replay(runtime, actor, monkeypatch):
    bot = (await create(runtime, actor)).bot
    task = await runtime.database.bot_tasks.mutate(actor, bot.id, "create", BotTaskCreate(
        title="Check release", request_key="task",
    ))
    updated, release = asyncio.Event(), asyncio.Event()
    mutate = runtime.database.bot_tasks.mutate

    async def held_update(*args, **kwargs):
        result = await mutate(*args, **kwargs)
        # Hold the child after its real ticket transaction commits. The parent
        # must finish independently even with only one tool-activity slot.
        updated.set()
        await release.wait()
        return result

    monkeypatch.setattr(runtime.database.bot_tasks, "mutate", held_update)

    def returned(messages, name):
        for message in reversed(messages):
            for part in message.parts:
                if isinstance(part, ToolReturnPart) and part.tool_name == name:
                    value = part.content
                    return value.model_dump() if isinstance(value, BaseModel) else json.loads(value) if isinstance(value, str) else value
        return None

    def respond(messages, info):
        names = {tool.name for tool in info.function_tools}
        if "bot_task_create" not in names:
            assert "bot_task_update" in names and "bot_task_dispatch" not in names
            if returned(messages, "bot_task_update") is None:
                return ModelResponse(parts=[ToolCallPart("bot_task_update", {
                    "task_id": task.id, "request": {
                        "version": 2, "request_key": "checked", "status": "in_review",
                        "description": "Fixture evidence needs human review.",
                    },
                }, tool_call_id="update-ticket")])
            return ModelResponse(parts=[TextPart("Review the ticket's evidence.")])
        dispatch = returned(messages, "bot_task_dispatch")
        if dispatch is None:
            return ModelResponse(parts=[ToolCallPart("bot_task_dispatch", {
                "assignment": {"task_id": task.id, "version": 1}, "instructions": "Check this bounded assignment.",
            }, tool_call_id="dispatch-ticket")])
        waited = returned(messages, "wait_agent")
        if waited is None:
            return ModelResponse(parts=[ToolCallPart("wait_agent", {
                "agent_ids": [dispatch["session_id"]], "timeout_seconds": 30,
            }, tool_call_id="wait-child")])
        assert waited == {
            "agents": [{"session_id": dispatch["session_id"], "status": "running"}],
            "updates_arrive_as_inputs": True,
        }
        return ModelResponse(parts=[TextPart("The assignment was accepted; the child is still working.")])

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
    turn = await runtime.database.bot_execution.submit(actor, bot.id, NewMessage(
        prompt="Dispatch the prepared ticket.", request_key="dispatch",
    ))
    converter = encrypted_converter(runtime.security, runtime.objects)
    async with await WorkflowEnvironment.start_local(
        plugins=[PydanticAIPlugin()], data_converter=converter,
    ) as environment:
        runtime.client = environment.client
        async with make_worker(runtime), dispatching(runtime):
            handle = runtime.client.get_workflow_handle(turn.workflow_id)
            try:
                assert (await completed(runtime, turn))["status"] == "completed"
                await asyncio.wait_for(updated.wait(), 30)
                result = await runtime.database.bot_tasks.read(actor, bot.id, task.id)
                assert result.version == 3 and result.status == "in_review"
                async with runtime.database.sessions() as db:
                    child = (await db.scalars(select(DelegatedSession))).one()
                    child_turn = await db.get(Turn, child.initial_turn_id)
                    assert child_turn.status == "running" and result.session_id == child.session_id
            finally:
                release.set()
            # Coordinator completion and ticket status do not settle the child.
            # Wait for its own saved outcome and closed workflow before replay.
            assert (await completed(runtime, child_turn))["status"] == "completed"
            async with runtime.database.sessions() as db:
                child_turn = await db.get(Turn, child.initial_turn_id)
                assert child_turn.status == "completed" and result.session_id == child.session_id
                histories = [
                    await handle.fetch_history(),
                    await runtime.client.get_workflow_handle(child_turn.workflow_id).fetch_history(),
                ]
        for history in histories:
            await Replayer(
                workflows=[TurnWorkflow], plugins=[PydanticAIPlugin()], data_converter=converter,
                interceptors=[ActivityCapacity()],
            ).replay_workflow(history)

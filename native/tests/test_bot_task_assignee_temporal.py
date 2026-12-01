"""Real SDK/Temporal execution and replay; fixture models are supplementary."""

import asyncio
import json

import pytest
from pydantic import BaseModel
from pydantic_ai.capabilities import LocalWorkspace
from pydantic_ai.durable_exec.temporal import PydanticAIPlugin
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart
from sqlalchemy import func, select
from temporalio import workflow
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Replayer
from test_bots import create
from test_bundled_skills_startup import scripted_model
from test_delegation_temporal import dispatching

from moyai.agent import make_agent
from moyai.bot_task_models import BotTaskChange
from moyai.bot_task_tools import ASSIGNEE_VERSION
from moyai.contracts import NewMessage
from moyai.storage import encrypted_converter
from moyai.worker import make_worker
from moyai.worker_capacity import ActivityCapacity
from moyai.workflow import TurnWorkflow


@pytest.mark.parametrize("legacy", [False, True])
async def test_assignee_tools_and_old_schema_execute_and_replay_without_duplicate_writes(runtime, actor, monkeypatch, legacy):
    bot = (await create(runtime, actor)).bot
    calls = []

    def returned(messages, name):
        for message in reversed(messages):
            for part in message.parts:
                if isinstance(part, ToolReturnPart) and part.tool_name == name:
                    value = part.content
                    return value.model_dump() if isinstance(value, BaseModel) else json.loads(value) if isinstance(value, str) else value
        return None

    def respond(messages, info):
        definitions = {tool.name: tool for tool in info.function_tools}
        for name in ("bot_task_create", "bot_task_update", "bot_task_list"):
            schema = json.dumps(definitions[name].parameters_json_schema)
            assert ('"assignee"' in schema if name != "bot_task_list" else '"assigned_to"' in schema) is not legacy
            assert ("BotTaskAssigneeInput" in schema) is (not legacy and name != "bot_task_list")
        calls.append("model")
        task = returned(messages, "bot_task_create")
        if task is None:
            body = {"title": "Responsibility", "request_key": "create"}
            if not legacy:
                body["assignee"] = {"user_id": actor.id}
            return ModelResponse(parts=[ToolCallPart("bot_task_create", {"request": body}, tool_call_id="create")])
        listed = returned(messages, "bot_task_list")
        if listed is None:
            return ModelResponse(parts=[ToolCallPart(
                "bot_task_list", {} if legacy else {"assigned_to": "me"}, tool_call_id="list",
            )])
        assert listed["items"][0]["id"] == task["id"]
        if not legacy:
            assert listed["items"][0]["assignee"]["user_id"] == actor.id
        if returned(messages, "bot_task_update") is None:
            body = {"version": task["version"], "request_key": "edit", "description": "Reviewed."}
            return ModelResponse(parts=[ToolCallPart("bot_task_update", {
                "task_id": task["id"], "request": body,
            }, tool_call_id="update")])
        updated = returned(messages, "bot_task_update")
        if not legacy and updated["version"] == 2:
            assert updated["assignee"]["user_id"] == actor.id
            return ModelResponse(parts=[ToolCallPart("bot_task_update", {
                "task_id": task["id"],
                "request": {"version": updated["version"], "request_key": "clear", "assignee": None},
            }, tool_call_id="clear")])
        assert returned(messages, "bot_task_update")["assignee"] is None
        return ModelResponse(parts=[TextPart("Responsibility updated; no work dispatched.")])

    runtime.models = {"test": scripted_model(respond)}
    runtime.agent, runtime.durability = make_agent(
        runtime.settings, runtime.database, runtime.stores, runtime.objects, models=runtime.models,
        workspace=LocalWorkspace(runtime.settings.data_dir.parent / "computer"),
    )
    turn = await runtime.database.bot_execution.submit(actor, bot.id, NewMessage(
        prompt="Track responsibility.", request_key="turn",
    ))
    converter = encrypted_converter(runtime.security, runtime.objects)
    original = workflow.patched
    async with await WorkflowEnvironment.start_local(
        plugins=[PydanticAIPlugin()], data_converter=converter,
    ) as environment:
        runtime.client = environment.client
        with monkeypatch.context() as previous:
            if legacy:
                previous.setattr(workflow, "patched", lambda identity: (
                    False if identity == ASSIGNEE_VERSION else original(identity)
                ))
            async with make_worker(runtime), dispatching(runtime):
                handle = runtime.client.get_workflow_handle(turn.workflow_id)
                # Dispatch starts the workflow asynchronously; wait for its recorded start.
                async with asyncio.timeout(45):
                    while not calls:
                        await asyncio.sleep(0.05)
                    assert (await handle.result())["status"] == "completed"
                history = await handle.fetch_history()
        before = len(calls)
        await Replayer(
            workflows=[TurnWorkflow], plugins=[PydanticAIPlugin()], data_converter=converter,
            interceptors=[ActivityCapacity()],
        ).replay_workflow(history)
        assert len(calls) == before
    async with runtime.database.sessions() as db:
        assert await db.scalar(select(func.count()).select_from(BotTaskChange)) == (2 if legacy else 3)

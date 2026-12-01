"""SDK/Temporal integration with a deterministic model; live model proof is separate."""

import asyncio
import json

from pydantic_ai.capabilities import LocalWorkspace
from pydantic_ai.durable_exec.temporal import PydanticAIPlugin
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart
from pydantic_ai.models.function import DeltaToolCall, FunctionModel
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Replayer
from test_bot_execution import share
from test_bots import create, person

from moyai.agent import make_agent
from moyai.contracts import NewMessage
from moyai.storage import encrypted_converter
from moyai.worker import dispatch_once, make_worker
from moyai.worker_capacity import ActivityCapacity
from moyai.workflow import TurnWorkflow


async def test_bot_configuration_and_memory_survive_sender_change_and_workflow_replay(runtime, actor):
    def respond(messages, info):
        content = str(messages)
        assert "Ask before publishing." in content
        if "FOLLOW_UP" in content:
            assert "The release mascot is a silver otter." in content
            return ModelResponse(parts=[TextPart("The bot remembered its release mascot.")])
        assert "bot_memory_write" in {tool.name for tool in info.function_tools}
        assert "write_memory" not in {tool.name for tool in info.function_tools}
        if not any(isinstance(part, ToolReturnPart) and part.tool_name == "bot_memory_write"
                   for message in messages for part in message.parts):
            return ModelResponse(parts=[ToolCallPart(
                "bot_memory_write", {
                    "path": "MEMORY.md", "content": "The release mascot is a silver otter.", "expected_version": None,
                }, tool_call_id="remember",
            )])
        return ModelResponse(parts=[TextPart("The bot saved its note.")])

    async def stream(messages, info):
        for index, part in enumerate(respond(messages, info).parts):
            if isinstance(part, TextPart):
                yield part.content
            else:
                yield {index: DeltaToolCall(
                    name=part.tool_name, json_args=json.dumps(part.args), tool_call_id=part.tool_call_id,
                )}

    runtime.models = {"test": FunctionModel(respond, stream_function=stream)}
    runtime.agent, runtime.durability = make_agent(
        runtime.settings, runtime.database, runtime.stores, runtime.objects, models=runtime.models,
        workspace=LocalWorkspace(runtime.settings.data_dir.parent / "computer"),
    )
    bot = (await create(runtime, actor)).bot
    member = await person(runtime)
    await share(runtime, actor, bot, member)
    converter = encrypted_converter(runtime.security, runtime.objects)
    histories = []
    async with await WorkflowEnvironment.start_local(
        plugins=[PydanticAIPlugin()], data_converter=converter,
    ) as environment:
        runtime.client = environment.client
        for sender, prompt in ((actor, "Remember our release mascot."), (member, "FOLLOW_UP: Recall our mascot.")):
            turn = await runtime.database.bot_execution.submit(
                sender, bot.id, NewMessage(prompt=prompt, request_key=sender.id),
            )
            async with make_worker(runtime):
                assert await dispatch_once(runtime) >= 1
                handle = environment.client.get_workflow_handle(turn.workflow_id)
                result = await asyncio.wait_for(handle.result(), 60)
                assert result["status"] == "completed", result
                histories.append(await handle.fetch_history())
        for history in histories:
            await Replayer(
                workflows=[TurnWorkflow], plugins=[PydanticAIPlugin()], data_converter=converter,
                interceptors=[ActivityCapacity()],
            ).replay_workflow(history)

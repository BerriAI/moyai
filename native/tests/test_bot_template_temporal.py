"""The ordinary native worker drafts a template and replays its SDK workflow."""

import asyncio
import json

from pydantic_ai.capabilities import LocalWorkspace
from pydantic_ai.durable_exec.temporal import PydanticAIPlugin
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart
from pydantic_ai.models.function import DeltaToolCall, FunctionModel
from sqlalchemy import select
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Replayer
from test_bot_templates import CONTENT
from test_bots import create

from moyai.agent import make_agent
from moyai.bot_template_contracts import BotTemplateStart
from moyai.bot_template_models import BotTemplate
from moyai.models import Turn
from moyai.storage import encrypted_converter
from moyai.worker import dispatch_once, make_worker
from moyai.worker_capacity import ActivityCapacity
from moyai.workflow import TurnWorkflow


async def test_native_template_draft_uses_only_save_tool_and_replays(runtime, actor):
    def respond(messages, info):
        assert "Ask before publishing." in str(messages)
        assert [tool.name for tool in info.function_tools] == ["bot_template_draft"]
        if any(isinstance(part, ToolReturnPart) and part.tool_name == "bot_template_draft"
               for message in messages for part in message.parts):
            return ModelResponse(parts=[TextPart("Your private template draft is ready for review.")])
        return ModelResponse(parts=[ToolCallPart("bot_template_draft", {"content": CONTENT.model_dump()}, "template")])

    async def stream(messages, info):
        for index, part in enumerate(respond(messages, info).parts):
            if isinstance(part, TextPart):
                yield part.content
            else:
                yield {index: DeltaToolCall(name=part.tool_name, json_args=json.dumps(part.args), tool_call_id=part.tool_call_id)}

    runtime.models = {"test": FunctionModel(respond, stream_function=stream)}
    runtime.agent, runtime.durability = make_agent(
        runtime.settings, runtime.database, runtime.stores, runtime.objects, models=runtime.models,
        workspace=LocalWorkspace(runtime.settings.data_dir.parent / "computer"),
    )
    bot = (await create(runtime, actor)).bot
    converter = encrypted_converter(runtime.security, runtime.objects)
    async with await WorkflowEnvironment.start_local(plugins=[PydanticAIPlugin()], data_converter=converter) as environment:
        runtime.client = environment.client
        template = await runtime.database.bot_templates.start(actor, bot.id, BotTemplateStart(revision=1, request_key="draft"))
        async with runtime.database.sessions() as db:
            turn = await db.scalar(select(Turn).join(BotTemplate, BotTemplate.turn_id == Turn.id).where(BotTemplate.id == template.id))
            workflow_id = turn.workflow_id
        async with make_worker(runtime):
            assert await dispatch_once(runtime) >= 1
            handle = environment.client.get_workflow_handle(workflow_id)
            result = await asyncio.wait_for(handle.result(), 60)
            assert result["status"] == "completed", result
            history = await handle.fetch_history()
        draft = await runtime.database.bot_templates.read(actor, template.id)
        assert draft.content == CONTENT and draft.visibility == "private" and draft.revision == 2
        await Replayer(workflows=[TurnWorkflow], plugins=[PydanticAIPlugin()], data_converter=converter,
                       interceptors=[ActivityCapacity()]).replay_workflow(history)
        assert (await runtime.database.bot_templates.read(actor, template.id)).revision == 2

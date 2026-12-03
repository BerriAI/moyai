"""New tool calls through SDK/Temporal; deterministic model is supplementary."""

import asyncio
import json

import pytest
from pydantic_ai.capabilities import LocalWorkspace
from pydantic_ai.durable_exec.temporal import PydanticAIPlugin
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart
from pydantic_ai.models import Model
from pydantic_ai.models.function import DeltaToolCall, FunctionModel
from sqlalchemy import select, update
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Replayer
from test_bot_slack_installations import installed, slack_sdk

from moyai.agent import make_agent
from moyai.bot_slack_contracts import BotSlackChannelSelection
from moyai.bot_slack_runtime import BotSlackRuntime
from moyai.contracts import NewMessage
from moyai.models import Delivery, User
from moyai.storage import encrypted_converter
from moyai.worker import dispatch_once, make_worker
from moyai.worker_capacity import ActivityCapacity
from moyai.workflow import TurnWorkflow

__all__ = ["slack_sdk"]


@pytest.mark.parametrize("recipient", ["me", "CPUBLIC1"])
@pytest.mark.parametrize("placement", [False, True])
async def test_bot_message_tool_uses_durable_outbox_and_replays_without_resending(
    runtime, actor, slack_sdk, recipient, placement, monkeypatch,
):
    def respond(messages, info):
        results = {
            part.tool_name: part.content for message in messages for part in message.parts
            if isinstance(part, ToolReturnPart)
        }
        if "bot_slack_lookup" not in results:
            return ModelResponse(parts=[ToolCallPart("bot_slack_lookup", {"recipient": recipient}, tool_call_id="lookup")])
        if "bot_slack_send" not in results:
            return ModelResponse(parts=[ToolCallPart(
                "bot_slack_send", {"message": {"recipient": recipient, "text": "Isolated Temporal notification."}},
                tool_call_id="send",
            )])
        assert "queued" in str(results["bot_slack_send"])
        return ModelResponse(parts=[TextPart("The requested message is queued, not yet confirmed sent.")])

    async def stream(messages, info):
        for index, part in enumerate(respond(messages, info).parts):
            if isinstance(part, TextPart):
                yield part.content
            else:
                assert isinstance(part, ToolCallPart)
                yield {index: DeltaToolCall(
                    name=part.tool_name, json_args=json.dumps(part.args), tool_call_id=part.tool_call_id,
                )}

    models: dict[str, Model] = {"test": FunctionModel(respond, stream_function=stream)}
    runtime.models = models
    runtime.agent, runtime.durability = make_agent(
        runtime.settings, runtime.database, runtime.stores, runtime.objects, models=models,
        workspace=LocalWorkspace(runtime.settings.data_dir.parent / "computer"),
    )
    original_prepare = runtime.admission.prepare

    async def prepared(turn_id):
        value = await original_prepare(turn_id)
        value.scope.bot_clarifications = placement
        return value

    monkeypatch.setattr(runtime.admission, "prepare", prepared)
    bot = await installed(runtime, actor)
    runtime.settings.slack_team_id = "TLOCAL01"
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(User).where(User.id == actor.id).values(slack_user_id="UOWNER01"))
    if recipient == "CPUBLIC1":
        await runtime.database.bot_slack.select_channels(actor, bot.bot_id, BotSlackChannelSelection(
            revision=bot.revision, channel_ids=[recipient], acknowledge_channel_readers=True,
        ))
    turn = await runtime.database.bot_execution.submit(
        actor, bot.bot_id, NewMessage(prompt="DM me the isolated notification.", request_key="notification"),
    )
    converter = encrypted_converter(runtime.security, runtime.objects)
    async with await WorkflowEnvironment.start_local(
        plugins=[PydanticAIPlugin()], data_converter=converter,
    ) as environment:
        runtime.client = environment.client
        async with make_worker(runtime):
            assert await dispatch_once(runtime) >= 1
            handle = environment.client.get_workflow_handle(turn.workflow_id)
            result = await asyncio.wait_for(handle.result(), 60)
            assert result["status"] == "completed", result
            history = await handle.fetch_history()
        assert slack_sdk.messages == []
        await BotSlackRuntime(runtime).outputs()
        assert len(slack_sdk.messages) == 1
        await Replayer(
            workflows=[TurnWorkflow], plugins=[PydanticAIPlugin()], data_converter=converter,
            interceptors=[ActivityCapacity()],
        ).replay_workflow(history)
        await BotSlackRuntime(runtime).outputs()
        assert len(slack_sdk.messages) == 1
        async with runtime.database.sessions() as db:
            rows = list(await db.scalars(select(Delivery)))
        assert len(rows) == 1 and rows[0].status == "sent"
        if recipient == "CPUBLIC1":
            assert json.loads(rows[0].destination)["destination_acceptance"]["policy"] == "shared-context-v1"

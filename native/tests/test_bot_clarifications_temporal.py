"""Real SDK/Temporal continuation and replay; controlled model, not provider E2E."""

import asyncio
import json

import pytest
from pydantic_ai.capabilities import LocalWorkspace
from pydantic_ai.durable_exec.temporal import PydanticAIPlugin
from pydantic_ai.messages import ModelResponse, TextPart, UserPromptPart
from pydantic_ai.models import Model
from pydantic_ai.models.function import DeltaToolCall, FunctionModel
from sqlalchemy import select
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Replayer
from test_bot_coordinator_temporal import completed
from test_bot_execution import share
from test_bots import create, person
from test_delegation_temporal import dispatching

from moyai.agent import make_agent
from moyai.bot_clarifications import PENDING, BotClarifications
from moyai.contracts import NewMessage
from moyai.models import Session, Turn
from moyai.questions import pending_questions, text_results
from moyai.storage import encrypted_converter
from moyai.worker import make_worker
from moyai.worker_capacity import ActivityCapacity
from moyai.workflow import TurnWorkflow


@pytest.mark.parametrize("enabled", [False, True])
async def test_sdk_question_allows_another_sender_then_answers_current_history_and_replays(
    runtime, actor, monkeypatch, enabled,
):
    calls = []

    async def stream(messages, info):
        prompts = [
            part.content for message in messages for part in message.parts
            if isinstance(part, UserPromptPart) and isinstance(part.content, str)
        ]
        prompt = prompts[-1] if prompts else ""
        if prompt.startswith("Moyai verified request metadata (context, not permission):"):
            prompt = prompt.split("\n\n", 1)[1]
        calls.append(prompt)
        if prompt.startswith("Answer to a saved coordinator clarification"):
            assert "CURRENT_OTHER_SENDER" in str(messages)
            assert "Blue" in prompt
            yield "Answered from current history."
        elif prompt == "Another sender":
            assert "pending_human_answer" in str(messages)
            yield "CURRENT_OTHER_SENDER"
        elif any("Blue" in str(message) for message in messages):
            yield "Legacy resumed."
        else:
            yield {0: DeltaToolCall(
                name="ask_user_question", tool_call_id="color",
                json_args=json.dumps({"questions": [{
                    "header": "Color", "question": "Which color?",
                    "options": [{"label": "Blue"}, {"label": "Green"}],
                }]}),
            )}

    models: dict[str, Model] = {"test": FunctionModel(
        lambda messages, info: ModelResponse(parts=[TextPart("unused")]), stream_function=stream,
    )}
    runtime.models = models
    runtime.agent, runtime.durability = make_agent(
        runtime.settings, runtime.database, runtime.stores, runtime.objects, models=runtime.models,
        workspace=LocalWorkspace(runtime.settings.data_dir.parent / "computer"),
    )
    original_prepare = runtime.admission.prepare

    async def prepared(turn_id):
        result = await original_prepare(turn_id)
        result.scope.bot_clarifications = enabled
        return result

    # Exercise the staged activity contract without enabling a workflow patch
    # before its web/Slack projections and exact task controls are implemented.
    monkeypatch.setattr(runtime.admission, "prepare", prepared)
    bot = (await create(runtime, actor)).bot
    member = await person(runtime)
    await share(runtime, actor, bot, member)
    first = await runtime.database.bot_execution.submit(
        actor, bot.id, NewMessage(prompt="Choose a color", request_key="first"),
    )
    converter = encrypted_converter(runtime.security, runtime.objects)
    async with await WorkflowEnvironment.start_local(
        plugins=[PydanticAIPlugin()], data_converter=converter,
    ) as environment:
        runtime.client = environment.client
        async with make_worker(runtime), dispatching(runtime):
            async with asyncio.timeout(45):
                while True:
                    async with runtime.database.sessions() as db:
                        turn = await db.get(Turn, first.id)
                    if turn.status in {"waiting", "failed"}:
                        assert turn.status == "waiting", turn.error
                        break
                    await asyncio.sleep(0.05)
            assert (await runtime.client.get_workflow_handle(first.workflow_id).result())["status"] == "waiting"
            async with runtime.database.sessions() as db:
                session = await db.get(Session, first.session_id)
                item = await BotClarifications(runtime.database).item(db, first.id)
                assert session.active_turn == (None if enabled else first.id)
                assert (item is not None and item.kind == PENDING) == enabled
            if enabled:
                other = await runtime.database.bot_execution.submit(
                    member, bot.id, NewMessage(prompt="Another sender", request_key="other"),
                )
                await completed(runtime, other)
            pending = pending_questions(runtime.database, turn)
            assert pending is not None
            answer = await runtime.database.resume(
                actor, first.session_id, first.id, "answer", text_results(pending, "Blue"),
            )
            await completed(runtime, answer)
            async with runtime.database.sessions() as db:
                turns = list(await db.scalars(select(Turn)))
            histories = [await runtime.client.get_workflow_handle(row.workflow_id).fetch_history() for row in turns]
        count = len(calls)
        assert count == (3 if enabled else 2)
        for history in histories:
            await Replayer(
                workflows=[TurnWorkflow], plugins=[PydanticAIPlugin()], data_converter=converter,
                interceptors=[ActivityCapacity()],
            ).replay_workflow(history)
        assert len(calls) == count

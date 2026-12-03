"""Real SDK/Temporal admission and replay with controlled model/tool responses."""

import asyncio
import json

import pytest
from pydantic_ai import RunContext
from pydantic_ai.capabilities import LocalWorkspace, Toolset
from pydantic_ai.durable_exec.temporal import PydanticAIPlugin
from pydantic_ai.exceptions import ApprovalRequired
from pydantic_ai.messages import ModelResponse, TextPart, ToolReturnPart, UserPromptPart
from pydantic_ai.models import Model
from pydantic_ai.models.function import DeltaToolCall, FunctionModel
from pydantic_ai.toolsets import FunctionToolset
from sqlalchemy import select
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Replayer
from test_bot_coordinator_temporal import completed
from test_bot_execution import share
from test_bots import create, person
from test_delegation_temporal import dispatching

from moyai.agent import make_agent
from moyai.bot_clarifications import PENDING, BotClarifications
from moyai.contracts import NewMessage, RunScope
from moyai.models import Session, Turn
from moyai.questions import pending_questions, text_results
from moyai.storage import encrypted_converter
from moyai.worker import make_worker
from moyai.worker_capacity import ActivityCapacity
from moyai.workflow import TurnWorkflow


@pytest.mark.parametrize("stage", ["validator", "dispatch"])
async def test_mixed_approval_and_question_only_persists_question_then_replays(runtime, actor, monkeypatch, stage):
    attempts, prompts_seen = [], []
    tools: FunctionToolset[RunScope] = FunctionToolset(id="placement_actions")

    async def validate(ctx: RunContext[RunScope]) -> None:
        if stage == "validator":
            raise ApprovalRequired

    @tools.tool(args_validator=validate)
    async def perform_action(ctx: RunContext[RunScope]) -> str:
        attempts.append("requested_approval")
        raise ApprovalRequired

    async def stream(messages, info):
        prompts = [
            part.content for message in messages for part in message.parts
            if isinstance(part, UserPromptPart) and isinstance(part.content, str)
        ]
        prompt = prompts[-1] if prompts else ""
        if prompt.startswith("Moyai verified request metadata (context, not permission):"):
            prompt = prompt.split("\n\n", 1)[1]
        prompts_seen.append(prompt)
        if prompt.startswith("Answer to a saved coordinator clarification"):
            assert "CURRENT_OTHER_SENDER" in str(messages) and "Blue" in prompt
            assert any(
                isinstance(part, ToolReturnPart) and part.tool_name == "perform_action" and part.outcome == "denied"
                for message in messages for part in message.parts
            )
            yield "Answered from current history; no external action was approved."
        elif prompt == "Another sender":
            yield "CURRENT_OTHER_SENDER"
        else:
            yield {
                0: DeltaToolCall(name="perform_action", json_args="{}", tool_call_id="external"),
                1: DeltaToolCall(name="ask_user_question", tool_call_id="color", json_args=json.dumps({
                    "questions": [{
                        "header": "Color", "question": "Which color?",
                        "options": [{"label": "Blue"}, {"label": "Green"}],
                    }],
                })),
            }

    models: dict[str, Model] = {"test": FunctionModel(
        lambda messages, info: ModelResponse(parts=[TextPart("unused")]), stream_function=stream,
    )}
    runtime.models = models
    runtime.agent, runtime.durability = make_agent(
        runtime.settings, runtime.database, runtime.stores, runtime.objects, models=models,
        workspace=LocalWorkspace(runtime.settings.data_dir.parent / "computer"),
        product_capabilities=[Toolset(tools, id="placement_actions")],
    )
    original_prepare = runtime.admission.prepare

    async def prepared(turn_id):
        value = await original_prepare(turn_id)
        value.scope.bot_clarifications = True
        return value

    monkeypatch.setattr(runtime.admission, "prepare", prepared)
    bot = (await create(runtime, actor)).bot
    member = await person(runtime)
    await share(runtime, actor, bot, member)
    first = await runtime.database.bot_execution.submit(
        actor, bot.id, NewMessage(prompt="Clarify and act.", request_key="first"),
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
                assert (await db.get(Session, first.session_id)).active_turn is None
                decision = await BotClarifications(runtime.database).item(db, first.id)
                assert decision is not None and decision.kind == PENDING
            pending = pending_questions(runtime.database, turn)
            assert pending is not None and pending.approvals == []
            assert [call.tool_call_id for call in pending.calls] == ["color"]
            other = await runtime.database.bot_execution.submit(
                member, bot.id, NewMessage(prompt="Another sender", request_key="other"),
            )
            await completed(runtime, other)
            answer = await runtime.database.resume(
                actor, first.session_id, first.id, "answer", text_results(pending, "Blue"),
            )
            await completed(runtime, answer)
            async with runtime.database.sessions() as db:
                turns = list(await db.scalars(select(Turn)))
            histories = [await runtime.client.get_workflow_handle(row.workflow_id).fetch_history() for row in turns]
        assert attempts == (["requested_approval"] if stage == "dispatch" else [])
        assert len(prompts_seen) == 3
        for history in histories:
            await Replayer(
                workflows=[TurnWorkflow], plugins=[PydanticAIPlugin()], data_converter=converter,
                interceptors=[ActivityCapacity()],
            ).replay_workflow(history)
        assert len(prompts_seen) == 3
        assert attempts == (["requested_approval"] if stage == "dispatch" else [])

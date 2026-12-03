"""Real SDK/Temporal continuation and replay; controlled model, not provider E2E."""

import asyncio
import json

import pytest
from pydantic import TypeAdapter
from pydantic_ai.capabilities import LocalWorkspace
from pydantic_ai.durable_exec.temporal import PydanticAIPlugin
from pydantic_ai.messages import ModelResponse, TextPart, UserPromptPart
from pydantic_ai.models import Model
from pydantic_ai.models.function import DeltaToolCall, FunctionModel
from sqlalchemy import delete, select
from temporalio import workflow
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Replayer
from test_bot_coordinator_temporal import completed
from test_bot_execution import share
from test_bots import create, person
from test_delegation_temporal import dispatching
from test_temporal_capacity import routed_marker

from moyai.agent import make_agent
from moyai.bot_clarifications import PENDING, BotClarifications
from moyai.bot_models import BotSharedCoordinator
from moyai.contracts import NewMessage, NewSession, PreparedTurn
from moyai.models import Session, Turn
from moyai.questions import pending_questions, text_results
from moyai.storage import encrypted_converter
from moyai.worker import make_worker
from moyai.worker_capacity import ActivityCapacity
from moyai.workflow import BOT_CLARIFICATIONS_VERSION, TurnWorkflow


async def waiting(runtime, turn):
    async with asyncio.timeout(45):
        while True:
            async with runtime.database.sessions() as db:
                saved = await db.get(Turn, turn.id)
            if saved.status in {"waiting", "failed", "stopped", "completed"}:
                assert saved.status == "waiting", saved.error
                break
            await asyncio.sleep(0.05)
    assert (await asyncio.wait_for(
        runtime.client.get_workflow_handle(turn.workflow_id).result(), 30,
    ))["status"] == "waiting"
    return saved


@pytest.mark.parametrize("context", ["legacy", "shared", "audience", "ordinary"])
async def test_sdk_question_allows_another_sender_then_answers_current_history_and_replays(
    runtime, actor, monkeypatch, context,
):
    enabled = context == "shared"
    calls = []
    other_entered, other_release = asyncio.Event(), asyncio.Event()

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
            other_entered.set()
            await other_release.wait()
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
    original_patched = workflow.patched
    if context == "legacy":
        # Record a genuinely marker-absent old execution, then upgrade before
        # answering it. Preparation and all SDK activities are production code.
        monkeypatch.setattr(workflow, "patched", lambda key: (
            False if key == BOT_CLARIFICATIONS_VERSION else original_patched(key)
        ))
    if context == "ordinary":
        session = await runtime.database.create_session(actor, NewSession(visibility="private"))
        first = await runtime.admission.submit(
            actor, session.id, NewMessage(prompt="Choose a color", request_key="first"),
        )
    else:
        bot = (await create(runtime, actor)).bot
        if context == "audience":
            async with runtime.database.sessions.begin() as db:
                await db.execute(delete(BotSharedCoordinator).where(BotSharedCoordinator.bot_id == bot.id))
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
            turn = await waiting(runtime, first)
            first_history = await runtime.client.get_workflow_handle(first.workflow_id).fetch_history()
            assert routed_marker(first_history, BOT_CLARIFICATIONS_VERSION) is (context != "legacy")
            monkeypatch.setattr(workflow, "patched", original_patched)
            assert TypeAdapter(PreparedTurn).validate_json(
                runtime.security.unseal(turn.preparation),
            ).scope.bot_clarifications is enabled
            async with runtime.database.sessions() as db:
                session = await db.get(Session, first.session_id)
                item = await BotClarifications(runtime.database).item(db, first.id)
                assert session.active_turn == (None if enabled else first.id)
                assert (item is not None and item.kind == PENDING) == enabled
        # No process-local question/dispatcher state survives this replacement.
        async with make_worker(runtime), dispatching(runtime):
            if enabled:
                other = await runtime.database.bot_execution.submit(
                    member, bot.id, NewMessage(prompt="Another sender", request_key="other"),
                )
                await asyncio.wait_for(other_entered.wait(), 30)
            pending = pending_questions(runtime.database, turn)
            assert pending is not None
            try:
                answer = await runtime.database.resume(
                    actor, first.session_id, first.id, "answer", text_results(pending, "Blue"),
                )
                if enabled:
                    async with runtime.database.sessions() as db:
                        assert (await db.get(Session, first.session_id)).active_turn == other.id
                        assert (await db.get(Turn, other.id)).status == "running"
                        assert (await db.get(Turn, answer.id)).status == "queued"
            finally:
                other_release.set()
            if enabled:
                await completed(runtime, other)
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

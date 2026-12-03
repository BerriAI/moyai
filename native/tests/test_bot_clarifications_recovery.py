"""Activated decision recovery; local provider/model fixtures are supplementary."""

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
import pytest_asyncio
from fastapi import HTTPException
from pydantic import TypeAdapter
from pydantic_ai import RunContext
from pydantic_ai.capabilities import LocalWorkspace
from pydantic_ai.durable_exec.temporal import PydanticAIPlugin
from pydantic_ai.messages import ModelResponse, ToolCallPart
from pydantic_ai.workspaces import LocalWorkspaceBackend, WorkspaceRef
from sqlalchemy import select
from temporalio import activity
from temporalio.exceptions import ApplicationError
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Replayer
from test_bot_clarifications_temporal import waiting
from test_bots import create
from test_bundled_skills_startup import scripted_model
from test_delegation_temporal import dispatching
from test_maintenance_workspace import load, save, unpause
from test_maintenance_workspace import maintenance as maintenance_fixture

from moyai.active_workspace import active_workspace_boundary
from moyai.agent import make_agent
from moyai.bot_clarifications import CANCELLED, HELD, PENDING, BotClarifications, Clarification
from moyai.bot_contracts import BotControl
from moyai.bot_execution_models import BotInputReceipt
from moyai.computer_keepalive import Keepalive, keep_computer_alive
from moyai.contracts import CompletedTurn, NewMessage, PreparedTurn, RunScope
from moyai.history_handoff import AgentCheckpoint, CheckpointSave
from moyai.models import Event, Session, Turn
from moyai.questions import pending_questions, text_results
from moyai.storage import encrypted_converter
from moyai.worker import make_worker
from moyai.worker_capacity import ActivityCapacity
from moyai.workflow import TurnWorkflow

maintenance = maintenance_fixture


@pytest_asyncio.fixture
async def active(runtime, actor):
    bot = (await create(runtime, actor)).bot
    turn = await runtime.database.bot_execution.submit(
        actor, bot.id, NewMessage(prompt="Clarify the task.", request_key="root"),
    )
    assert (await runtime.database.claim_next()).id == turn.id
    return await runtime.database.session(actor, turn.session_id), turn, await runtime.admission.prepare(turn.id)


def question_model(calls):
    def respond(_messages, _info):
        calls.append("question")
        return ModelResponse(parts=[ToolCallPart("ask_user_question", {"questions": [{
            "header": "Color", "question": "Which color?", "options": [{"label": "Blue"}, {"label": "Green"}],
        }]}, tool_call_id="color")])
    return scripted_model(respond)


@pytest.mark.parametrize("clarifications", [False, True])
async def test_maintenance_restores_saved_shared_bot_decision_mode(maintenance, clarifications):
    case = maintenance
    assert case.graph.prepared.scope.bot.conversation_scope == "bot"
    case.graph.prepared.scope.bot_clarifications = clarifications
    original = TypeAdapter(AgentCheckpoint).dump_json(case.graph)
    reference = await save(case)
    assert (await load(case, reference)).paused
    await unpause(case)
    result = await load(case, reference)
    assert result.checkpoint.prepared.scope.bot_clarifications is clarifications
    assert result.checkpoint.prepared.scope.history_segment == 1
    assert result.checkpoint.conversation == case.graph.conversation
    assert await load(case, reference) == result
    assert TypeAdapter(AgentCheckpoint).dump_json(case.graph) == original
    case.capture.assert_awaited_once()
    case.restore.assert_awaited_once()


async def test_lost_save_acknowledgment_keeps_question_held_until_checkpoint_settles(
    runtime, actor, active, monkeypatch,
):
    from moyai import activities, worker

    session, first, _ = active
    calls, saves = [], []
    committed, release = asyncio.Event(), asyncio.Event()
    capture = AsyncMock(return_value="im-question-files")

    class Backend(LocalWorkspaceBackend):
        @property
        def ref(self):
            return WorkspaceRef(provider="modal", id="question-files")

    class Computer(LocalWorkspace[RunScope]):
        def get_workspace(self, ctx: RunContext[RunScope], *, ref: WorkspaceRef | None):
            return Backend(runtime.settings.data_dir.parent / "computer")

    @activity.defn(name="moyai_save_answer_v1")
    async def lose_ack(result: CompletedTurn) -> bool:
        accepted = await activities.save_answer(result)
        saves.append(accepted)
        if len(saves) == 1:
            committed.set()
            await release.wait()
            raise ApplicationError("Controlled loss after the answer transaction committed.")
        return accepted

    @activity.defn(name="moyai_active_workspace_boundary_v1")
    async def boundary(graph: AgentCheckpoint, recover_only: bool) -> CheckpointSave:
        # The local provider is always alive. This test isolates answer
        # settlement; active-computer recovery has its own replay coverage.
        return CheckpointSave()

    @activity.defn(name="moyai_keep_computer_alive_v1")
    async def keepalive(scope: RunScope) -> Keepalive:
        return Keepalive(True, 60)

    monkeypatch.setattr(worker, "ACTIVITIES", [
        lose_ack if item is activities.save_answer else boundary if item is active_workspace_boundary
        else keepalive if item is keep_computer_alive else item for item in worker.ACTIVITIES
    ])
    monkeypatch.setattr(runtime.database.answers, "snapshots", SimpleNamespace(capture=capture))
    runtime.models = {"test": question_model(calls)}
    runtime.agent, runtime.durability = make_agent(
        runtime.settings, runtime.database, runtime.stores, runtime.objects,
        models=runtime.models, workspace=Computer(runtime.settings.data_dir.parent / "computer"),
    )
    converter = encrypted_converter(runtime.security, runtime.objects)
    async with await WorkflowEnvironment.start_local(
        plugins=[PydanticAIPlugin()], data_converter=converter,
    ) as environment:
        runtime.client = environment.client
        async with make_worker(runtime):
            handle = await runtime.client.start_workflow(
                TurnWorkflow.run, first.id, id=first.workflow_id, task_queue=runtime.settings.temporal_queue,
            )
            try:
                await asyncio.wait_for(committed.wait(), 30)
                async with runtime.database.sessions() as db:
                    turn = await db.get(Turn, first.id)
                    current = await db.get(Session, session.id)
                    item = await BotClarifications(runtime.database).item(db, first.id)
                    assert item.kind == HELD and current.active_turn == first.id and current.status == "saving"
                    assert TypeAdapter(PreparedTurn).validate_json(
                        runtime.security.unseal(turn.preparation),
                    ).scope.bot_clarifications
                capture.assert_not_awaited()
                with pytest.raises(HTTPException) as held:
                    await runtime.database.resume(
                        actor, session.id, first.id, "too-early",
                        text_results(pending_questions(runtime.database, turn), "Blue"),
                    )
                assert held.value.status_code == 409
            finally:
                release.set()
            await waiting(runtime, first)
            history = await handle.fetch_history()
        assert saves == [True, True] and calls == ["question"]
        capture.assert_awaited_once()
        async with runtime.database.sessions() as db:
            current = await db.get(Session, session.id)
            assert current.active_turn is None and current.status == "idle"
            items = list(await db.scalars(select(Event).where(Event.identity == f"bot-question:{first.id}")))
            assert len(items) == 1 and items[0].kind == PENDING
        await Replayer(
            workflows=[TurnWorkflow], plugins=[PydanticAIPlugin()], data_converter=converter,
            interceptors=[ActivityCapacity()],
        ).replay_workflow(history)
        assert saves == [True, True] and calls == ["question"]
        capture.assert_awaited_once()


@pytest.mark.parametrize("action", ["stop", "restart"])
async def test_pending_question_cannot_revive_stopped_or_recycled_coordinator_after_recovery(
    runtime, actor, action,
):
    calls = []
    runtime.models = {"test": question_model(calls)}
    runtime.agent, runtime.durability = make_agent(
        runtime.settings, runtime.database, runtime.stores, runtime.objects,
        models=runtime.models, workspace=LocalWorkspace(runtime.settings.data_dir.parent / "computer"),
    )
    bot = (await create(runtime, actor)).bot
    first = await runtime.database.bot_execution.submit(
        actor, bot.id, NewMessage(prompt="Clarify the task.", request_key="question"),
    )
    converter = encrypted_converter(runtime.security, runtime.objects)
    async with await WorkflowEnvironment.start_local(
        plugins=[PydanticAIPlugin()], data_converter=converter,
    ) as environment:
        runtime.client = environment.client
        async with make_worker(runtime), dispatching(runtime):
            saved = await waiting(runtime, first)
        if action == "stop":
            await runtime.database.stop(actor, first.session_id)
        else:
            current = await runtime.database.bots.read(actor, bot.id)
            await runtime.database.bots.control(actor, bot.id, BotControl(revision=current.revision, action="restart"))
        async with make_worker(runtime), dispatching(runtime):
            with pytest.raises((HTTPException, PermissionError)):
                await runtime.database.resume(
                    actor, first.session_id, first.id, "late",
                    text_results(pending_questions(runtime.database, saved), "Blue"),
                )
            async with runtime.database.sessions() as db:
                item = await BotClarifications(runtime.database).item(db, first.id)
                assert item.kind == CANCELLED
                assert Clarification.model_validate_json(runtime.security.unseal(item.content)).closed_reason == (
                    "session_stopped" if action == "stop" else "coordinator_recycled"
                )
                assert (await db.get(Session, first.session_id)).active_turn is None
                assert not list(await db.scalars(select(BotInputReceipt).where(BotInputReceipt.source == "answer")))
        assert calls == ["question"]

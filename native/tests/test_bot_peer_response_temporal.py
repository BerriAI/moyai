"""Real Temporal continuation/replay; deterministic model is supplementary."""

import asyncio
import json

import pytest
from fastapi import HTTPException
from pydantic import BaseModel
from pydantic_ai.capabilities import LocalWorkspace
from pydantic_ai.durable_exec.temporal import PydanticAIPlugin
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart, UserPromptPart
from pydantic_ai.models.function import DeltaToolCall, FunctionModel
from sqlalchemy import select
from temporalio import workflow
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Replayer
from test_bot_execution import share
from test_bot_peer_responses import reply
from test_bot_peers import grant
from test_bots import person
from test_delegation_temporal import dispatching

from moyai.agent import make_agent
from moyai.bot_clarifications import PENDING, BotClarifications
from moyai.bot_contracts import BotCreate
from moyai.bot_execution_models import BotInputReceipt
from moyai.bot_peer_responses import BotPeerResponses
from moyai.contracts import NewMessage
from moyai.models import Session, Turn
from moyai.storage import encrypted_converter
from moyai.worker import make_worker
from moyai.worker_capacity import ActivityCapacity
from moyai.workflow import BOT_CLARIFICATIONS_VERSION, TurnWorkflow


@pytest.mark.parametrize("detached", [False, True])
async def test_source_human_resumes_waiting_peer_workflow_and_every_history_replays(
    runtime, actor, monkeypatch, detached,
):
    patched = workflow.patched
    if not detached:
        monkeypatch.setattr(workflow, "patched", lambda key: (
            False if key == BOT_CLARIFICATIONS_VERSION else patched(key)
        ))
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
            clarification = [
                part.content for message in messages for part in message.parts
                if isinstance(part, UserPromptPart) and isinstance(part.content, str)
                and "Answer to a saved coordinator clarification" in part.content
            ]
            if clarification:
                assert detached and "Blue" in clarification[-1]
                assert "pending_human_answer" in str(messages)
                return ModelResponse(parts=[TextPart("The original human chose Blue from current history.")])
            answer = returned(messages, "ask_user_question")
            if answer is None:
                return ModelResponse(parts=[ToolCallPart("ask_user_question", {"questions": [{
                    "header": "Color", "question": "Which release color?",
                    "options": [{"label": "Red"}, {"label": "Blue"}],
                }]}, tool_call_id="ask-color")])
            assert "Blue" in str(answer)
            return ModelResponse(parts=[TextPart("The original human chose Blue.")])
        receipt = returned(messages, "bot_peer_send")
        if receipt is None:
            return ModelResponse(parts=[ToolCallPart("bot_peer_send", {
                "request": {"target_bot_id": target.id, "message": "Ask the human for a release color."},
            }, tool_call_id="send-peer")])
        result = returned(messages, "bot_peer_wait")
        if result is None or result["status"] in {"queued", "running"}:
            return ModelResponse(parts=[ToolCallPart("bot_peer_wait", {
                "target_bot_id": target.id, "turn_id": receipt["turn_id"], "timeout_seconds": 30,
            }, tool_call_id="wait-peer")])
        assert result["status"] == "waiting"
        return ModelResponse(parts=[TextPart("The specialist needs your decision.")])

    async def stream(messages, info):
        for index, part in enumerate(respond(messages, info).parts):
            if isinstance(part, TextPart):
                yield part.content
            else:
                yield {index: DeltaToolCall(name=part.tool_name, json_args=json.dumps(part.args), tool_call_id=part.tool_call_id)}

    runtime.models = {"test": FunctionModel(respond, stream_function=stream)}
    runtime.settings.temporal_worker_activities = 1
    runtime.agent, runtime.durability = make_agent(
        runtime.settings, runtime.database, runtime.stores, runtime.objects, models=runtime.models,
        workspace=LocalWorkspace(runtime.settings.data_dir.parent / "computer"),
    )
    root = await runtime.database.bot_execution.submit(member, source.id, NewMessage(
        prompt="Ask the specialist to prepare a release.", request_key="peer-question",
    ))
    service = BotPeerResponses(runtime.database)
    converter = encrypted_converter(runtime.security, runtime.objects)
    async with await WorkflowEnvironment.start_local(
        plugins=[PydanticAIPlugin()], data_converter=converter,
    ) as environment:
        runtime.client = environment.client
        async with make_worker(runtime), dispatching(runtime):
            async with asyncio.timeout(60):
                while True:
                    pending = await service.pending(member, root.session_id)
                    async with runtime.database.sessions() as db:
                        parent = await db.get(Turn, root.id)
                        if pending.items and parent.status == "completed":
                            break
                    await asyncio.sleep(0.1)
            assert len(pending.items) == 1 and pending.items[0].pending.questions
            target_id = pending.items[0].turn_id
            async with runtime.database.sessions() as db:
                target_turn = await db.get(Turn, target_id)
                question = await BotClarifications(runtime.database).item(db, target_id)
                session = await db.get(Session, target_turn.session_id)
                assert (question is not None and question.kind == PENDING) == detached
                assert session.active_turn == (None if detached else target_id)
            # Old waiting inputs keep the original SDK decision lifetime even
            # after the worker starts recording the clarification patch.
            monkeypatch.setattr(workflow, "patched", patched)
            resumed = await service.answer(member, root.session_id, reply(target_id))
            async with asyncio.timeout(60):
                while True:
                    async with runtime.database.sessions() as db:
                        saved = await db.get(Turn, resumed.id)
                        if saved.status in {"completed", "failed", "stopped"}:
                            assert saved.status == "completed"
                            break
                    await asyncio.sleep(0.1)
            assert (await service.pending(member, root.session_id)).items == []
            with pytest.raises(HTTPException) as hidden:
                await runtime.database.session(member, resumed.session_id)
            assert hidden.value.status_code == 404
            async with runtime.database.sessions() as db:
                target_turn = await db.get(Turn, target_id)
                receipt = await db.scalar(select(BotInputReceipt).where(BotInputReceipt.turn_id == resumed.id))
                assert saved.actor_id == member.id
                assert receipt.source == ("answer" if detached else "approval")
                assert receipt.parent_turn_id == target_id
                assert saved.connector_budget_root == root.id
                workflow_ids = [root.workflow_id, target_turn.workflow_id, resumed.workflow_id]
            histories = [
                await runtime.client.get_workflow_handle(identity).fetch_history()
                for identity in workflow_ids
            ]
        for history in histories:
            await Replayer(
                workflows=[TurnWorkflow], plugins=[PydanticAIPlugin()], data_converter=converter,
                interceptors=[ActivityCapacity()],
            ).replay_workflow(history)

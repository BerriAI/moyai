"""Real SDK/Temporal admission and replay with controlled model/tool responses."""

import asyncio
import json

import pytest
from pydantic import TypeAdapter
from pydantic_ai import RunContext
from pydantic_ai.capabilities import LocalWorkspace, Toolset
from pydantic_ai.durable_exec.temporal import PydanticAIPlugin
from pydantic_ai.exceptions import ApprovalRequired
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart, UserPromptPart
from pydantic_ai.models import Model
from pydantic_ai.models.function import DeltaToolCall, FunctionModel
from pydantic_ai.toolsets import FunctionToolset
from sqlalchemy import select
from temporalio import workflow
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Replayer
from test_bot_clarifications_temporal import waiting
from test_bot_coordinator_temporal import completed
from test_bot_execution import share
from test_bot_tool_placement import approval_tools
from test_bots import create, person
from test_bundled_skills_startup import scripted_model
from test_delegation_temporal import dispatching
from test_temporal_capacity import routed_marker

from moyai.agent import make_agent
from moyai.bot_clarifications import PENDING, BotClarifications
from moyai.bot_contracts import BotControl
from moyai.bot_execution_models import BotInputReceipt
from moyai.contracts import NewMessage, PreparedTurn, RunScope
from moyai.delegation_models import DelegatedSession
from moyai.models import Session, Turn
from moyai.questions import pending_questions, text_results
from moyai.storage import encrypted_converter
from moyai.worker import dispatcher, make_worker
from moyai.worker_capacity import ActivityCapacity
from moyai.workflow import BOT_CLARIFICATIONS_VERSION, TurnWorkflow


@pytest.mark.parametrize("stage", ["validator", "dispatch"])
async def test_mixed_approval_and_question_only_persists_question_then_replays(runtime, actor, stage):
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
            turn = await waiting(runtime, first)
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


@pytest.mark.parametrize(
    "child,lifecycle", [(False, None), (True, "stop"), (True, "restart")],
    ids=["legacy-coordinator", "child-after-stop", "child-after-recycle"],
)
@pytest.mark.parametrize("stage", ["static", "dispatch"])
async def test_approval_executes_once_after_upgrade_and_child_keeps_placement(
    runtime, actor, monkeypatch, child, lifecycle, stage,
):
    attempts, configuration, calls = [], [], []
    actions = approval_tools(stage, attempts)
    configuration_tools = approval_tools(
        "static", configuration, name="bot_secret_change", toolset_id="configuration_test",
    )

    def respond(messages, info):
        calls.append(messages)
        prompts = "\n".join(
            str(part.content) for message in messages for part in message.parts if isinstance(part, UserPromptPart)
        )
        returned = [part for message in messages for part in message.parts if isinstance(part, ToolReturnPart)]
        if child and "Delegated assignment within the original human request" not in prompts:
            if "Durable child update under the original request" in prompts:
                return ModelResponse(parts=[TextPart("Recorded the child's status.")])
            if not any(part.tool_name == "spawn_agent" for part in returned):
                return ModelResponse(parts=[ToolCallPart(
                    "spawn_agent", {"task": "Perform the exact approved task."}, tool_call_id="spawn",
                )])
            return ModelResponse(parts=[TextPart("The independent child owns the decision.")])
        action = next((part for part in returned if part.tool_name == "perform_action"), None)
        if action is None:
            return ModelResponse(parts=[ToolCallPart("perform_action", {}, tool_call_id="action")])
        assert action.outcome == "success" and action.content == "Executed."
        if child:
            denied = next((part for part in returned if part.tool_name == "bot_secret_change"), None)
            if denied is None:
                return ModelResponse(parts=[ToolCallPart("bot_secret_change", {}, tool_call_id="configuration")])
            assert denied.outcome == "failed" and "administration controls" in str(denied.content)
        return ModelResponse(parts=[TextPart("The approved task executed exactly once.")])

    runtime.models = {"test": scripted_model(respond)}
    runtime.agent, runtime.durability = make_agent(
        runtime.settings, runtime.database, runtime.stores, runtime.objects, models=runtime.models,
        workspace=LocalWorkspace(runtime.settings.data_dir.parent / "computer"),
        product_capabilities=[
            Toolset(actions, id="exact_action"), Toolset(configuration_tools, id="configuration"),
        ],
    )
    bot = (await create(runtime, actor)).bot
    root = await runtime.database.bot_execution.submit(
        actor, bot.id, NewMessage(prompt="Perform the task.", request_key="root"),
    )
    original_patched = workflow.patched
    converter = encrypted_converter(runtime.security, runtime.objects)
    async with await WorkflowEnvironment.start_local(
        plugins=[PydanticAIPlugin()], data_converter=converter,
    ) as environment:
        runtime.client = environment.client
        with monkeypatch.context() as old_worker:
            if not child:
                old_worker.setattr(workflow, "patched", lambda key: (
                    False if key == BOT_CLARIFICATIONS_VERSION else original_patched(key)
                ))
            async with make_worker(runtime), asyncio.TaskGroup() as processes:
                stopped = asyncio.Event()
                processes.create_task(dispatcher(runtime, stop=stopped))
                try:
                    if child:
                        await completed(runtime, root)
                        async with asyncio.timeout(45):
                            while True:
                                async with runtime.database.sessions() as db:
                                    link = await db.scalar(select(DelegatedSession))
                                    original = await db.get(Turn, link.initial_turn_id) if link else None
                                if original is not None:
                                    break
                                await asyncio.sleep(0.05)
                    else:
                        original = root
                    pending_turn = await waiting(runtime, original)
                    pending = pending_questions(runtime.database, pending_turn)
                    assert pending is not None and [call.tool_call_id for call in pending.approvals] == ["action"]
                    assert "executed" not in attempts
                    initial_history = await runtime.client.get_workflow_handle(original.workflow_id).fetch_history()
                    assert routed_marker(initial_history, BOT_CLARIFICATIONS_VERSION) is child
                    async with runtime.database.sessions() as db:
                        saved = await db.get(Turn, original.id)
                        prepared = TypeAdapter(PreparedTurn).validate_json(runtime.security.unseal(saved.preparation))
                        assert prepared.scope.bot_clarifications is child
                        assert prepared.scope.delegation_depth == (1 if child else 0)
                        assert await BotClarifications(runtime.database).item(db, original.id) is None
                finally:
                    # Model orderly upgrade: finish the dispatch transaction
                    # before the replacement process performs Stop/recycle.
                    stopped.set()
        # Upgrade/restart before the decision. The new workflow must use verified
        # approval ancestry, not Turn.parent_turn (reserved for steering).
        if child:
            if lifecycle == "stop":
                await runtime.database.stop(actor, root.session_id)
            else:
                current = await runtime.database.bots.read(actor, bot.id)
                await runtime.database.bots.control(
                    actor, bot.id, BotControl(revision=current.revision, action="restart"),
                )
            async with runtime.database.sessions() as db:
                assert (await db.get(Turn, original.id)).status == "waiting"
        answer = await runtime.database.resume(
            actor, original.session_id, original.id, "approve", {"approvals": {"action": True}},
        )
        duplicate = await runtime.database.resume(
            actor, original.session_id, original.id, "approve", {"approvals": {"action": True}},
        )
        assert answer.id == duplicate.id and answer.parent_turn is None
        async with make_worker(runtime), dispatching(runtime):
            await completed(runtime, answer)
            async with runtime.database.sessions() as db:
                saved = await db.get(Turn, answer.id)
                prepared = TypeAdapter(PreparedTurn).validate_json(runtime.security.unseal(saved.preparation))
                assert prepared.scope.bot_clarifications is child
                receipt = await db.get(BotInputReceipt, prepared.scope.bot.input_id)
                assert receipt.source == "approval" and receipt.parent_turn_id == original.id
                assert runtime.security.unseal(saved.result).decode() == "The approved task executed exactly once."
            resumed_history = await runtime.client.get_workflow_handle(answer.workflow_id).fetch_history()
        assert routed_marker(resumed_history, BOT_CLARIFICATIONS_VERSION)
        assert attempts == (["requested_approval", "executed"] if stage == "dispatch" else ["executed"])
        assert configuration == []
        count = len(calls)
        for history in (initial_history, resumed_history):
            await Replayer(
                workflows=[TurnWorkflow], plugins=[PydanticAIPlugin()], data_converter=converter,
                interceptors=[ActivityCapacity()],
            ).replay_workflow(history)
        assert len(calls) == count
        assert attempts.count("executed") == 1 and configuration == []

"""Real Temporal/SDK lifecycle and replay with controlled models; not E2E proof."""

import asyncio
import json

import pytest
from pydantic_ai.capabilities import LocalWorkspace
from pydantic_ai.durable_exec.temporal import PydanticAIPlugin
from pydantic_ai.messages import ModelResponse, TextPart, ToolReturnPart, UserPromptPart
from pydantic_ai.models.function import DeltaToolCall, FunctionModel
from sqlalchemy import select
from temporalio import workflow
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Replayer
from test_bot_execution import share
from test_bots import create, person
from test_delegation_temporal import dispatching

from moyai.agent import make_agent
from moyai.bot_coordinator_events import ADMITTED, COALESCED, PENDING, ChildUpdate
from moyai.bot_execution_models import BotInputReceipt
from moyai.contracts import NewMessage
from moyai.delegation_models import DelegatedSession
from moyai.models import Event, Turn
from moyai.storage import encrypted_converter
from moyai.worker import make_worker
from moyai.worker_capacity import ActivityCapacity
from moyai.workflow import TurnWorkflow


async def completed(runtime, turn):
    async with asyncio.timeout(45):
        while True:
            async with runtime.database.sessions() as db:
                saved = await db.get(Turn, turn.id)
                if saved.status in {"completed", "failed", "stopped", "waiting"}:
                    assert saved.status == "completed", saved.error
                    break
            await asyncio.sleep(0.05)
    return await asyncio.wait_for(runtime.client.get_workflow_handle(turn.workflow_id).result(), 30)


@pytest.mark.parametrize("responsive,coalescing", [(True, True), (True, False), (False, False)])
async def test_coordinator_lifetime_worker_recovery_and_replay(
    runtime, actor, monkeypatch, responsive, coalescing,
):
    started, release = asyncio.Event(), asyncio.Event()
    parent_requests = []
    final_requests = []

    async def stream(messages, info):
        prompts = "\n".join(
            str(part.content) for message in messages for part in message.parts if isinstance(part, UserPromptPart)
        )
        if "Delegated assignment within the original human request" in prompts:
            started.set()
            await release.wait()
            yield "CHILD_RESULT_73"
            return
        if "Durable child update under the original request" in prompts:
            assert "CHECKIN_CURRENT_HISTORY" in str(messages)
            assert "CHILD_RESULT_73" in prompts
            final_requests.append(messages.copy())
            yield "Completed the original task with CHILD_RESULT_73."
            return
        if "SECOND_SENDER_CHECKIN" in prompts:
            yield "CHECKIN_CURRENT_HISTORY"
            return
        parent_requests.append(messages.copy())
        returned = [part for message in messages for part in message.parts if isinstance(part, ToolReturnPart)]
        if not any(part.tool_name == "spawn_agent" for part in returned):
            yield {0: DeltaToolCall(
                name="spawn_agent", json_args=json.dumps({"task": "Return the assigned child evidence."}),
                tool_call_id="spawn-child",
            )}
        elif "CHILD_RESULT_73" in prompts:
            yield "Combined original task with CHILD_RESULT_73."
        else:
            await asyncio.wait_for(started.wait(), 30)
            yield "Accepted the task; the child is still working."

    runtime.models = {"test": FunctionModel(
        lambda messages, info: ModelResponse(parts=[TextPart("unused")]), stream_function=stream,
    )}
    runtime.agent, runtime.durability = make_agent(
        runtime.settings, runtime.database, runtime.stores, runtime.objects, models=runtime.models,
        workspace=LocalWorkspace(runtime.settings.data_dir.parent / "computer"),
    )
    runtime.settings.worker_shutdown_seconds = 1
    bot = (await create(runtime, actor)).bot
    member = await person(runtime)
    await share(runtime, actor, bot, member)
    root = await runtime.database.bot_execution.submit(
        actor, bot.id, NewMessage(prompt="Start a bounded task.", request_key="root"),
    )
    converter = encrypted_converter(runtime.security, runtime.objects)
    original = workflow.patched
    async with await WorkflowEnvironment.start_local(
        plugins=[PydanticAIPlugin()], data_converter=converter,
    ) as environment:
        runtime.client = environment.client
        with monkeypatch.context() as version:
            disabled = {
                name for name, enabled in (
                    ("moyai-bot-coordinator-events-v1", responsive),
                    ("moyai-bot-progress-coalescing-v1", coalescing),
                ) if not enabled
            }
            if disabled:
                version.setattr(workflow, "patched", lambda identity: (
                    False if identity in disabled else original(identity)
                ))
            async with make_worker(runtime), dispatching(runtime):
                await asyncio.wait_for(started.wait(), 45)
                root_handle = runtime.client.get_workflow_handle(root.workflow_id)
                if responsive:
                    assert (await asyncio.wait_for(root_handle.result(), 30))["status"] == "completed"
                    async with runtime.database.sessions() as db:
                        child = await db.scalar(select(DelegatedSession))
                        assert (await db.get(Turn, child.initial_turn_id)).status == "running"
                    checkin = await runtime.database.bot_execution.submit(
                        member, bot.id, NewMessage(prompt="SECOND_SENDER_CHECKIN", request_key="checkin"),
                    )
                    assert (await completed(runtime, checkin))["status"] == "completed"
                    # A closed root has no running workflow/timer that can wake
                    # periodically just because its child is still working.
                    assert len(parent_requests) == 2
                else:
                    async with runtime.database.sessions() as db:
                        assert (await db.get(Turn, root.id)).status == "running"
                    release.set()
                    assert (await asyncio.wait_for(root_handle.result(), 30))["status"] == "completed"
            # Simulate loss of all in-memory dispatch state. SQL owns the child
            # event and its transfer into the next coordinator turn.
            release.set()
            async with make_worker(runtime), dispatching(runtime):
                if responsive:
                    async with asyncio.timeout(45):
                        while True:
                            async with runtime.database.sessions() as db:
                                receipt = await db.scalar(select(BotInputReceipt).where(BotInputReceipt.source == "agent"))
                                result = await db.get(Turn, receipt.turn_id) if receipt else None
                            if result is not None:
                                break
                            await asyncio.sleep(0.05)
                    assert result.actor_id == actor.id
                    assert (await completed(runtime, result))["status"] == "completed"
                    assert len(final_requests) == 1 and len(parent_requests) == 2
                async with runtime.database.sessions() as db:
                    turns = list(await db.scalars(select(Turn)))
                histories = [
                    await runtime.client.get_workflow_handle(turn.workflow_id).fetch_history()
                    for turn in turns
                ]
        calls_before_replay = len(parent_requests) + len(final_requests)
        for history in histories:
            await Replayer(
                workflows=[TurnWorkflow], plugins=[PydanticAIPlugin()], data_converter=converter,
                interceptors=[ActivityCapacity()],
            ).replay_workflow(history)
        assert len(parent_requests) + len(final_requests) == calls_before_replay


async def test_sdk_progress_burst_coalesces_and_final_evidence_replays(runtime, actor):
    first_seen, burst_done, release = asyncio.Event(), asyncio.Event(), asyncio.Event()
    observed = []

    async def stream(messages, info):
        prompts = "\n".join(
            str(part.content) for message in messages for part in message.parts if isinstance(part, UserPromptPart)
        )
        returned = [part for message in messages for part in message.parts if isinstance(part, ToolReturnPart)]
        if "Delegated assignment within the original human request" in prompts:
            updates = sum(part.tool_name == "send_message" for part in returned)
            if updates == 1:
                await asyncio.wait_for(first_seen.wait(), 30)
            if updates < 5:
                yield {0: DeltaToolCall(
                    name="send_message", json_args=json.dumps({"target": "parent", "message": f"Finding {updates}"}),
                    tool_call_id=f"update-{updates}",
                )}
            else:
                burst_done.set()
                await release.wait()
                yield "TERMINAL_EVIDENCE"
        elif "Durable child update under the original request" in prompts:
            if '"kind":"completion"' in prompts:
                assert "Finding 4" in prompts and "TERMINAL_EVIDENCE" in prompts
                observed.append("completion")
                yield "Completed with the final evidence."
            else:
                observed.append("progress")
                first_seen.set()
                yield "The first finding is recorded; work continues."
        elif not any(part.tool_name == "spawn_agent" for part in returned):
            yield {0: DeltaToolCall(
                name="spawn_agent", json_args=json.dumps({"task": "Report intermediate findings, then the result."}),
                tool_call_id="spawn",
            )}
        else:
            yield "Accepted the work."

    runtime.settings.bot_progress_interval_seconds = 600
    runtime.models = {"test": FunctionModel(
        lambda messages, info: ModelResponse(parts=[TextPart("unused")]), stream_function=stream,
    )}
    runtime.agent, runtime.durability = make_agent(
        runtime.settings, runtime.database, runtime.stores, runtime.objects, models=runtime.models,
        workspace=LocalWorkspace(runtime.settings.data_dir.parent / "computer"),
    )
    bot = (await create(runtime, actor)).bot
    await runtime.database.bot_execution.submit(actor, bot.id, NewMessage(prompt="Investigate.", request_key="burst"))
    converter = encrypted_converter(runtime.security, runtime.objects)
    async with await WorkflowEnvironment.start_local(
        plugins=[PydanticAIPlugin()], data_converter=converter,
    ) as environment:
        runtime.client = environment.client
        async with make_worker(runtime), dispatching(runtime):
            await asyncio.wait_for(burst_done.wait(), 60)
            async with runtime.database.sessions() as db:
                pending = list(await db.scalars(select(Event).where(Event.kind == PENDING)))
                assert len(pending) == 1
                assert ChildUpdate.model_validate_json(runtime.security.unseal(pending[0].content)).content == "Finding 4"
                assert len(list(await db.scalars(select(Event).where(Event.kind == COALESCED)))) == 3
            assert observed == ["progress"]
            release.set()
            async with asyncio.timeout(45):
                while True:
                    async with runtime.database.sessions() as db:
                        rows = list(await db.scalars(select(Event).where(Event.kind == ADMITTED)))
                        outcome = next((row for row in rows if ChildUpdate.model_validate_json(
                            runtime.security.unseal(row.content),
                        ).kind == "completion"), None)
                        receipt = await db.scalar(select(BotInputReceipt).where(
                            BotInputReceipt.request_key == outcome.identity,
                        )) if outcome else None
                        final = await db.get(Turn, receipt.turn_id) if receipt else None
                    if final is not None:
                        break
                    await asyncio.sleep(0.05)
            await completed(runtime, final)
            async with runtime.database.sessions() as db:
                turns = list(await db.scalars(select(Turn)))
            histories = [await runtime.client.get_workflow_handle(turn.workflow_id).fetch_history() for turn in turns]
        assert observed == ["progress", "completion"]
        for history in histories:
            await Replayer(
                workflows=[TurnWorkflow], plugins=[PydanticAIPlugin()], data_converter=converter,
                interceptors=[ActivityCapacity()],
            ).replay_workflow(history)
        assert observed == ["progress", "completion"]

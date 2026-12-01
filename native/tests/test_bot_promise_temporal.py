"""Real Temporal timer/signal/outbox recovery; the model is a deterministic fixture."""

import asyncio
import json
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest
from pydantic_ai.capabilities import LocalWorkspace
from pydantic_ai.durable_exec.temporal import PydanticAIPlugin
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart
from pydantic_ai.models.function import DeltaToolCall, FunctionModel
from sqlalchemy import select
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Replayer
from test_bot_promises import commitment
from test_delegated_sessions import finish
from test_delegation_temporal import dispatching

from moyai.agent import make_agent
from moyai.bot_promise_contracts import BotPromiseRedate
from moyai.bot_promise_models import BotPromiseWake
from moyai.bot_promise_workflow import BotPromiseWorkflow, dispatch_promises
from moyai.models import Turn
from moyai.storage import encrypted_converter
from moyai.worker import make_worker
from moyai.worker_capacity import ActivityCapacity
from moyai.workflow import TurnWorkflow


async def test_deadline_redate_signal_lost_ack_and_close_replay_without_duplicate_wakes(runtime, actor):
    bot, _, scope, _, promise = await commitment(runtime, actor)
    await finish(runtime, await runtime.admission.prepare(scope.turn_id), "The commitment is saved.")
    calls = 0

    def respond(messages, info):
        nonlocal calls
        calls += 1
        assert "bot_promise_close" in {tool.name for tool in info.function_tools}
        if not any(isinstance(part, ToolReturnPart) and part.tool_name == "bot_promise_close"
                   for message in messages for part in message.parts):
            return ModelResponse(parts=[ToolCallPart("bot_promise_close", {
                "promise_id": promise.id, "request": {
                    "version": 2, "request_key": "delivered", "state": "delivered",
                    "note": "Deterministic timer test evidence, not live model proof.",
                },
            }, tool_call_id="close-promise")])
        return ModelResponse(parts=[TextPart("The promised test result is recorded.")])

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
    converter = encrypted_converter(runtime.security, runtime.objects)
    async with await WorkflowEnvironment.start_local(plugins=[PydanticAIPlugin()], data_converter=converter) as environment:
        runtime.client = environment.client
        async with make_worker(runtime):
            async def lost_ack(*args, **kwargs):
                await environment.client.start_workflow(*args, **kwargs)
                raise TimeoutError("Simulated lost acknowledgment after Temporal accepted the signal")

            pending = SimpleNamespace(database=runtime.database, settings=runtime.settings, client=SimpleNamespace(start_workflow=lost_ack))
            with pytest.raises(TimeoutError):
                await dispatch_promises(pending)
            await dispatch_promises(runtime)
            handle = runtime.client.get_workflow_handle(f"moyai-bot-promise-{promise.id}")
            # Wake the existing 30-minute workflow with a changed SQL deadline.
            await runtime.database.bot_promises.mutate(actor, bot.id, BotPromiseRedate(
                version=1, request_key="sooner", due_at=datetime.now(UTC) + timedelta(seconds=2),
                note="Verify the real Temporal timer.",
            ), promise_id=promise.id)
            await dispatch_promises(runtime)
            async with dispatching(runtime), asyncio.timeout(60):
                while True:
                    async with runtime.database.sessions() as db:
                        wake = (await db.scalars(select(BotPromiseWake))).one_or_none()
                        turn = await db.get(Turn, wake.turn_id) if wake and wake.turn_id else None
                        if turn and turn.status in {"completed", "failed", "stopped"}:
                            assert turn.status == "completed", turn.error
                            break
                    await asyncio.sleep(0.1)
                await dispatch_promises(runtime)
                assert await handle.result() == "closed"
            turn_handle = runtime.client.get_workflow_handle(turn.workflow_id)
            assert (await turn_handle.result())["status"] == "completed"
            histories = [await handle.fetch_history(), await turn_handle.fetch_history()]
            async with runtime.database.sessions() as db:
                assert len(list(await db.scalars(select(BotPromiseWake)))) == 1
            saved, = (await runtime.database.bot_promises.listing(actor, bot.id, state=None)).items
            assert saved.state == "delivered" and saved.redates == 1 and saved.version == 3
        before_replay = calls
        for history in histories:
            await Replayer(
                workflows=[TurnWorkflow, BotPromiseWorkflow], plugins=[PydanticAIPlugin()], data_converter=converter,
                interceptors=[ActivityCapacity()],
            ).replay_workflow(history)
        assert calls == before_replay

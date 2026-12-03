"""Real SDK tools and Temporal replay; deterministic model is supplementary."""

import asyncio
import json

import pytest
from pydantic import BaseModel
from pydantic_ai.capabilities import LocalWorkspace
from pydantic_ai.durable_exec.temporal import PydanticAIPlugin
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart
from pydantic_ai.models.function import DeltaToolCall, FunctionModel
from sqlalchemy import select
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Replayer
from test_bot_execution import share
from test_bot_peers import grant
from test_bots import person
from test_delegation_temporal import dispatching

from moyai.agent import make_agent
from moyai.bot_contracts import BotCreate
from moyai.bot_execution_models import BotInputReceipt
from moyai.bot_peer_models import BotPeerRequest
from moyai.contracts import NewMessage
from moyai.models import Turn
from moyai.storage import encrypted_converter
from moyai.worker import make_worker
from moyai.worker_capacity import ActivityCapacity
from moyai.workflow import TurnWorkflow


async def test_peer_wait_releases_worker_capacity_and_both_workflows_replay(runtime, actor):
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
            assert "bot_peer_send" not in {tool.name for tool in info.function_tools}
            return ModelResponse(parts=[TextPart("Verified release: cedar harbor.")])
        receipt = returned(messages, "bot_peer_send")
        if receipt is None:
            assert "bot_peer_send" in {tool.name for tool in info.function_tools}
            return ModelResponse(parts=[ToolCallPart("bot_peer_send", {
                "request": {"target_bot_id": target.id, "message": "Check the release."},
            }, tool_call_id="send-peer")])
        result = returned(messages, "bot_peer_wait")
        if result is None or result["status"] in {"queued", "running"}:
            return ModelResponse(parts=[ToolCallPart("bot_peer_wait", {
                "target_bot_id": target.id, "turn_id": receipt["turn_id"], "timeout_seconds": 30,
            }, tool_call_id="wait-peer")])
        assert result["status"] == "completed"
        assert result["output"] == "Verified release: cedar harbor."
        return ModelResponse(parts=[TextPart("The specialist verified cedar harbor.")])

    async def stream(messages, info):
        for index, part in enumerate(respond(messages, info).parts):
            if isinstance(part, TextPart):
                yield part.content
            else:
                yield {index: DeltaToolCall(
                    name=part.tool_name, json_args=json.dumps(part.args), tool_call_id=part.tool_call_id,
                )}

    runtime.models = {"test": FunctionModel(respond, stream_function=stream)}
    runtime.settings.temporal_worker_activities = 1
    runtime.agent, runtime.durability = make_agent(
        runtime.settings, runtime.database, runtime.stores, runtime.objects, models=runtime.models,
        workspace=LocalWorkspace(runtime.settings.data_dir.parent / "computer"),
    )
    turn = await runtime.database.bot_execution.submit(member, source.id, NewMessage(
        prompt="Ask the specialist to check this release.", request_key="peer-workflow",
    ))
    converter = encrypted_converter(runtime.security, runtime.objects)
    async with await WorkflowEnvironment.start_local(
        plugins=[PydanticAIPlugin()], data_converter=converter,
    ) as environment:
        runtime.client = environment.client
        async with make_worker(runtime), dispatching(runtime):
            handle = runtime.client.get_workflow_handle(turn.workflow_id)
            async with asyncio.timeout(60):
                while True:
                    async with runtime.database.sessions() as db:
                        saved = await db.get(Turn, turn.id)
                        if saved.status in {"completed", "failed", "stopped"}:
                            assert saved.status == "completed"
                            break
                    await asyncio.sleep(0.1)
            assert (await handle.result())["status"] == "completed"
            async with runtime.database.sessions() as db:
                receipt = await db.scalar(select(BotInputReceipt).where(BotInputReceipt.source == "peer"))
                peer_turn = await db.get(Turn, receipt.turn_id)
                assert peer_turn.actor_id == member.id and peer_turn.status == "completed"
                assert len(list(await db.scalars(select(BotInputReceipt).where(BotInputReceipt.source == "peer")))) == 1
            histories = [
                await handle.fetch_history(),
                await runtime.client.get_workflow_handle(peer_turn.workflow_id).fetch_history(),
            ]
        for history in histories:
            await Replayer(
                workflows=[TurnWorkflow], plugins=[PydanticAIPlugin()], data_converter=converter,
                interceptors=[ActivityCapacity()],
            ).replay_workflow(history)


@pytest.mark.parametrize("approved", [False, True])
async def test_peer_request_without_grants_defers_to_original_human_and_replays(runtime, actor, approved):
    source = (await runtime.database.bots.create(actor, BotCreate(name="Source", request_key="source"))).bot
    other = await person(runtime)
    target = (await runtime.database.bots.create(other, BotCreate(name="Private target", request_key="target"))).bot

    def respond(messages, info):
        assert "bot_peer_send" not in {tool.name for tool in info.function_tools}
        returned = {part.tool_name for message in messages for part in message.parts if isinstance(part, ToolReturnPart)}
        if "bot_peer_request_status" not in returned:
            return ModelResponse(parts=[ToolCallPart(
                "bot_peer_request_status", {"target_bot_id": target.id}, tool_call_id="status",
            )])
        if "bot_peer_request_access" not in returned:
            return ModelResponse(parts=[ToolCallPart("bot_peer_request_access", {"request": {
                "target_bot_id": target.id, "revision": 0, "action": "request",
                "reason": "Please review this connection.", "acknowledge_audience": True,
            }}, tool_call_id="request")])
        return ModelResponse(parts=[TextPart("The source human made their request decision.")])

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
    turn = await runtime.database.bot_execution.submit(actor, source.id, NewMessage(
        prompt="Request a connection after I approve sharing the source audience and my sign-in.", request_key="request",
    ))
    assert (await runtime.database.claim_next()).id == turn.id
    converter = encrypted_converter(runtime.security, runtime.objects)
    async with await WorkflowEnvironment.start_local(plugins=[PydanticAIPlugin()], data_converter=converter) as environment:
        runtime.client = environment.client
        histories = []
        async with make_worker(runtime):
            first = await environment.client.start_workflow(
                TurnWorkflow.run, turn.id, id=turn.workflow_id, task_queue=runtime.settings.temporal_queue,
            )
            assert (await asyncio.wait_for(first.result(), 45))["status"] == "waiting"
            histories.append(await first.fetch_history())
            async with runtime.database.sessions() as db:
                assert not list(await db.scalars(select(BotPeerRequest)))
            resumed = await runtime.database.resume(
                actor, turn.session_id, turn.id, "approve-request", {"approvals": {"request": approved}},
            )
            assert (await runtime.database.claim_next()).id == resumed.id
            second = await environment.client.start_workflow(
                TurnWorkflow.run, resumed.id, id=resumed.workflow_id, task_queue=runtime.settings.temporal_queue,
            )
            assert (await asyncio.wait_for(second.result(), 45))["status"] == "completed"
            histories.append(await second.fetch_history())
        for history in histories:
            await Replayer(
                workflows=[TurnWorkflow], plugins=[PydanticAIPlugin()], data_converter=converter,
                interceptors=[ActivityCapacity()],
            ).replay_workflow(history)
    async with runtime.database.sessions() as db:
        requests = list(await db.scalars(select(BotPeerRequest)))
        assert len(requests) == int(approved)
        if approved:
            assert requests[0].requested_by == actor.id and requests[0].source_bot_id == source.id
    assert (await runtime.database.bot_peer_requests.status(actor, source.id, target.id)).state == ("pending" if approved else "not_requested")


async def test_staged_peer_proposal_completes_coordinator_without_target_disclosure_and_replays(runtime, actor, monkeypatch):
    source = (await runtime.database.bots.create(actor, BotCreate(name="Source", request_key="source"))).bot
    other = await person(runtime)
    target = (await runtime.database.bots.create(other, BotCreate(name="Private target", request_key="target"))).bot

    def respond(messages, info):
        assert "bot_peer_propose_request" in {tool.name for tool in info.function_tools}
        returned = [part for message in messages for part in message.parts
                    if isinstance(part, ToolReturnPart) and part.tool_name == "bot_peer_propose_request"]
        if not returned:
            return ModelResponse(parts=[ToolCallPart("bot_peer_propose_request", {"request": {
                "target_bot_id": target.id, "action": "request", "reason": "Help with releases.",
            }}, tool_call_id="proposal")])
        assert returned[-1].outcome == "success"
        return ModelResponse(parts=[TextPart("The connection proposal is ready for review.")])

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
    original = runtime.admission.prepare

    async def staged(*args, **kwargs):
        prepared = await original(*args, **kwargs)
        prepared.scope.bot_clarifications = prepared.scope.bot_coordinator_events = True
        return prepared

    # Exercise the staged activity contract; production workflow enablement
    # and old-payload defaults remain unchanged.
    monkeypatch.setattr(runtime.admission, "prepare", staged)
    turn = await runtime.database.bot_execution.submit(actor, source.id, NewMessage(
        prompt="Propose requesting access to the specialist.", request_key="proposal",
    ))
    assert (await runtime.database.claim_next()).id == turn.id
    converter = encrypted_converter(runtime.security, runtime.objects)
    async with await WorkflowEnvironment.start_local(plugins=[PydanticAIPlugin()], data_converter=converter) as environment:
        runtime.client = environment.client
        async with make_worker(runtime):
            handle = await environment.client.start_workflow(
                TurnWorkflow.run, turn.id, id=turn.workflow_id, task_queue=runtime.settings.temporal_queue,
            )
            assert (await asyncio.wait_for(handle.result(), 45))["status"] == "completed"
            history = await handle.fetch_history()
        await Replayer(
            workflows=[TurnWorkflow], plugins=[PydanticAIPlugin()], data_converter=converter,
            interceptors=[ActivityCapacity()],
        ).replay_workflow(history)
    proposals = (await runtime.database.bot_peer_requests.proposals.listing(actor, source.id)).proposals
    assert len(proposals) == 1 and proposals[0].state == "pending"
    assert (await runtime.database.bot_peer_requests.reviews(other)).items == []
    async with runtime.database.sessions() as db:
        assert list(await db.scalars(select(BotPeerRequest))) == []

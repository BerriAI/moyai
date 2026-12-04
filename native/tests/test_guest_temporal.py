"""SDK integration regression tests; synthetic broker responses are not E2E proof."""

from __future__ import annotations

import asyncio
import json
from collections import Counter
from datetime import timedelta

import httpx2 as httpx
from pydantic import TypeAdapter
from pydantic_ai.durable_exec.temporal import PydanticAIPlugin, TemporalDurability
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart
from temporalio import activity
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Replayer, Worker

from moyai.guest_agent import (
    GuestClient,
    GuestInputActivities,
    GuestRunInput,
    configure_guest_agent,
    make_guest_agent,
)
from moyai.guest_contracts import GuestHelperStart, GuestModelResult, GuestOperationRef
from moyai.guest_workflow import GuestTurnWorkflow


async def test_approved_actions_redeliver_in_order_before_model_and_replay():
    requests = []
    committed = {}

    def broker(request: httpx.Request) -> httpx.Response:
        operation, action = request.url.path.rsplit("/", 2)[-2:]
        if action == "approved-tool":
            call = json.loads(request.content)["tool_call_id"]
            requests.append((operation, call))
            previous = committed.get(call)
            committed[call] = body = {"id": call, "run_id": "root", "kind": "tool", "name": "write"}
            if call == "a" and previous is None:
                # Lose the reply after the broker committed. Temporal must retry
                # the same call, not advance to another approval or the model.
                return httpx.Response(503)
        elif action == "resolved-input":
            requests.append((operation, action))
            assert list(committed) == ["a", "b"]
            body = {"id": "model", "run_id": "root", "kind": "model", "name": "test"}
        elif action == "model":
            requests.append((operation, action))
            body = GuestModelResult(response=TypeAdapter(ModelResponse).dump_json(
                ModelResponse(parts=[TextPart("done")], metadata={"moyai_guest_operation": operation}),
            ).decode()).model_dump(mode="json")
        else:
            raise AssertionError(action)
        return httpx.Response(200, json=body)

    async with httpx.AsyncClient(transport=httpx.MockTransport(broker)) as http:
        client = GuestClient("https://broker.test", "execution", "test", client=http)
        agent = make_guest_agent(client)
        configure_guest_agent(agent)
        GuestTurnWorkflow.__pydantic_ai_agents__ = [agent]
        activities = GuestInputActivities(client)
        async with await WorkflowEnvironment.start_local(plugins=[PydanticAIPlugin()]) as env:
            async with Worker(env.client, task_queue="guest-approval", workflows=[GuestTurnWorkflow],
                              activities=[activities.execute, activities.finish]):
                handle = await env.client.start_workflow(
                    GuestTurnWorkflow.run, GuestRunInput("resume", "root", "Continue.", approved_calls=("a", "b")),
                    id="approval", task_queue="guest-approval", execution_timeout=timedelta(seconds=40),
                )
                assert await asyncio.wait_for(handle.result(), timeout=45) == "model"
            await Replayer(workflows=[GuestTurnWorkflow], plugins=[PydanticAIPlugin()]).replay_workflow(
                await handle.fetch_history(),
            )
    assert requests == [("resume", "a"), ("resume", "a"), ("resume", "b"),
                        ("resume", "resolved-input"), ("model", "model")]


async def test_sandbox_and_replay_preserve_helper_lineage():
    """Use the real sandbox and Harness; no workflow-runner or SDK hook patches."""
    calls: Counter[tuple[str, str]] = Counter()

    def model_result(operation: str, parts) -> dict:
        return GuestModelResult(response=TypeAdapter(ModelResponse).dump_json(
            ModelResponse(parts=parts, metadata={"moyai_guest_operation": operation}),
        ).decode()).model_dump(mode="json")

    def broker(request: httpx.Request) -> httpx.Response:
        operation, action = request.url.path.rsplit("/", 2)[-2:]
        calls[operation, action] += 1
        if (operation, action) == ("root-model", "model"):
            body = model_result(operation, [
                ToolCallPart("delegate_task", {"agent_name": "self", "task": "Compute 17*19."}, "delegate"),
            ])
        elif (operation, action) == ("root-model", "helper"):
            body = GuestHelperStart(task="Compute 17*19.", operation=GuestOperationRef(
                id="child-model", run_id="child", kind="model", name="test",
            )).model_dump(mode="json")
        elif (operation, action) == ("child-model", "model"):
            body = model_result(operation, [TextPart("323")])
        elif (operation, action) == ("child-model", "helper-result"):
            body = {"output": "323"}
        elif (operation, action) == ("root-model", "next"):
            body = GuestOperationRef(
                id="root-final", run_id="root", kind="model", name="test",
            ).model_dump(mode="json")
        elif (operation, action) == ("root-final", "model"):
            body = model_result(operation, [TextPart("Done: 323")])
        else:
            raise AssertionError(f"Unexpected broker operation: {operation}/{action}")
        return httpx.Response(200, json=body)

    async with httpx.AsyncClient(transport=httpx.MockTransport(broker)) as http:
        agent = make_guest_agent(GuestClient("https://broker.test", "execution", "unit-test-token", client=http))
        durability = TemporalDurability.from_agent(agent)
        assert durability is not None
        # Registration is persisted in histories. An SDK upgrade or capability
        # rename must deliberately account for this workflow's replay contract.
        assert {activity._Definition.must_from_callable(fn).name for fn in durability.temporal_activities} == {
            "agent__moyai_guest__capability__moyai_guest_authority__finish_helper",
            "agent__moyai_guest__capability__moyai_guest_authority__helper",
            "agent__moyai_guest__model_cancel_suspended_response",
            "agent__moyai_guest__model_compact_messages",
            "agent__moyai_guest__model_request",
            "agent__moyai_guest__model_request_stream",
            "agent__moyai_guest__toolset__<agent>__call_tool",
            "agent__moyai_guest__toolset__<agent>__validate_args",
            "agent__moyai_guest__toolset__sub_agents__call_tool",
            "agent__moyai_guest__toolset__sub_agents__validate_args",
        }
        configure_guest_agent(agent)
        GuestTurnWorkflow.__pydantic_ai_agents__ = [agent]
        async with await WorkflowEnvironment.start_local(plugins=[PydanticAIPlugin()]) as env:
            async with Worker(env.client, task_queue="guest-test", workflows=[GuestTurnWorkflow]):
                handle = await env.client.start_workflow(
                    GuestTurnWorkflow.run, GuestRunInput("root-model", "root", "Delegate this."),
                    id="guest-test", task_queue="guest-test", execution_timeout=timedelta(seconds=60),
                )
                assert await asyncio.wait_for(handle.result(), timeout=65) == "root-final"
            history = await handle.fetch_history()
            before_replay = calls.copy()
            await Replayer(
                workflows=[GuestTurnWorkflow], plugins=[PydanticAIPlugin()],
            ).replay_workflow(history)
            assert calls == before_replay
    assert calls == Counter({
        ("root-model", "model"): 1,
        ("root-model", "helper"): 1,
        ("child-model", "model"): 1,
        ("child-model", "helper-result"): 1,
        ("root-model", "next"): 1,
        ("root-final", "model"): 1,
    })


async def test_guest_sdk_advances_after_brokered_read_and_replays_without_a_second_read():
    from pydantic_ai.messages import ToolReturnPart

    actions = []
    def broker(request: httpx.Request) -> httpx.Response:
        operation, action = request.url.path.rsplit('/', 2)[-2:]
        actions.append((operation, action))
        if action == 'workspace-tool':
            assert request.content == b'{"tool_call_id":"file"}'
            body = {'result': TypeAdapter(ToolReturnPart).dump_json(ToolReturnPart(
                'read_file', 'one result', tool_call_id='file',
            )).decode()}
        elif action == 'next':
            body = {'id':'last','run_id':'root','kind':'model','name':'test'}
        elif action == 'model':
            parts = [ToolCallPart('read_file', {'path':'note.txt'}, 'file')] if operation == 'first' else [TextPart('done')]
            body = {'response': TypeAdapter(ModelResponse).dump_json(ModelResponse(
                parts=parts, metadata={'moyai_guest_operation':operation},
            )).decode()}
        else:
            raise AssertionError(action)
        return httpx.Response(200, json=body)

    async with httpx.AsyncClient(transport=httpx.MockTransport(broker)) as http:
        agent = make_guest_agent(GuestClient('https://broker.test', 'execution', 'test-only', client=http), profile="workspace-reads-v1")
        configure_guest_agent(agent)
        GuestTurnWorkflow.__pydantic_ai_agents__ = [agent]
        async with await WorkflowEnvironment.start_local(plugins=[PydanticAIPlugin()]) as env:
            async with Worker(env.client, task_queue='guest-read-test', workflows=[GuestTurnWorkflow]):
                handle = await env.client.start_workflow(GuestTurnWorkflow.run, GuestRunInput('first','root','Read','workspace-reads-v1'),
                                                         id='read-test', task_queue='guest-read-test', execution_timeout=timedelta(seconds=25))
                assert await asyncio.wait_for(handle.result(), timeout=30) == 'last'
            await Replayer(workflows=[GuestTurnWorkflow], plugins=[PydanticAIPlugin()]).replay_workflow(await handle.fetch_history())
    assert actions == [('first','model'),('first','workspace-tool'),('first','next'),('last','model')]

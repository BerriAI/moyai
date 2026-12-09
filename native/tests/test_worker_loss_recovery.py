"""Real Temporal server and workers; a silent first attempt stands in for a lost worker."""

from __future__ import annotations

import asyncio
from collections import Counter
from dataclasses import replace
from datetime import timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from temporalio import activity, workflow
from temporalio.client import WorkflowFailureError
from temporalio.common import RetryPolicy
from temporalio.exceptions import ActivityError, ApplicationError, TimeoutError, TimeoutType
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Replayer, Worker

with workflow.unsafe.imports_passed_through():
    from pydantic_ai.exceptions import ModelHTTPError

    from moyai import worker_capacity
    from moyai.agent import MODEL_RETRY
    from moyai.contracts import RunScope
    from moyai.execution import ExecutionAuthority
    from moyai.inference_usage import INFERENCE_ACTIVITY
    from moyai.worker_capacity import WORKER_LOSS_RETRY_VERSION, ActivityCapacity, repeats_after_worker_loss

RENDER = "agent__moyai__capability__moyai_session_context__render_local"
GET_TOOLS = "agent__moyai__dynamic_toolset__moyai_connections__get_tools"
SHELL = "agent__moyai__toolset__shell__call_tool"
MODEL = "agent__moyai__model_request_stream"
SCOPE = RunScope(session_id="session", turn_id="turn", actor_id="actor", model="test")


@workflow.defn
class Operations:
    @workflow.run
    async def run(self, names: list[str]) -> list[int]:
        return [await workflow.execute_activity(
            name, SCOPE, result_type=int, task_queue="operations",
            start_to_close_timeout=timedelta(seconds=30), heartbeat_timeout=timedelta(seconds=1),
            retry_policy=(
                replace(MODEL_RETRY, initial_interval=timedelta(milliseconds=10)) if name == MODEL
                else RetryPolicy(maximum_attempts=1)
            ),
        ) for name in names]


def operation(name: str, calls: Counter[str], *, fails: bool | int = False, answered: bool = False):
    @activity.defn(name=name)
    async def run(scope: RunScope) -> int:
        calls[name] += 1
        if fails is True:
            raise RuntimeError("The operation failed.")
        if fails:
            INFERENCE_ACTIVITY.get().answered = answered
            raise ApplicationError("refused", {"saved": 1}, type="ModelHTTPError") from ModelHTTPError(fails, "test")
        if activity.info().attempt == 1:
            await asyncio.sleep(60)
        return activity.info().attempt
    return run


async def run(names: list[str], calls: Counter[str], *, fails: bool | int = False, answered: bool = False):
    interceptors = [ExecutionAuthority(SimpleNamespace(authorize_scope=AsyncMock())), ActivityCapacity()]
    async with await WorkflowEnvironment.start_local() as env:
        async with Worker(
            env.client, task_queue="turns", workflows=[Operations], interceptors=interceptors,
        ), Worker(
            env.client, task_queue="operations", interceptors=interceptors,
            activities=[
                operation(name, calls, fails=fails, answered=answered) for name in (RENDER, GET_TOOLS, SHELL, MODEL)
            ],
        ):
            handle = await env.client.start_workflow(
                Operations.run, names, id="turn", task_queue="turns", execution_timeout=timedelta(seconds=40),
            )
            try:
                result = await asyncio.wait_for(handle.result(), timeout=45)
            except WorkflowFailureError as error:
                result = error.cause
        return result, await handle.fetch_history()


def markers(history) -> bool:
    return any(
        WORKER_LOSS_RETRY_VERSION.encode() in event.marker_recorded_event_attributes.SerializeToString()
        for event in history.events if event.HasField("marker_recorded_event_attributes")
    )


def test_only_repeatable_turn_operations_are_retried_after_worker_loss():
    read = SimpleNamespace(call=SimpleNamespace(method="stat"))
    write = SimpleNamespace(call=SimpleNamespace(method="run"))
    workspace = "agent__moyai__capability__workspace__call"
    assert all(repeats_after_worker_loss(name) for name in (
        RENDER, GET_TOOLS, "agent__moyai__toolset__shell__validate_args",
        "agent__moyai__capability__step_persistence__save_snapshot",
        "agent__moyai__capability__moyai_effects__reserve",
        "agent__moyai__capability__moyai_authority__check",
    ))
    assert repeats_after_worker_loss(workspace, [read])
    assert not any(repeats_after_worker_loss(name, args) for name, args in (
        (SHELL, ()), ("agent__moyai__toolset__planning__call_tool", ()),
        ("agent__moyai__model_request_stream", ()), (workspace, [write]), (workspace, ()),
        ("agent__moyai__capability__moyai_bot_slack_messages__send", ()),
        ("agent__moyai__capability__memory__write_memory", ()),
        ("agent__moyai__capability__moyai_interactive_delegation__start", ()),
        ("agent__moyai_responsibility__capability__step_persistence__save_snapshot", ()),
        ("moyai_harness_turn_v1", ()), ("moyai_save_answer_v1", ()),
    ))


async def test_operations_on_a_lost_worker_resume_and_recorded_histories_replay(monkeypatch):
    calls: Counter[str] = Counter()
    result, history = await run([RENDER, GET_TOOLS], calls)
    assert result == [2, 2]
    assert calls == {RENDER: 2, GET_TOOLS: 2}
    assert markers(history)
    await Replayer(workflows=[Operations], interceptors=[ActivityCapacity()]).replay_workflow(history)

    with monkeypatch.context() as before:
        before.setattr(worker_capacity, "repeats_after_worker_loss", lambda *_: False)
        failure, recorded = await run([RENDER], Counter())
    assert isinstance(failure, ActivityError) and not markers(recorded)
    await Replayer(workflows=[Operations], interceptors=[ActivityCapacity()]).replay_workflow(recorded)


@pytest.mark.parametrize(("name", "fails"), [(SHELL, False), (RENDER, True)])
async def test_tool_calls_and_ordinary_failures_keep_one_attempt(name, fails):
    calls: Counter[str] = Counter()
    failure, _ = await run([name], calls, fails=fails)
    assert calls == {name: 1}
    assert isinstance(failure, ActivityError)
    if fails:
        assert isinstance(failure.cause, ApplicationError)
        assert (failure.cause.type, failure.cause.non_retryable) == ("RuntimeError", True)
    else:
        assert isinstance(failure.cause, TimeoutError) and failure.cause.type == TimeoutType.HEARTBEAT


@pytest.mark.parametrize(("status", "answered", "attempts"), [
    (400, False, 3), (502, True, 3), (502, False, MODEL_RETRY.maximum_attempts),
])
async def test_only_an_unreachable_broker_route_uses_the_longer_model_schedule(status, answered, attempts):
    calls: Counter[str] = Counter()
    failure, _ = await run([MODEL], calls, fails=status, answered=answered)
    assert calls == {MODEL: attempts}
    assert isinstance(failure, ActivityError) and isinstance(failure.cause, ApplicationError)
    assert (failure.cause.type, failure.cause.details[0]) == ("ModelHTTPError", {"saved": 1})


def test_model_retries_outlast_the_minute_a_lost_broker_replica_stays_routable():
    waits = [
        min(MODEL_RETRY.initial_interval * MODEL_RETRY.backoff_coefficient**retry, MODEL_RETRY.maximum_interval)
        for retry in range(MODEL_RETRY.maximum_attempts - 1)
    ]
    assert sum(waits, timedelta()) >= timedelta(seconds=60)

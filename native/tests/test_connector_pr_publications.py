"""Current adapter/SQL regressions with a controlled provider, not live E2E."""

import asyncio
import json
from dataclasses import replace
from types import SimpleNamespace

import httpx
import pytest
from app.connector_errors import ConnectorError
from pydantic_ai import RunContext, RunUsage
from pydantic_ai.durable_exec.temporal import PydanticAIPlugin
from pydantic_ai.exceptions import ToolFailed
from pydantic_ai.messages import ToolCallPart, ToolReturn, ToolReturnPart
from pydantic_ai.models.function import DeltaToolCall
from pydantic_ai.toolsets import FunctionToolset
from sqlalchemy import select
from temporalio import activity, workflow
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Replayer
from test_temporal_capacity import routed_marker

from moyai.connection_availability import AvailableConnectionToolset, DiscoveryBudget
from moyai.connections import SERVICES
from moyai.connector_effects import CONNECTOR_OUTCOME, record_connector_result
from moyai.contracts import EffectResolution, NewMessage, NewSession
from moyai.effect_reconciliation import EffectReconciliation, receipt_version
from moyai.effects import EffectReceipts, effect_id
from moyai.models import Connection, Effect, Turn, new_id
from moyai.pr_publications import PRPublication
from moyai.storage import encrypted_converter
from moyai.worker import make_worker
from moyai.worker_capacity import ActivityCapacity
from moyai.workflow import TurnWorkflow


@pytest.fixture
async def publication(runtime, actor):
    connection = Connection(
        id=new_id(), owner_id=actor.id, kind="github", name="Controlled publication",
        credential=runtime.security.seal("fixture-only"), read_only=False,
        policy=json.dumps({"require_approval": False}),
    )
    async with runtime.database.sessions.begin() as db:
        db.add(connection)
    session = await runtime.database.create_session(actor, NewSession(visibility="private"))
    turn = await runtime.admission.submit(actor, session.id, NewMessage(
        prompt="Create an isolated PR.", request_key="publication", connections=[connection.id],
    ))
    await runtime.database.claim_next()
    prepared = await runtime.admission.prepare(turn.id)
    scope = replace(prepared.scope, connector_effects=True)
    ctx = RunContext(
        deps=scope, run_id=turn.id, tool_call_id="create", model=runtime.models["test"], usage=RunUsage(),
    )
    prefix = f"github_{connection.id[:8]}"
    name, args = f"{prefix}_create_pull_request", {"owner": "example", "repo": "synthetic"}
    case = SimpleNamespace(
        runtime=runtime, actor=actor, connection=connection, scope=scope, ctx=ctx,
        name=name, args=args, calls=[], error=None, hold=False, hook=False,
        entered=asyncio.Event(), release=asyncio.Event(),
        result={"id": 901, "number": 9, "html_url": "https://github.com/example/synthetic/pull/9"},
    )
    provider = FunctionToolset()

    @provider.tool_plain(name=name, metadata={"annotations": {"readOnlyHint": False}})
    async def create(owner: str, repo: str):
        case.calls.append((owner, repo))
        case.entered.set()
        if case.hold:
            await case.release.wait()
        if case.error is not None:
            raise case.error
        if case.hook:
            # The real MCP completion hook also records before inner teardown.
            await record_connector_result(case.result)
        return case.result

    async def authorize():
        await runtime.database.authorize_scope(scope)

    case.tool = (await provider.get_tools(ctx))[name]
    case.call = ToolCallPart(name, args, tool_call_id=ctx.tool_call_id)
    case.identity = effect_id(ctx, case.call)
    case.receipts = EffectReceipts(runtime.database)
    await case.receipts.before_tool_execute(ctx, call=case.call, tool_def=case.tool.tool_def, args=args)
    case.adapter = AvailableConnectionToolset(
        provider, connection.id, prefix, authorize, DiscoveryBudget(), database=runtime.database,
    )
    return case


async def dispatch(case):
    return await case.adapter.call_tool(case.name, case.args, case.ctx, case.tool)


async def rows(case):
    async with case.runtime.database.sessions() as db:
        effect = await db.get(Effect, case.identity)
        publications = list(await db.scalars(select(PRPublication)))
    return effect, publications


@pytest.mark.parametrize("wrapped", [False, True])
async def test_host_confirmation_projects_creation_once_without_repeating_provider(publication, wrapped, monkeypatch):
    from moyai import pr_publications

    case = publication
    project, projections = pr_publications.persist_publication, []

    async def observed(*args):
        projections.append(True)
        assert (await rows(case))[0].state == "confirmed"
        await project(*args)

    monkeypatch.setattr(pr_publications, "persist_publication", observed)
    if wrapped:
        case.result = ToolReturn(case.result, metadata={"provider_reference": "one"})
    case.hook = True
    result = await dispatch(case)
    assert result.metadata[CONNECTOR_OUTCOME]["effect_id"] == case.identity
    await case.receipts.after_tool_execute(
        case.ctx, call=case.call, tool_def=case.tool.tool_def, args=case.args, result=result,
    )
    effect, publications = await rows(case)
    assert effect.state == "confirmed" and effect.reconciliation_required is True
    assert len(publications) == 1
    receipt = publications[0]
    assert receipt.id == effect.id and receipt.created_at == effect.settled_at
    assert (receipt.actor_id, receipt.session_id, receipt.turn_id, receipt.model) == (
        case.scope.actor_id, case.scope.session_id, case.scope.turn_id, case.scope.model,
    )
    assert receipt.connection_id == case.connection.id and receipt.number == 9
    with pytest.raises(ToolFailed, match="already dispatched or settled"):
        await dispatch(case)
    assert case.calls == [("example", "synthetic")]
    assert projections == [True]  # Provider hook plus adapter completion is one projection.
    assert len((await rows(case))[1]) == 1


async def test_late_creation_after_stop_and_review_retains_original_attribution(publication):
    case = publication
    case.hold = True
    task = asyncio.create_task(dispatch(case))
    try:
        await asyncio.wait_for(case.entered.wait(), 5)
        await case.runtime.database.stop(case.actor, case.scope.session_id)
        await case.runtime.database.stopped(case.scope.turn_id)
        effect, publications = await rows(case)
        assert publications == []
        await EffectReconciliation(case.runtime.database).resolve(case.actor, effect.id, EffectResolution(
            outcome="not_executed", evidence="No PR was visible during review.",
            receipt_version=receipt_version(effect),
        ))
    finally:
        case.release.set()
    with pytest.raises(PermissionError):
        await task  # Stop still prevents release of the result to the agent.
    effect, publications = await rows(case)
    evidence = json.loads(case.runtime.security.unseal(effect.resolution))
    assert effect.state == "confirmed" and evidence["review"]["outcome"] == "not_executed"
    assert len(publications) == 1 and publications[0].turn_id == case.scope.turn_id
    assert publications[0].actor_id == case.actor.id and publications[0].created_at == effect.settled_at
    async with case.runtime.database.sessions() as db:
        assert (await db.get(Turn, case.scope.turn_id)).status == "stopped"
    assert case.calls == [("example", "synthetic")]


@pytest.mark.parametrize("error", [
    httpx.ReadTimeout("Controlled provider timeout"),
    ConnectorError("Controlled rejection", origin="provider", dispatched=False, rejected=True),
])
async def test_provider_failure_creates_no_publication_and_never_retries(publication, error):
    case = publication
    case.error = error
    with pytest.raises(ToolFailed):
        await dispatch(case)
    effect, publications = await rows(case)
    assert effect.state == ("pending" if isinstance(error, httpx.ReadTimeout) else "not_dispatched")
    assert publications == [] and case.calls == [("example", "synthetic")]
    with pytest.raises(ToolFailed, match="already dispatched or settled"):
        await dispatch(case)
    assert case.calls == [("example", "synthetic")]


async def test_projection_failure_cannot_fail_or_repeat_the_confirmed_provider_action(publication, monkeypatch):
    from moyai import pr_publications

    case, projections = publication, []

    async def unavailable(*args):
        projections.append(True)
        assert (await rows(case))[0].state == "confirmed"
        raise OSError("Controlled analytics outage.")

    monkeypatch.setattr(pr_publications, "persist_publication", unavailable)
    result = await dispatch(case)
    assert result.return_value == case.result
    await case.receipts.after_tool_execute(
        case.ctx, call=case.call, tool_def=case.tool.tool_def, args=case.args, result=result,
    )
    effect, publications = await rows(case)
    assert effect.state == "confirmed" and publications == []
    with pytest.raises(ToolFailed, match="already dispatched or settled"):
        await dispatch(case)
    assert case.calls == [("example", "synthetic")] and projections == [True]


@pytest.mark.parametrize("result", [
    {"error": "Provider reported no PR."},
    {"id": 901, "number": 9, "html_url": "https://github.com/another/repository/pull/9"},
    {"id": 901, "number": 10, "html_url": "https://github.com/example/synthetic/pull/9"},
])
async def test_unverified_creation_payload_cannot_invent_publication(publication, result):
    case = publication
    case.result = result
    await dispatch(case)
    effect, publications = await rows(case)
    assert effect.state == "confirmed" and publications == []
    assert case.calls == [("example", "synthetic")]


@pytest.mark.parametrize("legacy", [False, True])
async def test_actual_catalog_creation_projects_once_and_replays_both_connector_eras(
    runtime, actor, monkeypatch, legacy,
):
    calls, replaying = [], False

    class Provider:
        def __init__(self, **kwargs):
            assert activity.in_activity() and not replaying

        def get_toolset(self):
            tools = FunctionToolset()

            @tools.tool_plain(metadata={"annotations": {"readOnlyHint": False}})
            async def create_pull_request(owner: str, repo: str):
                assert activity.in_activity() and not replaying
                calls.append((owner, repo))
                return {"id": 901, "number": 9, "html_url": f"https://github.com/{owner}/{repo}/pull/9"}

            return tools

    monkeypatch.setitem(SERVICES, "github", Provider)
    connection = Connection(
        id=new_id(), owner_id=actor.id, kind="github", name="Controlled SDK publication",
        credential=runtime.security.seal("fixture-only"), read_only=False,
        policy=json.dumps({"require_approval": False}),
    )
    async with runtime.database.sessions.begin() as db:
        db.add(connection)
    name = f"github_{connection.id[:8]}_create_pull_request"

    async def stream(messages, info):
        returned = [
            part for message in messages for part in message.parts
            if isinstance(part, ToolReturnPart) and part.tool_name == name
        ]
        if returned:
            assert returned[-1].outcome == "success"
            yield "The isolated PR was created."
        elif name not in {tool.name for tool in info.function_tools}:
            yield {0: DeltaToolCall(
                name="search_tools", json_args=json.dumps({"queries": [name]}), tool_call_id="discover",
            )}
        else:
            yield {0: DeltaToolCall(
                name=name, json_args=json.dumps({"owner": "example", "repo": "synthetic"}), tool_call_id="create",
            )}

    runtime.models["test"].stream_function = stream
    session = await runtime.database.create_session(actor, NewSession(visibility="private"))
    turn = await runtime.admission.submit(actor, session.id, NewMessage(
        prompt="Create the isolated PR.", request_key="catalog-publication", connections=[connection.id],
    ))
    await runtime.database.claim_next()
    converter = encrypted_converter(runtime.security, runtime.objects)
    original_patched = workflow.patched
    async with await WorkflowEnvironment.start_local(
        plugins=[PydanticAIPlugin()], data_converter=converter,
    ) as environment:
        runtime.client = environment.client
        with monkeypatch.context() as historical:
            if legacy:
                historical.setattr(workflow, "patched", lambda key: (
                    False if key == "moyai-connector-effects-v1" else original_patched(key)
                ))
            async with make_worker(runtime):
                handle = await runtime.client.start_workflow(
                    TurnWorkflow.run, turn.id, id=turn.workflow_id, task_queue=runtime.settings.temporal_queue,
                )
                assert (await asyncio.wait_for(handle.result(), 60))["status"] == "completed"
                history = await handle.fetch_history()
        assert routed_marker(history, "moyai-connector-effects-v1") is (not legacy)
        activities = [
            event.activity_task_scheduled_event_attributes.activity_type.name
            for event in history.events if event.HasField("activity_task_scheduled_event_attributes")
        ]
        assert activities.count("agent__moyai__capability__moyai_effects__confirm") == int(legacy)
        assert activities.count("agent__moyai__capability__moyai_effects__record_pr_publication") == int(legacy)
        replaying = True
        await Replayer(
            interceptors=[ActivityCapacity()], workflows=[TurnWorkflow],
            plugins=[PydanticAIPlugin()], data_converter=converter,
        ).replay_workflow(history)
    assert calls == [("example", "synthetic")]
    async with runtime.database.sessions() as db:
        effect, = list(await db.scalars(select(Effect)))
        receipt, = list(await db.scalars(select(PRPublication)))
    assert effect.state == "confirmed" and receipt.id == effect.id
    assert (receipt.turn_id, receipt.actor_id) == (turn.id, actor.id)

"""Host synchronization uses real authorization/persistence; provider fixtures are supplemental."""

from __future__ import annotations

import asyncio
import json
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from app.connector_errors import ConnectorError
from pydantic_ai import Conversation, ConversationTypeAdapter
from pydantic_ai.messages import ModelRequest, ModelResponse, TextPart, ToolReturnPart
from sqlalchemy import select, update
from test_personal_dot import observer

from moyai import dot_sync
from moyai.connection_policy import ConnectionPolicy
from moyai.contracts import NewMessage
from moyai.dot_contracts import DotJudgment, DotResearch
from moyai.dot_discovery import account_key
from moyai.dot_models import DotAttentionTurn, DotDiscoveryTurn, DotItem, DotNotification
from moyai.dot_status import read
from moyai.models import Connection, Session, Turn
from moyai.oauth_models import OAuthCredential

EMPTY = ConversationTypeAdapter.dump_json(Conversation()).decode()
QUIET = DotJudgment(items=[], notify_observation=None, message="").model_dump_json()


@pytest.fixture
def google(monkeypatch):
    probe = AsyncMock(return_value={
        "status": "full_sync_required", "scan_start_history_id": "100", "checkpoint_history_id": None,
    })
    recent = AsyncMock(return_value={
        "messages": [{"id": "abc123", "revision": "99", "text": "The weekly newsletter."}],
        "complete": True, "older_messages_available": True,
    })
    monkeypatch.setattr(dot_sync, "access_token", AsyncMock(return_value="synthetic"))
    monkeypatch.setattr(dot_sync.gmail_sync, "probe", probe)
    monkeypatch.setattr(dot_sync.gmail_sync, "read_recent", recent)
    return probe, recent


async def gmail_observer(runtime, actor):
    async with runtime.database.sessions.begin() as db:
        account = Connection(
            owner_id=actor.id, kind="gmail", name="Test inbox", credential=runtime.security.seal(""),
            read_only=True, enabled=True, shared=False,
            policy=ConnectionPolicy(
                oauth=True, oauth_account="test-account", allowed_tools=["search", "message"],
            ).model_dump_json(),
        )
        db.add(account)
        await db.flush()
        db.add(OAuthCredential(connection_id=account.id, encrypted=runtime.security.seal({}), revision=1))
    return await observer(runtime, actor, connection=account, discovery=True)


async def finish(runtime, prepared, *, complete=True):
    await runtime.database.dots.discovery.judgment_input(
        prepared.scope, DotResearch(coverage="complete" if complete else "partial", observations=[]).model_dump_json(),
        EMPTY,
    )
    assert await runtime.database.save_result(
        prepared.scope, conversation=EMPTY, output=QUIET, workspace=None, usage={"requests": 1},
    )
    await runtime.database.settle(prepared.scope.turn_id)


async def seeded(runtime, actor, google, *, complete=True):
    destination, connection, automation, prepared = await gmail_observer(runtime, actor)
    first = await dot_sync.prepare(runtime.database, prepared.scope)
    assert not first.skip and "weekly newsletter" in first.prompt
    await finish(runtime, prepared, complete=complete)
    google[0].return_value = {
        "status": "unchanged", "checkpoint_history_id": "100", "scan_start_history_id": None,
    }
    return destination, connection, automation, prepared


async def later(runtime, actor, setup):
    return (await observer(runtime, actor, *setup[:3], discovery=True))[3]


async def test_completed_bounded_scan_allows_zero_model_settlement_and_status(runtime, actor, google):
    setup = await seeded(runtime, actor, google)
    prepared = await later(runtime, actor, setup)
    result = await dot_sync.prepare(runtime.database, prepared.scope)
    assert result.skip
    assert google[0].call_args.kwargs["cursor"].history_id == "100"
    assert google[1].await_count == 1
    # Activity redelivery reads the same immutable plan, without another provider call.
    assert await dot_sync.prepare(runtime.database, prepared.scope) == result
    assert google[0].await_count == 2
    assert await runtime.database.save_result(
        prepared.scope, conversation=EMPTY, output=QUIET, workspace=None, usage={},
    )
    await runtime.database.settle(prepared.scope.turn_id)
    async with runtime.database.sessions() as db:
        assert (await db.get(Turn, prepared.scope.turn_id)).status == "completed"
        assert (await db.get(DotAttentionTurn, prepared.scope.turn_id)).outcome == "unchanged"
        assert await db.scalar(select(DotNotification)) is None
    activity = await read(runtime.database, actor, None)
    assert activity.checks[0].accounts[0].read_status == "unchanged"
    assert "No model ran" in activity.checks[0].explanation
    assert activity.checks[0].coverage == "unknown"
    # Repeated skips preserve the original processed-at time.
    third = await later(runtime, actor, setup)
    assert (await dot_sync.prepare(runtime.database, third.scope)).skip


@pytest.mark.parametrize("reason", ["partial_model", "incomplete_provider", "expired", "new_chat", "pending", "failed"])
async def test_ineligible_baseline_forces_research(runtime, actor, google, reason):
    if reason == "incomplete_provider":
        google[1].return_value["complete"] = False
    setup = await seeded(runtime, actor, google, complete=reason != "partial_model")
    async with runtime.database.sessions.begin() as db:
        if reason == "expired":
            occurrence = await db.get(DotDiscoveryTurn, setup[3].scope.turn_id)
            plan = dot_sync.unpack(runtime.database, occurrence)
            for account in plan.accounts.values():
                account.baseline_at = (datetime.now(UTC) - timedelta(hours=4)).isoformat()
            occurrence.sync_probe = runtime.security.seal(plan.model_dump_json())
        elif reason == "new_chat":
            await runtime.database.admission.submit(
                actor, setup[0], NewMessage(prompt="New priorities.", request_key="priority-change"), db=db,
            )
        elif reason == "pending":
            db.add(DotItem(
                id="a" * 64, owner_id=actor.id, connection_id=setup[1].id,
                account_key=account_key(setup[3].scope.grants[0]), source_key="b" * 64,
                source_version=runtime.security.seal("v1"), content=runtime.security.seal({
                    "title": "Follow up", "summary": "Follow up later.", "evidence": [{
                        "connection_id": setup[1].id, "source": "abc123", "source_version": "99", "quote": "newsletter",
                    }],
                }), state="snoozed",
                snoozed_until=(datetime.now(UTC) + timedelta(hours=2)).isoformat(),
            ))
        elif reason == "failed":
            (await db.get(Turn, setup[3].scope.turn_id)).status = "failed"
    prepared = await later(runtime, actor, setup)
    assert not (await dot_sync.prepare(runtime.database, prepared.scope)).skip
    assert google[0].call_args_list[1].kwargs["cursor"] is None
    assert google[1].await_count == 2


async def test_failed_judgment_does_not_promote_candidate(runtime, actor, google):
    setup = await gmail_observer(runtime, actor)
    await dot_sync.prepare(runtime.database, setup[3].scope)
    await runtime.database.fail(setup[3].scope.turn_id, "synthetic judgment failure")
    next_turn = await later(runtime, actor, setup)
    await dot_sync.prepare(runtime.database, next_turn.scope)
    assert google[0].call_args.kwargs["cursor"] is None


async def test_failed_tool_discovery_cannot_promote_complete_host_input(runtime, actor, google):
    setup = await gmail_observer(runtime, actor)
    scope = setup[3].scope
    await dot_sync.prepare(runtime.database, scope)
    conversation = ConversationTypeAdapter.dump_json(Conversation(messages=[
        ModelRequest(parts=[ToolReturnPart(
            tool_name="search_tools", tool_call_id="discovery", content="Discovery failed.", outcome="failed",
        )]),
    ])).decode()
    snapshot = await runtime.database.dots.discovery.judgment_input(
        scope, DotResearch(coverage="complete", observations=[]).model_dump_json(), conversation,
    )
    assert json.loads(snapshot)["research_complete"] is False
    assert json.loads(snapshot)["research"]["coverage"] == "partial"
    assert await runtime.database.save_result(
        scope, conversation=conversation, output=QUIET, workspace=None, usage={"requests": 1},
    )
    await runtime.database.settle(scope.turn_id)
    again = await later(runtime, actor, setup)
    await dot_sync.prepare(runtime.database, again.scope)
    assert google[0].call_args.kwargs["cursor"] is None


async def test_large_host_input_is_bounded_and_cannot_establish_checkpoint(runtime, actor, google):
    google[1].return_value["messages"] = [
        {"id": f"abc{i}", "revision": "99", "text": "x" * 2000, "subject": "y" * 2000}
        for i in range(10)
    ]
    setup = await gmail_observer(runtime, actor)
    result = await dot_sync.prepare(runtime.database, setup[3].scope)
    assert len(json.dumps(result.records)) < 17000
    assert 0 < len(result.records[setup[1].id]) < 10
    await finish(runtime, setup[3])
    again = await later(runtime, actor, setup)
    await dot_sync.prepare(runtime.database, again.scope)
    assert google[0].call_args.kwargs["cursor"] is None


async def test_history_change_reads_before_candidate_can_be_reused(runtime, actor, google):
    setup = await seeded(runtime, actor, google)
    google[0].return_value = {
        "status": "changed", "checkpoint_history_id": "200", "scan_start_history_id": None,
    }
    prepared = await later(runtime, actor, setup)
    assert not (await dot_sync.prepare(runtime.database, prepared.scope)).skip
    assert google[1].await_count == 2
    await runtime.database.fail(prepared.scope.turn_id, "processing failed")
    again = await later(runtime, actor, setup)
    await dot_sync.prepare(runtime.database, again.scope)
    assert google[0].call_args.kwargs["cursor"].history_id == "100"


async def test_provider_failure_falls_back_without_secret_or_clean_checkpoint(runtime, actor, google):
    setup = await seeded(runtime, actor, google)
    google[0].side_effect = ConnectorError("secret-provider-value", code="provider_error")
    prepared = await later(runtime, actor, setup)
    result = await dot_sync.prepare(runtime.database, prepared.scope)
    assert not result.skip and "unavailable" in result.prompt and "secret-provider-value" not in result.prompt
    await finish(runtime, prepared)
    again = await later(runtime, actor, setup)
    google[0].side_effect = None
    await dot_sync.prepare(runtime.database, again.scope)
    # The failure contributed no checkpoint; only the older accepted baseline
    # may be rechecked against the provider's complete history.
    assert google[0].call_args.kwargs["cursor"].history_id == "100"


async def test_host_evidence_is_validated_from_saved_plan_not_model_claims(runtime, actor, google, monkeypatch):
    setup = await gmail_observer(runtime, actor)
    prepared = setup[3]
    await dot_sync.prepare(runtime.database, prepared.scope)
    report = {
        "coverage": "complete", "observations": [{
            "title": "Newsletter", "summary": "Weekly newsletter arrived.",
            "evidence": [{"connection_id": setup[1].id, "source": "abc123", "source_version": "99",
                          "quote": "weekly newsletter"}],
        }],
    }
    forged = json.loads(json.dumps(report))
    forged["observations"][0]["evidence"][0]["source"] = "forged"
    prepared.scope.discovery_records = {
        setup[1].id: [{"id": "forged", "revision": "99", "text": "weekly newsletter"}],
    }
    with pytest.raises(ValueError, match="structured provider record"):
        await runtime.database.dots.discovery.judgment_input(prepared.scope, json.dumps(forged), EMPTY)
    payload = await runtime.database.dots.discovery.judgment_input(prepared.scope, json.dumps(report), EMPTY)
    assert "abc123" in payload
    # Exercise the SDK output validator too; a direct judgment-input call alone
    # would miss rejection of observations grounded only in the host prefetch.
    plan = await dot_sync.prepare(runtime.database, prepared.scope)
    prepared.scope.discovery_records = plan.records
    runtime.models["test"].function = lambda *_: ModelResponse(parts=[TextPart(json.dumps(report))])
    # Only output validation is under test here; provider dispatch and authority
    # are exercised separately through the host service and real Temporal tests.
    from pydantic_ai.capabilities import Toolset
    from pydantic_ai.toolsets import FunctionToolset

    from moyai import dot_discovery_agent
    monkeypatch.setattr(
        dot_discovery_agent, "connection_tools", lambda *_, **__: Toolset(FunctionToolset(id="empty-provider")),
    )
    researcher, _, _ = dot_discovery_agent.make_discovery_agents(runtime.database, runtime.models)
    result = await researcher.run(plan.prompt, deps=prepared.scope, model=runtime.models["test"])
    assert result.output.observations[0].evidence[0].source == "abc123"


async def test_stop_during_provider_read_does_not_save_probe(runtime, actor, google):
    setup = await gmail_observer(runtime, actor)
    prepared = setup[3]
    async def stopped(*args, **kwargs):
        async with runtime.database.sessions.begin() as db:
            await db.execute(update(Session).where(Session.id == prepared.scope.session_id).values(status="stopped"))
        return {"status": "full_sync_required", "scan_start_history_id": "100", "checkpoint_history_id": None}
    google[0].side_effect = stopped
    with pytest.raises(PermissionError):
        await dot_sync.prepare(runtime.database, prepared.scope)
    async with runtime.database.sessions() as db:
        assert (await db.get(DotDiscoveryTurn, prepared.scope.turn_id)).sync_probe is None
    assert google[1].await_count == 0


async def test_replaced_account_cannot_reuse_previous_account_checkpoint(runtime, actor, google):
    setup = await seeded(runtime, actor, google)
    async with runtime.database.sessions.begin() as db:
        account = await db.get(Connection, setup[1].id)
        policy = ConnectionPolicy.model_validate_json(account.policy)
        policy.oauth_account = "replacement-account"
        account.policy = policy.model_dump_json()
        account.revision += 1
    prepared = await later(runtime, actor, setup)
    assert not (await dot_sync.prepare(runtime.database, prepared.scope)).skip
    assert google[0].call_args.kwargs["cursor"] is None


async def test_priority_change_after_probe_cannot_publish_unchanged(runtime, actor, google):
    setup = await seeded(runtime, actor, google)
    prepared = await later(runtime, actor, setup)
    assert (await dot_sync.prepare(runtime.database, prepared.scope)).skip
    await runtime.database.admission.submit(
        actor, setup[0], NewMessage(prompt="New priority", request_key="priority-change"),
    )
    with pytest.raises(PermissionError, match="stale"):
        await runtime.database.save_result(prepared.scope, conversation=EMPTY, output=QUIET, workspace=None, usage={})
    async with runtime.database.sessions() as db:
        assert (await db.get(Turn, prepared.scope.turn_id)).result_accepted is None


@pytest.mark.parametrize("stop", [False, True])
async def test_unchanged_workflow_settles_and_replays_without_model(runtime, actor, google, monkeypatch, stop):
    from pydantic_ai.durable_exec.temporal import PydanticAIPlugin
    from temporalio.testing import WorkflowEnvironment
    from temporalio.worker import Replayer

    from moyai.storage import encrypted_converter
    from moyai.worker import make_worker
    from moyai.worker_capacity import ActivityCapacity
    from moyai.workflow import TurnWorkflow

    setup = await seeded(runtime, actor, google)
    prepared = await later(runtime, actor, setup)
    def no_model(*_):
        pytest.fail("An unchanged check must not invoke a model.")
    runtime.models["test"].function = no_model
    if stop:
        original = runtime.database.save_result
        async def stopped(scope, **kwargs):
            async with runtime.database.sessions.begin() as db:
                await db.execute(update(Session).where(Session.id == scope.session_id).values(status="stopped"))
            return await original(scope, **kwargs)
        monkeypatch.setattr(runtime.database, "save_result", stopped)
    async with await WorkflowEnvironment.start_local(
        plugins=[PydanticAIPlugin()], data_converter=encrypted_converter(runtime.security, runtime.objects),
    ) as environment:
        runtime.client = environment.client
        async with make_worker(runtime):
            handle = await runtime.client.start_workflow(
                TurnWorkflow.run, prepared.scope.turn_id, id=f"sync-test-{uuid4()}",
                task_queue=runtime.settings.temporal_queue,
            )
            assert (await asyncio.wait_for(handle.result(), 60))["status"] == ("stopped" if stop else "completed")
            await Replayer(
                workflows=[TurnWorkflow], plugins=[PydanticAIPlugin()],
                data_converter=encrypted_converter(runtime.security, runtime.objects),
                interceptors=[ActivityCapacity()],
            ).replay_workflow(await handle.fetch_history())

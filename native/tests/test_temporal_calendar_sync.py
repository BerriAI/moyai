"""Real Temporal gate/versioning tests; provider and model fixtures are supplemental."""

from __future__ import annotations

import asyncio
import json
from datetime import datetime, timedelta
from types import SimpleNamespace
from typing import cast
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from app.google_calendar_sync import CalendarSyncState
from pydantic_ai.durable_exec.temporal import PydanticAIPlugin
from pydantic_ai.messages import ModelResponse, TextPart
from sqlalchemy import update
from temporalio import activity, workflow
from temporalio.exceptions import ApplicationError
from temporalio.testing import ActivityEnvironment, WorkflowEnvironment
from temporalio.worker import Replayer
from test_dot_sync import finish
from test_dot_sync import google as google  # noqa: PLC0414 - shared provider fixture
from test_temporal_capacity import CapacityScenario, queued, routed_marker

from moyai import dot_calendar_sync, dot_sync
from moyai.activities import dot_sync_input, dot_sync_input_v2, dot_sync_input_v3, dot_sync_input_v4
from moyai.automations.product_automation_models import ProductAutomationBinding
from moyai.connection_policy import ConnectionPolicy
from moyai.contracts import NewMessage, NewSession
from moyai.database import grant_fingerprint
from moyai.dot_models import DotAttentionTurn, DotDiscoveryTurn
from moyai.models import Connection, Session, Turn
from moyai.oauth_models import OAuthCredential
from moyai.product_connections import ProductConnections
from moyai.runtime import configure
from moyai.storage import encrypted_converter
from moyai.worker import make_worker
from moyai.worker_capacity import ActivityCapacity
from moyai.workflow import (
    DOT_CALENDAR_SYNC_VERSION,
    DOT_CALENDAR_WATCH_VERSION,
    DOT_GMAIL_WATCH_VERSION,
    TurnWorkflow,
)


@pytest.fixture
def calendar_input(monkeypatch):
    async def read(token, *, identity, revision, stamp, old, reusable, authorize):
        await authorize()
        if reusable and old is not None:
            return old.model_copy(update={"state": "unchanged", "reason": "unchanged", "records": []})
        return dot_calendar_sync.CalendarInput(
            identity=identity, revision=revision, state="read", baseline_at=stamp, complete=True,
            checkpoint=dot_calendar_sync.CalendarCheckpoint(
                calendars={"calendar-1": {"id": "calendar-1", "timeZone": "UTC", "accessRole": "reader"}},
                cursors={"calendar-1": CalendarSyncState(
                    calendar_id="calendar-1", initial_time_min="2026-11-28T00:00:00+00:00",
                    sync_token="synthetic-cursor", reconciliation=None,
                )},
            ),
            records=[{"id": "calendar-window-record", "etag": "event-v1", "content": "Review meeting."}],
            next_check_at=(datetime.fromisoformat(stamp) + timedelta(hours=1)).isoformat(),
        )

    probe = AsyncMock(side_effect=read)
    monkeypatch.setattr(dot_calendar_sync, "prepare", probe)
    return probe


async def observer(runtime, actor, providers=(), *, previous=None):
    """Use the real admission/consent path for one or both selected Google accounts."""
    if previous is None:
        destination = await runtime.database.dots.open(actor)
        connections = []
        async with runtime.database.sessions.begin() as db:
            for kind in providers:
                reads = ["search", "message"] if kind == "gmail" else ["calendars", "events", "event"]
                connection = Connection(
                    owner_id=actor.id, kind=kind, name=f"Test {kind}", shared=False,
                    credential=runtime.security.seal(""), read_only=True, enabled=True,
                    policy=ConnectionPolicy(
                        oauth=True, oauth_account=f"test-{kind}", allowed_tools=reads,
                    ).model_dump_json(),
                )
                db.add(connection)
                await db.flush()
                db.add(OAuthCredential(
                    connection_id=connection.id, encrypted=runtime.security.seal({}), revision=1,
                ))
                connections.append(connection.id)
            binding = ProductAutomationBinding(
                id=uuid4().hex, owner_id=actor.id, authority_version="synthetic",
                source_revision=1, generation=1, state="active", definition_digest="a" * 64,
            )
            db.add(binding)
            identity = binding.id
    else:
        destination, connections, identity, _ = previous
    async with runtime.database.sessions.begin() as db:
        grants = await runtime.database.dots.grants(db, actor.id, connections)
        session = await runtime.database.create_session(actor, NewSession(visibility="private"), db=db)
        session.surface = "automation"
        turn = await runtime.admission.submit(
            actor, session.id,
            NewMessage(prompt="Check selected accounts.", request_key=uuid4().hex, connections=connections),
            db=db, automation_generated=True,
        )
        await runtime.database.dots.bind_attention(
            db, turn, automation_id=identity, generation=1, destination=destination,
            grants_key=grant_fingerprint(grants), discovery=True,
        )
    await runtime.database.claim_batch(20)
    return destination, connections, identity, await runtime.admission.prepare(turn.id)


async def seeded(runtime, actor, providers, google):
    setup = await observer(runtime, actor, providers)
    await dot_sync.prepare(runtime.database, setup[3].scope, include_calendar=True)
    await finish(runtime, setup[3])
    google[0].return_value = {
        "status": "unchanged", "checkpoint_history_id": "100", "scan_start_history_id": None,
    }
    return setup


def sync_activities(history):
    return [
        event.activity_task_scheduled_event_attributes
        for event in history.events if event.HasField("activity_task_scheduled_event_attributes")
        and event.activity_task_scheduled_event_attributes.activity_type.name.startswith("moyai_dot_sync_input_")
    ]


def research_model(runtime):
    phases = []
    # Keep canonical schemas and SDK tool discovery; these scenarios consume
    # host inputs and never request another external read.
    service = SimpleNamespace(execution=SimpleNamespace(
        tool=AsyncMock(side_effect=AssertionError("Unexpected model-selected provider read.")),
    ))
    service.toolset = lambda scope, grant: ProductConnections._canonical_tools(
        cast(ProductConnections, service), scope, grant,
    )
    runtime.product_connections = service

    def respond(messages, info):
        assert activity.in_activity() and not workflow.in_workflow()
        schema = info.model_request_parameters.output_object.json_schema
        research = "observations" in schema["properties"]
        phases.append("research" if research else "judgment")
        return ModelResponse(parts=[TextPart(json.dumps(
            {"coverage": "complete", "observations": []} if research
            else {"items": [], "notify_observation": None, "message": ""},
        ))])

    runtime.models["test"].function = respond
    return phases


@pytest.mark.parametrize("providers", [("gmail",), ("google_calendar",), ("gmail", "google_calendar")])
@pytest.mark.parametrize("stop", [False, True])
async def test_unchanged_v4_google_cohort_settles_without_model_and_replays(
    runtime, actor, google, calendar_input, monkeypatch, providers, stop,
):
    setup = await seeded(runtime, actor, providers, google)
    prepared = (await observer(runtime, actor, previous=setup))[3]

    def no_model(*_):
        pytest.fail("An unchanged Google cohort must not invoke a model.")

    runtime.models["test"].function = no_model
    if stop:
        original = runtime.database.save_result

        async def stopped(scope, **kwargs):
            async with runtime.database.sessions.begin() as db:
                await db.execute(update(Session).where(Session.id == scope.session_id).values(status="stopped"))
            return await original(scope, **kwargs)

        monkeypatch.setattr(runtime.database, "save_result", stopped)
    converter = encrypted_converter(runtime.security, runtime.objects)
    async with await WorkflowEnvironment.start_local(
        plugins=[PydanticAIPlugin()], data_converter=converter,
    ) as environment:
        runtime.client = environment.client
        async with make_worker(runtime):
            handle = await runtime.client.start_workflow(
                TurnWorkflow.run, prepared.scope.turn_id, id=f"calendar-sync-{uuid4()}",
                task_queue=runtime.settings.temporal_queue,
            )
            assert (await asyncio.wait_for(handle.result(), 30))["status"] == ("stopped" if stop else "completed")
            history = await handle.fetch_history()
        scheduled = sync_activities(history)
        assert len(scheduled) == 1 and scheduled[0].activity_type.name == "moyai_dot_sync_input_v4"
        assert scheduled[0].task_queue.name == runtime.settings.temporal_queue + "-tools"
        assert routed_marker(history, DOT_CALENDAR_SYNC_VERSION)
        assert routed_marker(history, DOT_CALENDAR_WATCH_VERSION)
        async with runtime.database.sessions() as db:
            turn = await db.get(Turn, prepared.scope.turn_id)
            assert turn.status == ("stopped" if stop else "completed")
            assert bool(turn.result_accepted) is not stop
            if not stop:
                assert (await db.get(DotAttentionTurn, turn.id)).outcome == "unchanged"
        calls = google[0].await_count, google[1].await_count, calendar_input.await_count
        await Replayer(
            workflows=[TurnWorkflow], plugins=[PydanticAIPlugin()], data_converter=converter,
            interceptors=[ActivityCapacity()],
        ).replay_workflow(history)
        assert (google[0].await_count, google[1].await_count, calendar_input.await_count) == calls


@pytest.mark.parametrize("reason", ["time_due", "incomplete", "unavailable"])
async def test_calendar_needing_research_prevents_mixed_cohort_model_skip(
    runtime, actor, google, calendar_input, reason,
):
    setup = await seeded(runtime, actor, ("gmail", "google_calendar"), google)
    prepared = (await observer(runtime, actor, previous=setup))[3]
    original = calendar_input.side_effect

    async def fresh(token, **kwargs):
        kwargs.update(old=None, reusable=False)
        result = await original(token, **kwargs)
        return result.model_copy(update={
            "state": "unavailable" if reason == "unavailable" else "read",
            "reason": "incomplete" if reason == "unavailable" else reason,
            "complete": reason == "time_due",
        })

    calendar_input.side_effect = fresh
    phases = research_model(runtime)
    converter = encrypted_converter(runtime.security, runtime.objects)
    async with await WorkflowEnvironment.start_local(
        plugins=[PydanticAIPlugin()], data_converter=converter,
    ) as environment:
        runtime.client = environment.client
        async with make_worker(runtime):
            handle = await runtime.client.start_workflow(
                TurnWorkflow.run, prepared.scope.turn_id, id=f"calendar-research-{uuid4()}",
                task_queue=runtime.settings.temporal_queue,
            )
            assert (await asyncio.wait_for(handle.result(), 30))["status"] == "completed"
            history = await handle.fetch_history()
        assert phases == ["research", "judgment"]
        async with runtime.database.sessions() as db:
            occurrence = await db.get(DotDiscoveryTurn, prepared.scope.turn_id)
            plan = dot_sync.unpack(runtime.database, occurrence)
            assert plan is not None and not plan.skip
            assert {value.state for value in plan.accounts.values()} == {
                "unchanged", "unavailable" if reason == "unavailable" else "read",
            }
            assert (await db.get(DotAttentionTurn, prepared.scope.turn_id)).outcome == (
                "quiet" if reason == "time_due" else "partial"
            )
        calls = google[0].await_count, calendar_input.await_count, len(phases)
        await Replayer(
            workflows=[TurnWorkflow], plugins=[PydanticAIPlugin()], data_converter=converter,
            interceptors=[ActivityCapacity()],
        ).replay_workflow(history)
        assert (google[0].await_count, calendar_input.await_count, len(phases)) == calls


async def test_blocked_calendar_v4_probe_leaves_chat_control_and_model_capacity(
    runtime, actor, google, calendar_input,
):
    scenario = CapacityScenario()
    scenario.install(runtime, default_capabilities=True)
    runtime.settings.temporal_worker_activities = 1
    runtime.settings.temporal_workflow_cache_size = 0
    fast = await queued(runtime, actor, "fast")  # Independent shared chat preserves private-context reuse.
    setup = await seeded(runtime, actor, ("gmail", "google_calendar"), google)
    prepared = (await observer(runtime, actor, previous=setup))[3]
    started, release = asyncio.Event(), asyncio.Event()
    original = calendar_input.side_effect

    async def blocked(*args, **kwargs):
        assert activity.info().activity_type == "moyai_dot_sync_input_v4"
        started.set()
        await release.wait()
        return await original(*args, **kwargs)

    calendar_input.side_effect = blocked
    converter = encrypted_converter(runtime.security, runtime.objects)
    async with await WorkflowEnvironment.start_local(
        plugins=[PydanticAIPlugin()], data_converter=converter,
    ) as environment:
        runtime.client = environment.client
        async with make_worker(runtime):
            handle = await runtime.client.start_workflow(
                TurnWorkflow.run, prepared.scope.turn_id, id=f"calendar-capacity-{uuid4()}",
                task_queue=runtime.settings.temporal_queue,
            )
            try:
                await asyncio.wait_for(started.wait(), 15)
                pending = await handle.fetch_history()
                assert sync_activities(pending)[0].task_queue.name == runtime.settings.temporal_queue + "-tools"
                fast_handle = await runtime.client.start_workflow(
                    TurnWorkflow.run, fast.id, id=fast.workflow_id, task_queue=runtime.settings.temporal_queue,
                )
                assert (await asyncio.wait_for(fast_handle.result(), 10))["status"] == "completed"
                assert not release.is_set()
                calls = scenario.model_calls, calendar_input.await_count
                await Replayer(
                    workflows=[TurnWorkflow], plugins=[PydanticAIPlugin()], data_converter=converter,
                    interceptors=[ActivityCapacity()],
                ).replay_workflow(pending)
                assert (scenario.model_calls, calendar_input.await_count) == calls
            finally:
                release.set()
            assert (await asyncio.wait_for(handle.result(), 15))["status"] == "completed"
            history = await handle.fetch_history()
        await Replayer(
            workflows=[TurnWorkflow], plugins=[PydanticAIPlugin()], data_converter=converter,
            interceptors=[ActivityCapacity()],
        ).replay_workflow(history)
        assert (scenario.model_calls, calendar_input.await_count) == calls


@pytest.mark.parametrize("mixed", [False, True])
@pytest.mark.parametrize("version", [1, 2, 3])
async def test_legacy_google_history_replays_pending_and_completed_without_watch_activity(
    runtime, actor, google, calendar_input, monkeypatch, mixed, version,
):
    providers = ("gmail", "google_calendar") if mixed else ("gmail",)
    setup = await seeded(runtime, actor, providers, google)
    prepared = (await observer(runtime, actor, previous=setup))[3]
    phases = research_model(runtime)
    calendar_input.reset_mock()
    started, release = asyncio.Event(), asyncio.Event()

    async def blocked_probe(*args, **kwargs):
        assert activity.info().activity_type == f"moyai_dot_sync_input_v{version}"
        started.set()
        await release.wait()
        return google[0].return_value

    google[0].side_effect = blocked_probe
    original_patched = workflow.patched
    converter = encrypted_converter(runtime.security, runtime.objects)
    async with await WorkflowEnvironment.start_local(
        plugins=[PydanticAIPlugin()], data_converter=converter,
    ) as environment:
        runtime.client = environment.client
        with monkeypatch.context() as prior:
            prior.setattr(workflow, "patched", lambda marker, **kwargs: (
                False if marker == DOT_GMAIL_WATCH_VERSION or (version < 3 and marker == DOT_CALENDAR_WATCH_VERSION) or (
                    version == 1 and marker == DOT_CALENDAR_SYNC_VERSION
                ) else original_patched(marker, **kwargs)
            ))
            async with make_worker(runtime):
                handle = await runtime.client.start_workflow(
                    TurnWorkflow.run, prepared.scope.turn_id, id=f"calendar-legacy-{uuid4()}",
                    task_queue=runtime.settings.temporal_queue,
                )
                try:
                    await asyncio.wait_for(started.wait(), 15)
                    pending = await handle.fetch_history()
                    with monkeypatch.context() as replay:
                        replay.setattr(workflow, "patched", original_patched)
                        await Replayer(
                            workflows=[TurnWorkflow], plugins=[PydanticAIPlugin()], data_converter=converter,
                            interceptors=[ActivityCapacity()],
                        ).replay_workflow(pending)
                    assert phases == [] and calendar_input.await_count == 0
                finally:
                    release.set()
                assert (await asyncio.wait_for(handle.result(), 30))["status"] == "completed"
                completed = await handle.fetch_history()
        for history in (pending, completed):
            assert routed_marker(history, DOT_CALENDAR_SYNC_VERSION) == (version >= 2)
            assert routed_marker(history, DOT_CALENDAR_WATCH_VERSION) == (version == 3)
            assert not routed_marker(history, DOT_GMAIL_WATCH_VERSION)
            assert [item.activity_type.name for item in sync_activities(history)] == [f"moyai_dot_sync_input_v{version}"]
        assert phases == (["research", "judgment"] if mixed and version == 1 else [])
        calendar_calls = int(mixed and version >= 2)
        assert calendar_input.await_count == calendar_calls
        calls = google[0].await_count, len(phases)
        await Replayer(
            workflows=[TurnWorkflow], plugins=[PydanticAIPlugin()], data_converter=converter,
            interceptors=[ActivityCapacity()],
        ).replay_workflow(completed)
        assert (google[0].await_count, len(phases)) == calls and calendar_input.await_count == calendar_calls


@pytest.mark.parametrize("operation,options", [
    (dot_sync_input, {}),
    (dot_sync_input_v2, {"include_calendar": True}),
    (dot_sync_input_v3, {"include_calendar": True, "include_calendar_watch": True}),
    (dot_sync_input_v4, {"include_calendar": True, "include_calendar_watch": True, "include_gmail_watch": True}),
])
@pytest.mark.parametrize("revoked", [False, True])
async def test_sync_activity_keeps_versioned_scope_heartbeat_and_permission_failure(
    runtime, active, monkeypatch, operation, options, revoked,
):
    configure(runtime)
    scope = active[2].scope
    heartbeats = []

    async def prepare(database, received, **kwargs):
        assert database is runtime.database and received is scope
        assert kwargs == options
        await asyncio.sleep(0)  # Let the owned heartbeat task report before this read settles.
        if revoked:
            raise PermissionError("Account access changed.")
        return dot_sync.SyncInput()

    monkeypatch.setattr(dot_sync, "prepare", prepare)
    environment = ActivityEnvironment()
    environment.on_heartbeat = lambda *details: heartbeats.extend(details)
    if revoked:
        with pytest.raises(ApplicationError) as caught:
            await environment.run(operation, scope)
        assert caught.value.type == "PermissionDenied" and caught.value.non_retryable
    else:
        assert await environment.run(operation, scope) == dot_sync.SyncInput()
    assert heartbeats == ["Reading the selected accounts."]

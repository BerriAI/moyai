"""Canonical PostgreSQL/Temporal hint admission; provider callbacks are out of scope."""

from __future__ import annotations

import asyncio
import hashlib
import json
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest
import pytest_asyncio
import test_google_attention as enrollment
import test_product_automation_events as event_fixtures
from pydantic_ai import Conversation, ConversationTypeAdapter
from pydantic_ai.messages import ModelRequest, ToolReturnPart
from sqlalchemy import func, select, text
from temporalio.testing import WorkflowEnvironment
from temporalio.worker import Replayer, Worker

from moyai.automations.product_automation_attention_events import PROVIDER
from moyai.automations.product_automation_events import DISPATCHED, PENDING
from moyai.automations.product_automation_models import ProductAutomationOccurrence as Occurrence
from moyai.automations.product_automations import (
    PRODUCT_AUTOMATION_ACTIVITIES,
    PRODUCT_AUTOMATION_WORKFLOWS,
    Mutation,
    Save,
)
from moyai.database import grant_fingerprint
from moyai.dot_contracts import DotJudgment, DotResearch
from moyai.dot_discovery import account_key
from moyai.dot_models import DotAttentionTurn, DotDiscoveryTurn
from moyai.models import Connection, Message, Session, Turn, User
from moyai.oauth_models import OAuthCredential
from moyai.storage import ObjectStore, encrypted_converter

pytestmark = enrollment.pytestmark
product_database = event_fixtures.product_database
admitted_product = enrollment.admitted_product
automations = enrollment.automations
canonical_connections = enrollment.canonical_connections
google = enrollment.google
events = event_fixtures.events


@pytest_asyncio.fixture
async def attention_events(google, events):
    ctx = google
    ctx.gmail = await enrollment.connect(ctx, "gmail")
    ctx.calendar = await enrollment.connect(ctx, "google_calendar")
    ctx.row, ctx.definition, _, _ = await enrollment.saved(ctx)
    await ctx.service.reconcile(ctx.row["id"])
    async with ctx.product.database.sessions() as db:
        ctx.account = (await ctx.product.database.dots.grants(
            db, ctx.product.user_id, [ctx.calendar["connection_id"]],
        ))[0]
    return ctx


async def deliver(ctx, **overrides):
    arguments = {
        "automation_id": ctx.row["id"], "connection_id": ctx.account.id,
        "connection_revision": ctx.account.revision, "account_key": account_key(ctx.account),
        **overrides,
    }
    async with ctx.product.database.sessions.begin() as db:
        await ctx.service._writer(db)
        return await ctx.events.accept_attention_hint(db, **arguments)


async def ready(ctx, occurrence=None):
    async with ctx.product.database.sessions.begin() as db:
        await ctx.service._writer(db)
        await db.execute(text(
            "UPDATE moyai.automation_events SET received_at=:stamp "
            "WHERE status IN ('native_pending','native_dispatched')"
            + (" AND occurrence=:key" if occurrence is not None else ""),
        ), {"stamp": (datetime.now(UTC) - timedelta(seconds=31)).isoformat(), "key": occurrence})


async def latest(ctx):
    return (await event_fixtures.pending(ctx))[-1]["occurrence"]


async def test_concurrent_hints_coalesce_without_extending_debounce(attention_events):
    ctx = attention_events
    statuses = await asyncio.gather(*(deliver(ctx) for _ in range(12)))
    assert statuses.count("accepted") == 1 and statuses.count("coalesced") == 11
    before = (await event_fixtures.pending(ctx))[0]
    assert before["status"] == PENDING
    assert await ctx.events.admit(before["occurrence"]) == {"status": "waiting"}
    async with ctx.product.database.sessions.begin() as db:
        await db.execute(text("UPDATE moyai.automation_events SET status=:status"), {"status": DISPATCHED})
    assert await deliver(ctx) == "coalesced"
    after = (await event_fixtures.pending(ctx))[0]
    assert after["received_at"] == before["received_at"] and after["context"] == before["context"]
    async with ctx.product.database.sessions() as db:
        assert await db.scalar(select(func.count()).select_from(Occurrence)) == 0


@pytest.mark.parametrize("provider", ["google_calendar", "gmail"])
async def test_hint_starts_with_changed_account_and_can_research_all_approved_accounts(attention_events, provider):
    ctx = attention_events
    if provider == "gmail":
        async with ctx.product.database.sessions() as db:
            ctx.account = (await ctx.product.database.dots.grants(
                db, ctx.product.user_id, [ctx.gmail["connection_id"]],
            ))[0]
    assert await deliver(ctx) == "accepted"
    key = await latest(ctx)
    await ready(ctx)
    first, duplicate = await asyncio.gather(ctx.events.admit(key), ctx.events.admit(key))
    assert first == duplicate and first["status"] == "admitted"
    async with ctx.product.database.sessions() as db:
        turn = await db.get(Turn, first["turn_id"])
        session = await db.get(Session, first["session_id"])
        attention = await db.get(DotAttentionTurn, turn.id)
        assert session.visibility == "private" and session.surface == "automation"
        assert session.id != ctx.definition["session_id"] and session.owner_id == ctx.product.user_id
        assert sorted(json.loads(turn.connections)) == sorted(ctx.definition["connection_ids"])
        assert attention.destination_session_id == ctx.definition["session_id"]
        grants = await ctx.product.database.dots.grants(db, ctx.product.user_id, ctx.definition["connection_ids"])
        assert attention.grants_key == grant_fingerprint(grants)
        assert await db.get(DotDiscoveryTurn, turn.id) is not None
        message = await db.scalar(select(Message).where(Message.turn_id == turn.id))
        assert ctx.product.database.security.unseal(message.content).decode() == ctx.definition["prompt"]
        assert await db.scalar(select(func.count()).select_from(Occurrence)) == 1
    await ctx.product.database.claim_batch(20)
    prepared = await ctx.product.database.admission.prepare(first["turn_id"])
    assert prepared.scope.discovery and prepared.scope.attention
    assert sorted(grant.id for grant in prepared.scope.grants) == sorted(ctx.definition["connection_ids"])
    assert prepared.scope.discovery_scan_accounts == [ctx.account.id]
    assert (await event_fixtures.pending(ctx))[0]["context"] == "{}"


async def test_different_accounts_keep_separate_pending_checks(attention_events):
    ctx = attention_events
    assert await deliver(ctx) == "accepted"
    async with ctx.product.database.sessions() as db:
        gmail = (await ctx.product.database.dots.grants(
            db, ctx.product.user_id, [ctx.gmail["connection_id"]],
        ))[0]
    assert await deliver(
        ctx, connection_id=gmail.id, connection_revision=gmail.revision, account_key=account_key(gmail),
    ) == "accepted"
    assert await deliver(ctx) == "coalesced"
    rows = await event_fixtures.pending(ctx)
    assert len(rows) == 2
    assert {json.loads(row["context"])["connection_id"] for row in rows} == {ctx.account.id, gmail.id}


async def test_combined_finding_tracks_supporting_versions_and_revoked_accounts(attention_events):
    ctx = attention_events
    notifications = []
    for version, reverse in (("email-one", False), ("email-one", True), ("email-two", False)):
        await deliver(ctx)
        key = await latest(ctx)
        await ready(ctx)
        receipt = await ctx.events.admit(key)
        await ctx.product.database.claim_batch(20)
        prepared = await ctx.product.database.admission.prepare(receipt["turn_id"])
        evidence, parts = [], []
        for grant in sorted(prepared.scope.grants, key=lambda grant: grant.kind, reverse=True):
            source_version = "calendar-one" if grant.kind == "google_calendar" else version
            quote = "Regeneron requested migration details"
            evidence.append({
                "connection_id": grant.id, "source": grant.id + "-item",
                "source_version": source_version, "quote": quote,
            })
            name = "event" if grant.kind == "google_calendar" else "message"
            parts.append(ToolReturnPart(
                tool_name=f"{grant.kind}_{grant.id[:8]}_{name}", tool_call_id=grant.id,
                content={"dot_scan": True, "scanned": True, "limited": False, "error": False,
                         "records": [{"id": grant.id + "-item", "version": source_version, "content": quote}]},
            ))
            if grant.kind == "gmail":
                evidence.append({
                    "connection_id": grant.id, "source": grant.id + "-earlier-message",
                    "source_version": "earlier-message-one", "quote": "The migration walkthrough was promised",
                })
                parts[-1].content["records"].append({
                    "id": grant.id + "-earlier-message", "version": "earlier-message-one",
                    "content": "The migration walkthrough was promised",
                })
        if reverse:
            evidence[1:] = reversed(evidence[1:])
        report = DotResearch.model_validate({
            "coverage": "complete", "observations": [{
                "title": "Regeneron meeting preparation", "summary": quote, "evidence": evidence,
            }],
        })
        conversation = ConversationTypeAdapter.dump_json(Conversation(messages=[ModelRequest(parts=parts)])).decode()
        await ctx.product.database.dots.discovery.judgment_input(prepared.scope, report.model_dump_json(), conversation)
        decision = DotJudgment.model_validate({
            "items": [{"observation": 0, "state": "open"}], "notify_observation": 0,
            "message": "The email requests migration details for the upcoming meeting.",
        })
        assert await ctx.product.database.save_result(
            prepared.scope, output=decision.model_dump_json(), conversation=conversation, workspace=None, usage={},
        )
        await ctx.product.database.settle(prepared.scope.turn_id)
        async with ctx.product.database.sessions() as db:
            notifications.append(await db.scalar(select(func.count()).select_from(Message).where(
                Message.session_id == ctx.definition["session_id"], Message.role == "assistant",
            )))
    assert notifications == [1, 1, 2]
    service = ctx.product.database.dots.discovery
    items = (await service.list(ctx.product.actor)).items
    assert len(items) == 1 and items[0].connection_id == ctx.calendar["connection_id"]
    async with ctx.product.database.sessions.begin() as db:
        (await db.get(Connection, ctx.gmail["connection_id"])).enabled = False
    assert not (await service.list(ctx.product.actor)).items


async def test_hint_after_admission_waits_during_active_turn_then_survives(attention_events):
    ctx = attention_events
    await deliver(ctx)
    first_key = await latest(ctx)
    await ready(ctx)
    first = await ctx.events.admit(first_key)
    assert await deliver(ctx) == "accepted"
    second_key = await latest(ctx)
    assert second_key != first_key and await deliver(ctx) == "coalesced"
    await ready(ctx, second_key)
    assert await ctx.events.admit(second_key) == {"status": "waiting"}
    async with ctx.product.database.sessions() as db:
        assert await db.get(Occurrence, second_key) is None
    await ctx.product.database.fail(first["turn_id"], "Synthetic completed attempt.")
    second = await ctx.events.admit(second_key)
    assert second["status"] == "admitted" and second["turn_id"] != first["turn_id"]


@pytest.mark.parametrize("change", [
    "disabled", "revision", "replacement", "empty_scope", "opt_out", "shared", "foreign",
    "other_account", "provider_disabled", "credential",
])
@pytest.mark.parametrize("queued", [False, True])
async def test_account_changes_fence_capture_and_admission(attention_events, change, queued):
    ctx = attention_events
    if queued:
        await deliver(ctx)
        await ready(ctx)
    async with ctx.product.database.sessions.begin() as db:
        await ctx.service._writer(db)
        target = ctx.gmail["connection_id"] if change == "other_account" else ctx.account.id
        account = await db.get(Connection, target)
        if change in {"disabled", "other_account"}:
            account.enabled = False
        elif change == "revision":
            account.revision += 1
        elif change == "shared":
            account.shared = True
        elif change == "foreign":
            await db.execute(text(
                "INSERT INTO moyai.users VALUES "
                "('google:another-owner','google','other@example.test','Other owner',NULL,'c','u')"
            ))
            db.add(User(id="google:another-owner", username="another-owner", display_name="Other owner", password=""))
            await db.flush()
            account.owner_id = "google:another-owner"
        elif change == "provider_disabled":
            await db.execute(text(
                "INSERT INTO moyai.connection_policies VALUES ('google_calendar',0,1,'now','ok')"
            ))
        elif change == "credential":
            (await db.get(OAuthCredential, account.id)).encrypted = ""
        else:
            policy = json.loads(account.policy)
            policy[{"replacement": "oauth_account", "empty_scope": "attention_tools", "opt_out": "use_proactively"}[change]] = {
                "replacement": "different-provider-account", "empty_scope": [], "opt_out": False,
            }[change]
            account.policy = json.dumps(policy)
    if queued:
        assert (await ctx.events.admit(await latest(ctx)))["status"] == "skipped"
        assert (await event_fixtures.pending(ctx))[0]["context"] == "{}"
    else:
        assert await deliver(ctx) == "ignored"
        assert not await event_fixtures.pending(ctx)
    async with ctx.product.database.sessions() as db:
        assert await db.scalar(select(Turn.id).limit(1)) is None


async def test_a_hint_starts_no_check_while_your_dot_is_off(attention_events, monkeypatch):
    ctx = attention_events
    await deliver(ctx)
    key = await latest(ctx)
    await ready(ctx)
    monkeypatch.setattr("moyai.dot.Dots.off", True)
    assert (await ctx.events.admit(key))["status"] == "skipped"
    assert await deliver(ctx) == "ignored"
    async with ctx.product.database.sessions() as db:
        assert await db.scalar(select(Turn.id).limit(1)) is None
    monkeypatch.undo()
    assert await deliver(ctx) == "accepted"


@pytest.mark.parametrize("change", ["pause", "reconnect", "disconnect", "authority"])
async def test_binding_and_owner_changes_reject_queued_hints(attention_events, change):
    ctx = attention_events
    await deliver(ctx)
    key = await latest(ctx)
    await ready(ctx)
    if change == "pause":
        await ctx.service.mutate(ctx.grant, "pause", ctx.row["id"], Mutation(
            revision=ctx.row["revision"], request_key="pause-before-hint",
        ))
    elif change == "reconnect":
        await enrollment.connect(ctx, "google_calendar")
    elif change == "disconnect":
        assert (await ctx.client.delete("/api/personal-connections/google_calendar")).status_code == 200
    else:
        await event_fixtures.fixtures.demote(ctx.product)
    assert (await ctx.events.admit(key))["status"] == "skipped"
    assert await deliver(ctx) == "ignored"


@pytest.mark.parametrize("field", ["connection_id", "connection_revision", "account_key"])
async def test_callback_cannot_select_foreign_or_stale_account(attention_events, field):
    from uuid import uuid4

    ctx = attention_events
    assert await deliver(ctx, **{field: {
        "connection_id": str(uuid4()), "connection_revision": ctx.account.revision + 1, "account_key": "a" * 64,
    }[field]}) == "ignored"
    assert not await event_fixtures.pending(ctx)


@pytest.mark.parametrize("limit", [None, 3, 50])
async def test_event_cap_and_lower_saved_run_cap_wait_without_consuming_hint(attention_events, limit):
    ctx = attention_events
    updated = await ctx.service.mutate(ctx.grant, "update", ctx.row["id"], Save(
        revision=ctx.row["revision"], request_key="set-event-cap",
        definition=event_fixtures.fixtures.definition(**{**ctx.definition, "max_runs_per_hour": limit}),
    ))
    await ctx.service.mutate(ctx.grant, "enable", ctx.row["id"], Mutation(
        revision=updated["revision"], request_key="enable-event-cap",
    ))
    await ctx.service.reconcile(ctx.row["id"])
    for _ in range(min(limit or 6, 6)):
        assert await deliver(ctx) == "accepted"
        key = await latest(ctx)
        await ready(ctx, key)
        result = await ctx.events.admit(key)
        assert result["status"] == "admitted"
        await ctx.product.database.fail(result["turn_id"], "Synthetic completed attempt.")
    assert await deliver(ctx) == "accepted"
    key = await latest(ctx)
    await ready(ctx, key)
    assert await ctx.events.admit(key) == {"status": "waiting"}
    assert await deliver(ctx) == "coalesced"
    async with ctx.product.database.sessions.begin() as db:
        assert await db.get(Occurrence, key) is None
        stamp = (datetime.now(UTC) - timedelta(hours=2)).isoformat()
        await db.execute(text("UPDATE moyai.automation_runs SET created_at=:stamp"), {"stamp": stamp})
        await db.execute(text("UPDATE moyai_product_automation_occurrences SET created_at=:stamp"), {"stamp": stamp})
    assert (await ctx.events.admit(key))["status"] == "admitted"


async def test_expired_hint_does_not_swallow_new_change(attention_events):
    ctx = attention_events
    await deliver(ctx)
    first = await latest(ctx)
    async with ctx.product.database.sessions.begin() as db:
        await db.execute(text("UPDATE moyai.automation_events SET expires_at=:stamp"), {
            "stamp": (datetime.now(UTC) - timedelta(seconds=1)).isoformat(),
        })
    assert await deliver(ctx) == "accepted"
    second = await latest(ctx)
    assert second != first and (await ctx.events.admit(first))["status"] == "skipped"
    await ready(ctx)
    assert (await ctx.events.admit(second))["status"] == "admitted"


async def test_public_webhook_cannot_forge_internal_hint(events):
    ctx = events
    row = await event_fixtures.event_automation(ctx)
    payload = {
        "provider": PROVIDER, "native_generation": 1, "account_key": "a" * 64,
        "connection_id": "00000000-0000-0000-0000-000000000000", "connection_revision": 1,
    }
    response = await ctx.events.receive(row["id"], "webhook", event_fixtures.request(
        payload, headers={"x-webhook-secret": "synthetic-signing-secret", "x-moyai-event-id": "forged"},
    ))
    assert response["status"] == "accepted"
    event = (await event_fixtures.pending(ctx))[0]
    assert json.loads(event["context"])["provider"] == "webhook"
    result = await ctx.events.admit(event["occurrence"])
    async with ctx.product.database.sessions() as db:
        assert (await db.get(Session, result["session_id"])).visibility == "shared"
        assert await db.get(DotDiscoveryTurn, result["turn_id"]) is None
    async with ctx.product.database.sessions.begin() as db:
        await ctx.service._writer(db)
        with pytest.raises(ValueError, match="internal"):
            await ctx.events.accept_in(db, row, "forged-internal", payload)


async def test_real_temporal_hint_admission_replays_without_new_turn(attention_events, monkeypatch):
    ctx = attention_events
    await deliver(ctx)
    key = await latest(ctx)
    await ready(ctx)
    converter = encrypted_converter(
        ctx.product.database.security, ObjectStore(ctx.product.settings, ctx.product.database.security),
    )
    async with await WorkflowEnvironment.start_local(data_converter=converter) as environment:
        async def connect():
            return environment.client

        ctx.service.connect = connect
        monkeypatch.setattr("moyai.runtime._runtime", SimpleNamespace(product_automations=ctx.service))
        async with Worker(
            environment.client, task_queue=ctx.service.queue,
            workflows=PRODUCT_AUTOMATION_WORKFLOWS, activities=PRODUCT_AUTOMATION_ACTIVITIES,
        ):
            assert await ctx.service.dispatch_pending() == 1
            handle = environment.client.get_workflow_handle(
                "moyai-native-automation-event-" + hashlib.sha256(key.encode()).hexdigest(),
            )
            assert (await asyncio.wait_for(handle.result(), 20))["status"] == "admitted"
            history = await handle.fetch_history()
        await Replayer(workflows=PRODUCT_AUTOMATION_WORKFLOWS, data_converter=converter).replay_workflow(history)
    async with ctx.product.database.sessions() as db:
        assert await db.scalar(select(func.count()).select_from(Occurrence)) == 1

"""Real PostgreSQL watch leases; transport fixtures supplement application E2E."""

from __future__ import annotations

import base64
import json
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
import test_google_attention as enrollment
import test_product_automation_events as event_fixtures
from app.connector_errors import ConnectorError
from fastapi import FastAPI, HTTPException, Request
from pydantic import ValidationError
from sqlalchemy import select, text
from test_product_identity import google_cookie

from moyai import dot_gmail_watch as watches
from moyai.automations.product_automation_models import ProductAutomationBinding
from moyai.dot_models import DotGmailWatch
from moyai.public_path import PublicPathMiddleware
from moyai.settings import Settings

pytestmark = enrollment.pytestmark
admitted_product = enrollment.admitted_product
automations = enrollment.automations
canonical_connections = enrollment.canonical_connections
google = enrollment.google
events = event_fixtures.events

CONFIG = {
    "public_url": "https://moyai.example.test",
    "gmail_watch_topic": "projects/example-project/topics/gmail-dot",
    "gmail_push_subscription": "projects/example-project/subscriptions/gmail-dot",
    "gmail_push_service_account": "gmail-push@example-project.iam.gserviceaccount.com",
}
EMAIL = "reader@example.com"


def notification(*, history="101", email=EMAIL, subscription=CONFIG["gmail_push_subscription"], body=None):
    payload = body if body is not None else json.dumps({
        "subscription": subscription,
        "message": {
            "messageId": "pubsub-1",
            "data": base64.b64encode(json.dumps({"emailAddress": email, "historyId": history}).encode()).decode(),
        },
    }).encode()

    async def receive():
        return {"type": "http.request", "body": payload, "more_body": False}

    return Request({
        "type": "http", "method": "POST", "path": "/hooks/dot/gmail",
        "headers": [(b"authorization", b"Bearer synthetic-test-token")],
    }, receive)


async def rows(database):
    async with database.sessions() as db:
        return list(await db.scalars(select(DotGmailWatch)))


async def setup(ctx, monkeypatch):
    await enrollment.connect(ctx, "gmail")
    _, prepared = await enrollment.admit(ctx)
    database = ctx.product.database
    for key, value in CONFIG.items():
        monkeypatch.setattr(database.settings, key, value)
    profile = AsyncMock(return_value=SimpleNamespace(email_address=EMAIL, history_id="100"))

    async def registered(token, *, topic_name):
        assert token == "synthetic"
        assert topic_name == CONFIG["gmail_watch_topic"]
        row = (await rows(database))[0]
        assert row.state in {"creating", "renewing"} and EMAIL not in row.content
        assert row.mailbox_key == watches.mailbox_key(EMAIL)
        return SimpleNamespace(history_id="100", expires_at=datetime.now(UTC) + timedelta(days=7))

    create = AsyncMock(side_effect=registered)
    monkeypatch.setattr(watches.provider, "profile", profile)
    monkeypatch.setattr(watches.provider, "watch", create)
    auth = AsyncMock()
    monkeypatch.setattr(watches.google_push_auth, "verify", auth)
    ctx.service.events = SimpleNamespace(
        accept_attention_hint=AsyncMock(return_value="accepted"), capture_activation=AsyncMock(),
    )
    return database, prepared.scope, profile, create, auth


async def ensure(database, scope):
    await watches.ensure(database, scope, scope.grants[0], "synthetic")


async def test_registration_is_encrypted_idempotent_and_renews_daily(google, monkeypatch):
    database, scope, profile, create, _ = await setup(google, monkeypatch)
    await ensure(database, scope)
    await ensure(database, scope)
    saved = (await rows(database))[0]
    assert saved.state == "active" and saved.last_history == "100"
    assert watches.content(database, saved).email_address == EMAIL
    assert create.await_count == profile.await_count == 1
    assert timedelta(hours=23) < datetime.fromisoformat(saved.retry_after) - datetime.now(UTC) <= timedelta(days=1)
    async with database.sessions.begin() as db:
        row = await db.get(DotGmailWatch, saved.connection_id)
        row.retry_after = (datetime.now(UTC) - timedelta(seconds=1)).isoformat()
    await ensure(database, scope)
    assert create.await_count == 2 and len(await rows(database)) == 1


async def test_watch_failure_preserves_reads_and_has_durable_cooldown(google, monkeypatch):
    database, scope, _, create, _ = await setup(google, monkeypatch)
    create.side_effect = ConnectorError("Synthetic ambiguous failure.", dispatched=True)
    for _ in range(4):
        await ensure(database, scope)
    assert create.await_count == 1
    saved = (await rows(database))[0]
    assert saved.state == "uncertain"
    with pytest.raises(HTTPException) as error:
        await watches.receive(google.service, notification())
    assert error.value.status_code == 503
    async with database.sessions.begin() as db:
        row = await db.get(DotGmailWatch, saved.connection_id)
        row.retry_after = (datetime.now(UTC) - timedelta(seconds=1)).isoformat()
    await watches.receive(google.service, notification())
    assert google.service.events.accept_attention_hint.await_count == 0


async def test_failed_renewal_retains_confirmed_channel(google, monkeypatch):
    database, scope, _, create, _ = await setup(google, monkeypatch)
    await ensure(database, scope)
    saved = (await rows(database))[0]
    async with database.sessions.begin() as db:
        row = await db.get(DotGmailWatch, saved.connection_id)
        row.retry_after = (datetime.now(UTC) - timedelta(seconds=1)).isoformat()
    create.side_effect = ConnectorError("Synthetic unavailable provider.")
    await ensure(database, scope)
    assert (await rows(database))[0].state == "active"
    await watches.receive(google.service, notification())
    assert google.service.events.accept_attention_hint.await_count == 1


@pytest.mark.parametrize("cooldown_elapsed", [False, True])
async def test_interrupted_renewal_accepts_existing_lease(google, monkeypatch, cooldown_elapsed):
    database, scope, _, _, _ = await setup(google, monkeypatch)
    await ensure(database, scope)
    saved = (await rows(database))[0]
    async with database.sessions.begin() as db:
        row = await db.get(DotGmailWatch, saved.connection_id)
        row.state = "renewing"
        row.retry_after = (datetime.now(UTC) + timedelta(minutes=-1 if cooldown_elapsed else 15)).isoformat()
    await watches.receive(google.service, notification())
    assert google.service.events.accept_attention_hint.await_count == 1
    assert (await rows(database))[0].last_history == "101"
    async with database.sessions.begin() as db:
        row = await db.get(DotGmailWatch, saved.connection_id)
        row.expires_at = (datetime.now(UTC) - timedelta(seconds=1)).isoformat()
    await watches.receive(google.service, notification(history="102"))
    assert google.service.events.accept_attention_hint.await_count == 1
    assert (await rows(database))[0].last_history == "101"


async def test_initial_duplicate_out_of_order_and_foreign_mailbox_do_not_queue(google, monkeypatch):
    database, scope, _, _, auth = await setup(google, monkeypatch)
    await ensure(database, scope)
    await watches.receive(google.service, notification(history="100"))
    await watches.receive(google.service, notification(email="someone-else@example.com"))
    assert google.service.events.accept_attention_hint.await_count == 0
    await watches.receive(google.service, notification(email=EMAIL.upper()))
    await watches.receive(google.service, notification())
    await watches.receive(google.service, notification(history="99"))
    assert google.service.events.accept_attention_hint.await_count == 1
    assert (await rows(database))[0].last_history == "101"
    assert auth.call_args.kwargs == {
        "audience": "https://moyai.example.test/hooks/dot/gmail",
        "service_account": CONFIG["gmail_push_service_account"],
    }


async def test_inbox_backpressure_never_acknowledges_or_advances_history(google, monkeypatch):
    database, scope, _, _, _ = await setup(google, monkeypatch)
    await ensure(database, scope)
    google.service.events.accept_attention_hint.side_effect = HTTPException(503, "Inbox full")
    with pytest.raises(HTTPException) as error:
        await watches.receive(google.service, notification())
    assert error.value.status_code == 503 and (await rows(database))[0].last_history == "100"
    google.service.events.accept_attention_hint.side_effect = None
    await watches.receive(google.service, notification())
    assert (await rows(database))[0].last_history == "101"


async def test_early_delivery_retries_until_watch_confirmation(google, monkeypatch):
    database, scope, _, create, _ = await setup(google, monkeypatch)
    original = create.side_effect

    async def early(*args, **kwargs):
        with pytest.raises(HTTPException) as error:
            await watches.receive(google.service, notification())
        assert error.value.status_code == 503
        return await original(*args, **kwargs)

    create.side_effect = early
    await ensure(database, scope)
    await watches.receive(google.service, notification())
    assert google.service.events.accept_attention_hint.await_count == 1


async def test_shared_mailbox_fans_out_and_commits_active_inbox_before_pending_retry(google, events, monkeypatch):
    # Two local owners independently authorize the same provider mailbox.
    # Keep canonical identity, eligibility and the inbox transaction real.
    real_events = events.events
    database, scope, _, create, _ = await setup(google, monkeypatch)
    google.service.events = real_events
    await ensure(database, scope)
    first = (await rows(database))[0]
    async with google.product.source.begin() as db:
        await db.execute(text(
            "INSERT INTO moyai.users VALUES "
            "('google:shared-mailbox-owner','google','peer@example.test','Other owner',NULL,'c','u')"
        ))
    cookie, csrf = google_cookie(
        google.product.adapter, sub="shared-mailbox-owner", email="peer@example.test",
    )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=google.client._transport.app),
        base_url=google.runtime.settings.public_url,
        cookies={"workspace_session": cookie},
        headers={
            "X-Moyai-CSRF": csrf, "X-CSRF-Token": csrf,
            "Origin": google.runtime.settings.public_url,
        },
    ) as client:
        peer = await enrollment.connect(SimpleNamespace(client=client), "gmail")
    async with database.sessions() as db:
        binding = await db.scalar(select(ProductAutomationBinding).where(
            ProductAutomationBinding.owner_id == "google:shared-mailbox-owner",
        ))
        assert binding is not None
        automation = await google.service._row(db, binding.id)
    await google.service.reconcile(binding.id)
    stamp = datetime.now(UTC).isoformat()
    trigger = json.loads(automation["definition"])["triggers"][0]["id"]
    admitted = await google.service.admit(
        binding.id, binding.generation, automation["revision"], trigger,
        f"native:{binding.id}:{trigger}:{stamp}", stamp,
    )
    assert admitted["status"] == "admitted"
    await database.claim_batch(20)
    prepared = await database.admission.prepare(admitted["turn_id"])
    create.side_effect = None
    create.return_value = SimpleNamespace(history_id="100", expires_at=datetime.now(UTC) + timedelta(days=7))
    await ensure(database, prepared.scope)
    saved = {row.connection_id: row for row in await rows(database)}
    assert set(saved) == {first.connection_id, peer["connection_id"]}
    assert len({row.automation_id for row in saved.values()}) == 2
    assert {row.mailbox_key for row in saved.values()} == {watches.mailbox_key(EMAIL)}

    await watches.receive(google.service, notification())
    await watches.receive(google.service, notification())  # Provider replay.
    inbox = await event_fixtures.pending(google)
    assert len(inbox) == 2
    assert {(row["automation_id"], json.loads(row["context"])["connection_id"]) for row in inbox} == {
        (row.automation_id, row.connection_id) for row in saved.values()
    }
    async with database.sessions.begin() as db:
        # The original hints have been consumed; subsequent hints must create
        # durable work rather than merely coalesce with those first records.
        await db.execute(text("UPDATE moyai.automation_events SET status='native_admitted'"))
        row = await db.get(DotGmailWatch, first.connection_id)
        row.state = "creating"
        row.retry_after = (datetime.now(UTC) + watches.RETRY_AFTER).isoformat()
        row.expires_at = datetime.now(UTC).isoformat()

    for _ in range(2):
        with pytest.raises(HTTPException) as error:
            await watches.receive(google.service, notification(history="102"))
        assert error.value.status_code == 503 and error.value.headers == {"Retry-After": "5"}
        # A separate DB session must see the active owner's committed inbox
        # and watermark even though this delivery asks Pub/Sub to retry.
        inbox = await event_fixtures.pending(google)
        assert len(inbox) == 3
        assert json.loads(inbox[-1]["context"])["connection_id"] == peer["connection_id"]
        saved = {row.connection_id: row for row in await rows(database)}
        assert saved[first.connection_id].last_history == "101"
        assert saved[peer["connection_id"]].last_history == "102"
    async with database.sessions.begin() as db:
        row = await db.get(DotGmailWatch, first.connection_id)
        row.state = "active"
        row.expires_at = (datetime.now(UTC) + timedelta(days=7)).isoformat()
    await watches.receive(google.service, notification(history="102"))
    await watches.receive(google.service, notification(history="102"))
    inbox = await event_fixtures.pending(google)
    assert len(inbox) == 4
    assert json.loads(inbox[-1]["context"])["connection_id"] == first.connection_id
    assert {row.last_history for row in await rows(database)} == {"102"}


@pytest.mark.parametrize("condition", ["expired", "generation", "configuration"])
async def test_obsolete_watches_do_not_queue(google, monkeypatch, condition):
    database, scope, _, _, _ = await setup(google, monkeypatch)
    await ensure(database, scope)
    saved = (await rows(database))[0]
    async with database.sessions.begin() as db:
        row = await db.get(DotGmailWatch, saved.connection_id)
        if condition == "expired":
            row.expires_at = (datetime.now(UTC) - timedelta(seconds=1)).isoformat()
        elif condition == "generation":
            row.generation -= 1
        else:
            value = watches.content(database, row)
            value.configuration_key = "obsolete"
            row.content = database.security.seal(value.model_dump_json())
    await watches.receive(google.service, notification())
    assert google.service.events.accept_attention_hint.await_count == 0


async def test_revocation_blocks_registration_and_delivery(google, monkeypatch):
    database, scope, _, create, _ = await setup(google, monkeypatch)
    await ensure(database, scope)
    await enrollment.attention(google, "gmail", False)
    await watches.receive(google.service, notification())
    assert google.service.events.accept_attention_hint.await_count == 0
    with pytest.raises((HTTPException, PermissionError)):
        await ensure(database, scope)
    assert create.await_count == 1


async def test_disabled_configuration_or_missing_consent_keeps_polling(google, monkeypatch):
    database, scope, profile, create, _ = await setup(google, monkeypatch)
    original = scope.grants[0]
    grant = replace(original, policy={**original.policy, "use_proactively": False})
    await watches.ensure(database, scope, grant, "synthetic")
    monkeypatch.setattr(database.settings, "gmail_watch_topic", "")
    await ensure(database, scope)
    assert profile.await_count == create.await_count == 0
    assert await rows(database) == []


@pytest.mark.parametrize("failure,status", [
    (watches.google_push_auth.PushAuthenticationError, 401),
    (watches.google_push_auth.PushAuthenticationUnavailable, 503),
])
async def test_unverified_push_never_enters_database_work(google, monkeypatch, failure, status):
    database, scope, _, _, auth = await setup(google, monkeypatch)
    await ensure(database, scope)
    auth.side_effect = failure("Synthetic failure.")
    with pytest.raises(HTTPException) as error:
        await watches.receive(google.service, notification())
    assert error.value.status_code == status
    assert google.service.events.accept_attention_hint.await_count == 0
    assert (await rows(database))[0].last_history == "100"


@pytest.mark.parametrize("body,status", [
    (b"x" * 16385, 413), (b"not-json", 400), (b'{"message":{"data":"x","messageId":"1"}}', 400),
    (json.dumps({"subscription": CONFIG["gmail_push_subscription"], "message": {"data": "!!!", "messageId": "1"}}).encode(), 400),
])
async def test_invalid_or_oversized_payload_is_rejected(google, monkeypatch, body, status):
    _, _, _, _, _ = await setup(google, monkeypatch)
    with pytest.raises(HTTPException) as error:
        await watches.receive(google.service, notification(body=body))
    assert error.value.status_code == status and google.service.events.accept_attention_hint.await_count == 0


@pytest.mark.parametrize("history", ["0", "-1", "9" * 33, "injected instructions", 101, True])
async def test_history_number_is_a_bounded_decimal_string(google, monkeypatch, history):
    await setup(google, monkeypatch)
    with pytest.raises(HTTPException) as error:
        await watches.receive(google.service, notification(history=history))
    assert error.value.status_code == 400


async def test_wrong_subscription_is_rejected_even_with_valid_sender(google, monkeypatch):
    await setup(google, monkeypatch)
    with pytest.raises(HTTPException) as error:
        await watches.receive(google.service, notification(subscription="projects/example-project/subscriptions/other"))
    assert error.value.status_code == 401


async def test_dedicated_receiver_preserves_prefix_and_browser_origin(google, monkeypatch):
    database, scope, _, _, _ = await setup(google, monkeypatch)
    monkeypatch.setattr(database.settings, "public_url", "http://127.0.0.1:8000/moyai")
    monkeypatch.setattr(database.settings, "gmail_watch_public_url", "https://hooks.example.test/moyai")
    await ensure(database, scope)
    app = FastAPI()
    app.include_router(watches.routes(google.service))
    app.add_middleware(PublicPathMiddleware, public_url=database.settings.public_url)
    request = notification()
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app)) as client:
        response = await client.post(watches.callback_url(database.settings), content=await request.body(),
                                     headers=dict(request.headers))
    assert response.status_code == 200 and response.json() == {"received": True}
    assert database.settings.public_url == "http://127.0.0.1:8000/moyai"


@pytest.mark.parametrize("overrides", [
    {"gmail_push_service_account": ""},
    {"gmail_push_subscription": "projects/another-project/subscriptions/gmail-dot"},
    {"gmail_watch_topic": "https://untrusted.example.test"},
    {"gmail_push_service_account": "person@example.test"},
    {"gmail_watch_public_url": "https://hooks.example.test/wrong-prefix"},
    {"gmail_watch_public_url": "http://hooks.example.test"},
    {"public_url": "http://localhost:8000"},
    {"gmail_watch_topic": "projects/example-project/topics/goog-reserved"},
    {"gmail_push_subscription": "projects/example-project/subscriptions/goog-reserved"},
    *[{
        "gmail_watch_topic": f"projects/{project}/topics/gmail-dot",
        "gmail_push_subscription": f"projects/{project}/subscriptions/gmail-dot",
    } for project in ("short", "a" * 31, "Uppercase", "1example", "example-")],
])
def test_invalid_configuration_fails_at_startup(overrides):
    with pytest.raises(ValidationError):
        Settings(_env_file=None, **{**CONFIG, **overrides})

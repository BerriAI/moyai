"""Real PG channel/authority persistence; provider fixtures supplement app proof."""

from __future__ import annotations

from dataclasses import replace
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
import test_google_attention as enrollment
from app.connector_errors import ConnectorError
from fastapi import FastAPI, HTTPException, Request
from pydantic import ValidationError
from sqlalchemy import select

from moyai import dot_calendar_watch as watches
from moyai.dot_models import DotCalendarWatch
from moyai.public_path import PublicPathMiddleware
from moyai.settings import Settings

pytestmark = enrollment.pytestmark
admitted_product = enrollment.admitted_product
automations = enrollment.automations
canonical_connections = enrollment.canonical_connections
google = enrollment.google
CALENDARS = {"calendar": {"id": "calendar", "accessRole": "owner"}}


def notification(row, value, **overrides):
    headers = {
        "x-goog-channel-id": row.id, "x-goog-channel-token": value.token,
        "x-goog-resource-id": value.resource_id or "pending-resource",
        "x-goog-resource-state": "exists", "x-goog-message-number": "2",
        **overrides,
    }

    async def body():
        return {"type": "http.request", "body": b"", "more_body": False}

    return Request({
        "type": "http", "method": "POST", "path": "/hooks/dot/google-calendar",
        "headers": [(key.encode(), value.encode()) for key, value in headers.items()],
    }, body)


async def setup(ctx, monkeypatch):
    await enrollment.connect(ctx, "google_calendar")
    _, prepared = await enrollment.admit(ctx)
    database = ctx.product.database
    monkeypatch.setattr(database.settings, "public_url", "https://moyai.example.test")

    async def registered(token, **kwargs):
        assert token == "synthetic"
        async with database.sessions() as db:
            row = await db.get(DotCalendarWatch, kwargs["channel_id"])
            assert row.state == "creating"
            assert kwargs["channel_token"] not in row.content
            assert "calendar" not in row.content
        return SimpleNamespace(
            resource_id="resource-" + kwargs["channel_id"], expires_at=kwargs["expires_at"],
        )

    create, stop = AsyncMock(side_effect=registered), AsyncMock()
    monkeypatch.setattr(watches.provider, "watch", create)
    monkeypatch.setattr(watches.provider, "stop", stop)
    ctx.service.events = SimpleNamespace(
        accept_attention_hint=AsyncMock(return_value="accepted"), capture_activation=AsyncMock(),
    )
    return database, prepared.scope, create, stop


async def rows(database):
    async with database.sessions() as db:
        return list(await db.scalars(select(DotCalendarWatch).order_by(DotCalendarWatch.created_at)))


async def ensure(database, scope):
    await watches.ensure(database, scope, scope.grants[0], "synthetic", CALENDARS)


async def test_registration_replay_renewal_and_encrypted_metadata(google, monkeypatch):
    database, scope, create, stop = await setup(google, monkeypatch)
    await ensure(database, scope)
    initial = (await rows(database))[0]
    await ensure(database, scope)
    assert create.await_count == 1
    async with database.sessions.begin() as db:
        old = await db.get(DotCalendarWatch, initial.id)
        old.expires_at = (datetime.now(UTC) + timedelta(hours=10)).isoformat()
    await ensure(database, scope)
    current = await rows(database)
    assert len(current) == 1 and current[0].id != initial.id
    assert create.await_count == 2 and stop.await_count == 1
    assert stop.call_args.kwargs["channel_id"] == initial.id


async def test_ambiguous_creation_is_bounded_and_does_not_stop_check(google, monkeypatch):
    database, scope, create, stop = await setup(google, monkeypatch)
    create.side_effect = ConnectorError("Synthetic network failure.", code="provider_error")
    for _ in range(4):
        await ensure(database, scope)
    saved = await rows(database)
    assert len(saved) == 2 and {row.state for row in saved} == {"uncertain"}
    assert create.await_count == 2 and stop.await_count == 0
    assert create.call_args_list[0].kwargs["channel_id"] != create.call_args_list[1].kwargs["channel_id"]


async def test_older_authority_generations_still_count_toward_channel_budget(google, monkeypatch):
    database, scope, create, _ = await setup(google, monkeypatch)
    create.side_effect = ConnectorError("Synthetic ambiguous failure.", dispatched=True)
    await ensure(database, scope)
    await ensure(database, scope)
    async with database.sessions.begin() as db:
        for row in await db.scalars(select(DotCalendarWatch)):
            row.generation -= 1
            row.connection_revision -= 1
    await ensure(database, scope)
    assert create.await_count == 2
    assert len(await rows(database)) == 2


@pytest.mark.parametrize("error", [
    ConnectorError("Rejected quota request.", dispatched=True, rejected=True, status_code=429),
    ConnectorError("Transport not created.", dispatched=False),
])
async def test_definite_rejection_releases_channel_reservation(google, monkeypatch, error):
    database, scope, create, _ = await setup(google, monkeypatch)
    success = create.side_effect
    create.side_effect = error
    await ensure(database, scope)
    assert await rows(database) == []
    create.side_effect = success
    await ensure(database, scope)
    assert create.await_count == 2 and (await rows(database))[0].state == "active"


async def test_callback_origin_change_replaces_old_channel(google, monkeypatch):
    database, scope, create, stop = await setup(google, monkeypatch)
    await ensure(database, scope)
    old = (await rows(database))[0]
    monkeypatch.setattr(database.settings, "calendar_watch_public_url", "https://new-hooks.example.test")
    await ensure(database, scope)
    assert create.await_count == 2 and stop.call_args.kwargs["channel_id"] == old.id
    assert create.call_args.kwargs["address"].startswith("https://new-hooks.example.test/")
    assert len(await rows(database)) == 1


async def test_callback_authentication_duplicates_and_initial_sync(google, monkeypatch):
    database, scope, _, _ = await setup(google, monkeypatch)
    await ensure(database, scope)
    row = (await rows(database))[0]
    value = watches.content(database, row)
    for overrides in (
        {"x-goog-channel-token": "wrong-secret-value"},
        {"x-goog-resource-id": "another-resource"},
    ):
        with pytest.raises(HTTPException) as error:
            await watches.receive(google.service, notification(row, value, **overrides))
        assert error.value.status_code == 401
    await watches.receive(google.service, notification(row, value, **{"x-goog-resource-state": "sync"}))
    assert google.service.events.accept_attention_hint.await_count == 0
    await watches.receive(google.service, notification(row, value))
    await watches.receive(google.service, notification(row, value))
    await watches.receive(google.service, notification(row, value, **{"x-goog-message-number": "1"}))
    assert google.service.events.accept_attention_hint.await_count == 1
    assert (await rows(database))[0].last_message == "2"


async def test_inbox_backpressure_does_not_acknowledge_or_advance_message(google, monkeypatch):
    database, scope, _, _ = await setup(google, monkeypatch)
    await ensure(database, scope)
    row = (await rows(database))[0]
    value = watches.content(database, row)
    google.service.events.accept_attention_hint.side_effect = HTTPException(503, "Inbox full")
    with pytest.raises(HTTPException) as error:
        await watches.receive(google.service, notification(row, value))
    assert error.value.status_code == 503
    assert (await rows(database))[0].last_message == "0"
    google.service.events.accept_attention_hint.side_effect = None
    await watches.receive(google.service, notification(row, value))
    assert (await rows(database))[0].last_message == "2"


async def test_early_sync_and_unconfirmed_change(google, monkeypatch):
    database, scope, create, _ = await setup(google, monkeypatch)

    async def early(token, **kwargs):
        row = (await rows(database))[0]
        value = watches.content(database, row)
        await watches.receive(google.service, notification(row, value, **{"x-goog-resource-state": "sync"}))
        with pytest.raises(HTTPException) as error:
            await watches.receive(google.service, notification(row, value))
        assert error.value.status_code == 503
        return SimpleNamespace(resource_id="pending-resource", expires_at=kwargs["expires_at"])

    create.side_effect = early
    await ensure(database, scope)
    row = (await rows(database))[0]
    await watches.receive(google.service, notification(row, watches.content(database, row)))
    assert google.service.events.accept_attention_hint.await_count == 1


async def test_revocation_rejects_old_channel_and_blocks_new_registration(google, monkeypatch):
    database, scope, create, _ = await setup(google, monkeypatch)
    await ensure(database, scope)
    row = (await rows(database))[0]
    await enrollment.attention(google, "google_calendar", False)
    await watches.receive(google.service, notification(row, watches.content(database, row)))
    assert google.service.events.accept_attention_hint.await_count == 0
    with pytest.raises((HTTPException, PermissionError)):
        await ensure(database, scope)
    assert create.await_count == 1


@pytest.mark.parametrize("url", ["", "http://localhost:8000", "https://user:pass@example.test", "https://example.test?x=1"])
async def test_no_public_https_receiver_preserves_polling(google, monkeypatch, url):
    database, scope, create, _ = await setup(google, monkeypatch)
    monkeypatch.setattr(database.settings, "public_url", url)
    await ensure(database, scope)
    assert create.await_count == 0 and await rows(database) == []


async def test_dedicated_receiver_keeps_browser_origin_unchanged(google, monkeypatch):
    database, scope, create, _ = await setup(google, monkeypatch)
    monkeypatch.setattr(database.settings, "public_url", "http://127.0.0.1:8000/moyai")
    monkeypatch.setattr(database.settings, "calendar_watch_public_url", "https://hooks.example.test/moyai")
    await ensure(database, scope)
    assert create.call_args.kwargs["address"] == "https://hooks.example.test/moyai/hooks/dot/google-calendar"
    assert database.settings.public_url == "http://127.0.0.1:8000/moyai"
    app = FastAPI()
    app.include_router(watches.routes(google.service))
    app.add_middleware(PublicPathMiddleware, public_url=database.settings.public_url)
    row = (await rows(database))[0]
    headers = dict(notification(row, watches.content(database, row)).headers)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app)) as client:
        response = await client.post(create.call_args.kwargs["address"], headers=headers)
        assert response.status_code == 200 and response.json() == {"received": True}
    assert google.service.events.accept_attention_hint.await_count == 1


async def test_scheduled_read_without_proactive_consent_does_not_register(google, monkeypatch):
    database, scope, create, _ = await setup(google, monkeypatch)
    original = scope.grants[0]
    grant = replace(original, policy={**original.policy, "use_proactively": False})
    await watches.ensure(database, scope, grant, "synthetic", CALENDARS)
    assert create.await_count == 0


@pytest.mark.parametrize("browser,receiver", [
    ("https://private.example.test", "https://hooks.example.test/moyai"),
    ("https://private.example.test/moyai", "https://hooks.example.test"),
])
def test_mismatched_receiver_prefix_fails_at_startup(browser, receiver):
    with pytest.raises(ValidationError, match="same application base path"):
        Settings(_env_file=None, public_url=browser, calendar_watch_public_url=receiver)


@pytest.mark.parametrize("receiver", [
    "http://hooks.example.test", "https://user:secret@hooks.example.test",
    "https://hooks.example.test?redirect=elsewhere", "https://hooks.example.test#fragment",
])
def test_invalid_explicit_receiver_fails_at_startup(receiver):
    with pytest.raises(ValidationError):
        Settings(_env_file=None, calendar_watch_public_url=receiver)

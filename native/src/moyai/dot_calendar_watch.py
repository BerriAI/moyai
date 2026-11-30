"""Calendar change hints join the canonical inbox; existing checks renew leases.

Channels carry no event content and never advance a synchronization cursor.
Persist the receiver before the provider call, authenticate every callback, then
read current provider state through the normal, owner-authorized attention run.
"""

from __future__ import annotations

import hashlib
import hmac
import secrets
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING
from urllib.parse import urlsplit
from uuid import uuid4

from app import google_calendar_watch as provider
from app.connector_errors import ConnectorError
from app.public_url import app_path, origin
from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import delete, select

from .automations.product_automation_models import ProductAutomationBinding as Binding
from .contracts import Grant, RunScope
from .dot_discovery import account_key
from .dot_models import DotAttentionTurn, DotCalendarWatch
from .models import Turn, now

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

    from .automations.product_automations import ProductAutomationService
    from .database import Database

LIFETIME = timedelta(days=1)
RENEW_BEFORE = timedelta(hours=12)
MAX_CALENDARS = 4
MAX_CHANNELS_PER_CALENDAR = 2


class ChannelContent(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)

    calendar_id: str = Field(repr=False)
    token: str = Field(repr=False)
    resource_id: str | None = Field(default=None, repr=False)
    address_key: str = ""


class CalendarHintReceipt(BaseModel):
    model_config = ConfigDict(json_schema_serialization_defaults_required=True)
    received: bool = True


def callback_url(public_url: str) -> str | None:
    try:
        parsed = urlsplit(public_url)
        if (
            parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password
            or parsed.query or parsed.fragment
        ):
            return None
        _ = parsed.port
        return origin(public_url) + app_path(public_url, "/hooks/dot/google-calendar")
    except ValueError:
        return None


def content(database: Database, row: DotCalendarWatch) -> ChannelContent:
    return ChannelContent.model_validate_json(database.security.unseal(row.content))


async def _attention(database: Database, db: AsyncSession, scope: RunScope) -> DotAttentionTurn:
    await database.authorize_scope(scope, db=db)
    turn = await db.get(Turn, scope.turn_id)
    if turn is None or not scope.discovery:
        raise PermissionError("Calendar watches require an admitted attention check.")
    record = await database.dots.authorize(db, turn, scope=scope, publication=True)
    assert record is not None
    binding = await db.get(Binding, record.automation_id, populate_existing=True)
    if binding is None or binding.state != "active":
        raise PermissionError("Calendar attention is paused.")
    return record


async def ensure(
    database: Database, scope: RunScope, grant: Grant, token: str,
    calendars: dict[str, dict[str, str | bool]],
) -> None:
    """Register/renew at most four calendars inside the existing tools activity.

    Failed or ambiguous registrations are bounded, never retried with the same
    channel ID. Hourly account checks recover independently of push. Revoked
    channels are rejected locally immediately and expire remotely within a day.
    """
    address = callback_url(database.settings.calendar_watch_public_url or database.settings.public_url)
    if address is None or not database.product_authority_enabled or grant.policy.get("use_proactively") is not True:
        return
    address_key = hashlib.sha256(address.encode()).hexdigest()
    selected = [
        identity for identity, metadata in calendars.items()
        if metadata.get("accessRole") in {"owner", "writer", "reader"}
    ][:MAX_CALENDARS]
    for calendar_id in selected:
        stamp = datetime.now(UTC)
        calendar_key = hashlib.sha256(calendar_id.encode()).hexdigest()
        async with database.sessions.begin() as db:
            attention = await _attention(database, db, scope)
            # The owner/account publication locks serialize concurrent attempts.
            await db.execute(delete(DotCalendarWatch).where(
                DotCalendarWatch.connection_id == grant.id, DotCalendarWatch.expires_at <= stamp.isoformat(),
            ))
            rows = list(await db.scalars(select(DotCalendarWatch).where(
                DotCalendarWatch.connection_id == grant.id,
                DotCalendarWatch.account_key == account_key(grant),
                DotCalendarWatch.calendar_key == calendar_key,
            )))
            if any(
                row.state == "active"
                and row.connection_revision == grant.revision and row.generation == attention.generation
                and row.automation_id == attention.automation_id
                and content(database, row).address_key == address_key
                and datetime.fromisoformat(row.expires_at) > stamp + RENEW_BEFORE for row in rows
            ) or len(rows) >= MAX_CHANNELS_PER_CALENDAR:
                continue
            value = ChannelContent(
                calendar_id=calendar_id, token=secrets.token_urlsafe(32), address_key=address_key,
            )
            row = DotCalendarWatch(
                id=str(uuid4()), connection_id=grant.id, automation_id=attention.automation_id,
                generation=attention.generation, connection_revision=grant.revision,
                account_key=account_key(grant), calendar_key=calendar_key,
                content=database.security.seal(value.model_dump_json()), state="creating",
                expires_at=(stamp + LIFETIME).isoformat(),
            )
            db.add(row)
            channel_id, expires_at = row.id, datetime.fromisoformat(row.expires_at)
        # A worker crash after dispatch may leave a real remote channel. The
        # durable row survives and expires; another run may create one replacement.
        try:
            await database.authorize_scope(scope)
            result = await provider.watch(
                token, calendar_id=calendar_id, channel_id=channel_id, channel_token=value.token,
                address=address, expires_at=expires_at,
            )
        except ConnectorError as error:
            async with database.sessions.begin() as db:
                await _attention(database, db, scope)
                saved = await db.get(DotCalendarWatch, channel_id)
                if saved is not None:
                    if error.dispatched is False or error.rejected is True:
                        # A definite rejection created no remote channel. Do not
                        # consume the uncertain-channel budget for a full day.
                        await db.delete(saved)
                    else:
                        saved.state = "uncertain"
            continue
        async with database.sessions.begin() as db:
            await _attention(database, db, scope)
            saved = await db.get(DotCalendarWatch, channel_id)
            if saved is None:
                continue
            value.resource_id = result.resource_id
            saved.content = database.security.seal(value.model_dump_json())
            saved.expires_at = result.expires_at.isoformat()
            saved.state = "active"
        # Overlap until the new channel is committed, then best-effort stop the
        # old channel using this same currently authorized account.
        for old in rows:
            if old.state != "active":
                continue
            previous = content(database, old)
            if previous.resource_id is None:
                continue
            try:
                await database.authorize_scope(scope)
                await provider.stop(token, channel_id=old.id, resource_id=previous.resource_id)
            except ConnectorError:
                continue
            async with database.sessions.begin() as db:
                await _attention(database, db, scope)
                retired = await db.get(DotCalendarWatch, old.id)
                if retired is not None:
                    await db.delete(retired)


async def receive(service: ProductAutomationService, request: Request) -> CalendarHintReceipt:
    """Acknowledge only after durable inbox acceptance; no user cookies required."""
    headers = request.headers
    channel_id = headers.get("x-goog-channel-id", "")
    token = headers.get("x-goog-channel-token", "")
    resource = headers.get("x-goog-resource-id", "")
    state = headers.get("x-goog-resource-state", "")
    message = headers.get("x-goog-message-number", "")
    if (
        len(channel_id) != 36 or not 16 <= len(token) <= 256
        or not 1 <= len(resource) <= 1024 or state not in {"sync", "exists", "not_exists"}
        or not message.isascii() or not message.isdecimal() or not 1 <= len(message) <= 32 or int(message) < 1
    ):
        raise HTTPException(400, "Invalid Calendar notification.")
    # Google event notifications have no body; do not parse provider content or
    # admit unbounded request bodies. Headers are the only necessary input.
    size = 0
    async for chunk in request.stream():
        size += len(chunk)
        if size > 1024:
            raise HTTPException(413, "Calendar notification is too large.")
    database = service.database
    async with database.sessions.begin() as db:
        await service._writer(db)
        row = await db.get(DotCalendarWatch, channel_id)
        if row is None or row.expires_at <= now():
            # Expired Google channels may have queued deliveries. No new work.
            return CalendarHintReceipt()
        value = content(database, row)
        if not hmac.compare_digest(token.encode(), value.token.encode()):
            raise HTTPException(401, "Invalid Calendar notification.")
        if value.resource_id is not None and not hmac.compare_digest(resource.encode(), value.resource_id.encode()):
            raise HTTPException(401, "Invalid Calendar notification.")
        # The initial sync can arrive before events.watch returns. It is a
        # transport handshake, not evidence of an event change.
        if state == "sync":
            return CalendarHintReceipt()
        if value.resource_id is None:
            # Do not acknowledge a change whose resource has not been confirmed.
            # Provider retry or the independent account check recovers the hint.
            raise HTTPException(503, "Calendar channel confirmation is pending.", headers={"Retry-After": "5"})
        if int(message) <= int(row.last_message):
            return CalendarHintReceipt()
        binding = await db.get(Binding, row.automation_id)
        if binding is None or binding.generation != row.generation:
            return CalendarHintReceipt()
        await service.events.accept_attention_hint(
            db, automation_id=row.automation_id, connection_id=row.connection_id,
            connection_revision=row.connection_revision, account_key=row.account_key,
        )
        row.last_message = str(int(message))
    return CalendarHintReceipt()


def routes(service: ProductAutomationService) -> APIRouter:
    router = APIRouter()

    @router.post("/hooks/dot/google-calendar", operation_id="receiveDotCalendarHint")
    async def calendar_hint(request: Request) -> CalendarHintReceipt:
        return await receive(service, request)

    return router

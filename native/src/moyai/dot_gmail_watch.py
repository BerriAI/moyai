"""Gmail Pub/Sub hints enter the existing inbox; ordinary reads renew watches."""

from __future__ import annotations

import base64
import binascii
import hashlib
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING
from uuid import uuid4

from app import gmail_watch as provider
from app.connector_errors import ConnectorError
from app.github_setup import json_body
from app.public_url import app_path, origin
from fastapi import APIRouter, HTTPException, Request
from pydantic import AliasChoices, BaseModel, ConfigDict, EmailStr, Field, ValidationError
from sqlalchemy import select

from . import google_push_auth
from .automations.product_automation_models import ProductAutomationBinding
from .contracts import Grant, RunScope
from .dot_discovery import account_key
from .dot_models import DotGmailWatch
from .dot_watch import authorize
from .models import now

if TYPE_CHECKING:
    from .automations.product_automations import ProductAutomationService
    from .database import Database
    from .settings import Settings

RENEW_AFTER = timedelta(days=1)
RETRY_AFTER = timedelta(minutes=15)


class WatchContent(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)

    email_address: str = Field(default="", repr=False)
    configuration_key: str


class GmailPushMessage(BaseModel):
    model_config = ConfigDict(extra="ignore", strict=True, hide_input_in_errors=True)

    data: str = Field(min_length=1, max_length=4096)
    message_id: str = Field(
        min_length=1, max_length=128, validation_alias=AliasChoices("messageId", "message_id"),
    )


class GmailPushEnvelope(BaseModel):
    model_config = ConfigDict(extra="ignore", strict=True, hide_input_in_errors=True)

    message: GmailPushMessage
    subscription: str = Field(min_length=1, max_length=512)


class GmailChange(BaseModel):
    model_config = ConfigDict(extra="ignore", strict=True, hide_input_in_errors=True)

    email_address: EmailStr = Field(alias="emailAddress", max_length=254)
    history_id: str = Field(alias="historyId", pattern=r"^[0-9]{1,32}$")


class GmailHintReceipt(BaseModel):
    model_config = ConfigDict(json_schema_serialization_defaults_required=True)
    received: bool = True


def callback_url(settings: Settings) -> str:
    public = settings.gmail_watch_public_url or settings.public_url
    return origin(public) + app_path(public, "/hooks/dot/gmail")


def configuration_key(settings: Settings) -> str:
    return hashlib.sha256("\n".join((
        settings.gmail_watch_topic, settings.gmail_push_subscription,
        settings.gmail_push_service_account, callback_url(settings),
    )).encode()).hexdigest()


def mailbox_key(email: str) -> str:
    return hashlib.sha256(email.lower().encode()).hexdigest()


def content(database: Database, row: DotGmailWatch) -> WatchContent:
    return WatchContent.model_validate_json(database.security.unseal(row.content))


async def ensure(database: Database, scope: RunScope, grant: Grant, token: str) -> None:
    """Renew daily under the existing account check, with a durable dispatch fence."""
    settings = database.settings
    if (
        not settings.gmail_watch_topic or not database.product_authority_enabled
        or grant.kind != "gmail" or grant.policy.get("use_proactively") is not True
    ):
        return
    stamp = datetime.now(UTC)
    configuration = configuration_key(settings)
    attempt = str(uuid4())
    prior_active = False
    async with database.sessions.begin() as db:
        attention = await authorize(database, db, scope)
        row = await db.get(DotGmailWatch, grant.id)
        current = bool(
            row is not None and row.connection_revision == grant.revision
            and row.account_key == account_key(grant) and row.generation == attention.generation
            and row.automation_id == attention.automation_id
            and content(database, row).configuration_key == configuration
        )
        if (
            row is not None and current and row.retry_after > stamp.isoformat()
            and (row.state != "active" or row.expires_at > stamp.isoformat())
        ):
            return
        if row is None:
            row = DotGmailWatch(connection_id=grant.id)
            db.add(row)
        prior_active = bool(current and row.state in {"active", "renewing"} and row.expires_at > stamp.isoformat())
        if not current:
            row.mailbox_key = ""
            row.last_history = "0"
            row.expires_at = stamp.isoformat()
            row.content = database.security.seal(WatchContent(configuration_key=configuration).model_dump_json())
        row.automation_id = attention.automation_id
        row.generation = attention.generation
        row.connection_revision = grant.revision
        row.account_key = account_key(grant)
        row.attempt_key = attempt
        row.state = "renewing" if prior_active else "creating"
        row.retry_after = (stamp + RETRY_AFTER).isoformat()
    try:
        # Use the provider's own mailbox identity, never a label or an address
        # supplied by a callback, chat message or model.
        await database.authorize_scope(scope)
        profile = await provider.profile(token)
        async with database.sessions.begin() as db:
            await authorize(database, db, scope)
            row = await db.get(DotGmailWatch, grant.id)
            if row is None or row.attempt_key != attempt:
                return
            row.mailbox_key = mailbox_key(profile.email_address)
            row.content = database.security.seal(WatchContent(
                email_address=profile.email_address, configuration_key=configuration,
            ).model_dump_json())
        await database.authorize_scope(scope)
        lease = await provider.watch(token, topic_name=settings.gmail_watch_topic)
    except ConnectorError:
        # A failed renewal does not revoke the previously confirmed lease.
        # A crash remains bounded by retry_after; no new scheduler is needed.
        async with database.sessions.begin() as db:
            await authorize(database, db, scope)
            row = await db.get(DotGmailWatch, grant.id)
            if row is not None and row.attempt_key == attempt:
                row.state = "active" if prior_active else "uncertain"
        return
    async with database.sessions.begin() as db:
        await authorize(database, db, scope)
        row = await db.get(DotGmailWatch, grant.id)
        if row is None or row.attempt_key != attempt:
            return
        row.state = "active"
        row.expires_at = lease.expires_at.isoformat()
        row.last_history = str(max(int(row.last_history), int(lease.history_id)))
        # Google recommends daily renewal. A shorter lease is renewed halfway
        # through its remaining life during the next ordinary attention check.
        delay = min(RENEW_AFTER, (lease.expires_at - datetime.now(UTC)) / 2)
        row.retry_after = (datetime.now(UTC) + max(timedelta(), delay)).isoformat()


async def receive(service: ProductAutomationService, request: Request) -> GmailHintReceipt:
    database = service.database
    settings = database.settings
    if not settings.gmail_watch_topic:
        raise HTTPException(503, "Gmail push is not configured.")
    try:
        await google_push_auth.verify(
            request.headers.get("authorization", ""), audience=callback_url(settings),
            service_account=settings.gmail_push_service_account,
        )
    except google_push_auth.PushAuthenticationError as error:
        raise HTTPException(401, "Invalid Gmail push identity.") from error
    except google_push_auth.PushAuthenticationUnavailable as error:
        raise HTTPException(503, "Gmail push identity verification is temporarily unavailable.") from error
    body = bytearray()
    async for chunk in request.stream():
        body.extend(chunk)
        if len(body) > 16384:
            raise HTTPException(413, "Gmail notification is too large.")
    try:
        envelope = GmailPushEnvelope.model_validate_json(body)
        if envelope.subscription != settings.gmail_push_subscription:
            raise HTTPException(401, "Invalid Gmail push subscription.")
        decoded = base64.b64decode(envelope.message.data, altchars=b"-_", validate=True)
        change = GmailChange.model_validate_json(decoded)
        if int(change.history_id) < 1:
            raise ValueError("Invalid history number.")
    except (ValidationError, ValueError, binascii.Error) as error:
        raise HTTPException(400, "Invalid Gmail notification.") from error
    pending = False
    async with database.sessions.begin() as db:
        await service._writer(db)
        rows = list(await db.scalars(select(DotGmailWatch).where(
            DotGmailWatch.mailbox_key == mailbox_key(change.email_address),
        )))
        configuration = configuration_key(settings)
        for row in rows:
            if content(database, row).configuration_key != configuration:
                continue
            binding = await db.get(ProductAutomationBinding, row.automation_id)
            if binding is None or binding.generation != row.generation or binding.state != "active":
                continue
            # Renewal retains the prior confirmed lease. Its notifications stay
            # valid even if the worker crashes or the new watch call stalls.
            if row.state not in {"active", "renewing"}:
                pending |= row.retry_after > now()
                continue
            if row.expires_at <= now() or int(change.history_id) <= int(row.last_history):
                continue
            # The canonical inbox rechecks owner/account consent, coalesces
            # bursts and owns rate limits. Advance the transport watermark only
            # in the same transaction; history sync remains independently owned
            # by accepted research, not by this notification.
            await service.events.accept_attention_hint(
                db, automation_id=row.automation_id, connection_id=row.connection_id,
                connection_revision=row.connection_revision, account_key=row.account_key,
            )
            row.last_history = str(int(change.history_id))
    if pending:
        # Commit delivery for confirmed connections first. One unconfirmed watch
        # must not starve another owner's valid connection; watermarks suppress
        # already-accepted work when Pub/Sub retries the shared notification.
        raise HTTPException(503, "Gmail watch confirmation is pending.", headers={"Retry-After": "5"})
    return GmailHintReceipt()


def routes(service: ProductAutomationService) -> APIRouter:
    router = APIRouter()

    @router.post("/hooks/dot/gmail", operation_id="receiveDotGmailHint", openapi_extra=json_body(GmailPushEnvelope))
    async def gmail_hint(request: Request) -> GmailHintReceipt:
        return await receive(service, request)

    return router

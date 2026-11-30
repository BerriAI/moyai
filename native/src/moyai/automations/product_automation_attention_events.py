"""Internal change hints reuse the canonical inbox and private Dot admission."""

from __future__ import annotations

import hashlib
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Literal
from uuid import uuid4

from app.automation_definitions import Definition
from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import func, select, text

from ..contracts import Grant
from ..database import grant_fingerprint
from ..dispatch_wakeups import notify_dispatch
from ..dot_discovery import account_key
from ..models import Session, Turn, now
from ..oauth_models import OAuthCredential
from ..product_identity import ProductGrant, ProductPrincipal
from .product_automation_models import ProductAutomationBinding as Binding
from .product_automation_models import ProductAutomationOccurrence as Occurrence

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

    from .product_automation_events import ProductAutomationEvents
    from .product_automations import ProductAutomationService

PROVIDER = "dot_connection_change"
PREFIX = "attention-hint:"
DEBOUNCE = timedelta(seconds=30)
HOURLY_LIMIT = 6


class AttentionHint(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    provider: Literal["dot_connection_change"] = PROVIDER
    native_generation: int = Field(ge=1)
    connection_id: str = Field(pattern=r"^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$")
    connection_revision: int = Field(ge=1)
    account_key: str = Field(pattern=r"^[0-9a-f]{64}$")


async def authorized_account(
    service: ProductAutomationService, db: AsyncSession, binding: Binding,
    definition: Definition, hint: AttentionHint, principal: ProductPrincipal,
) -> Grant:
    if (
        definition.kind != "attention" or definition.attention_mode != "discovery"
        or definition.visibility != "private" or not definition.session_id
        or hint.native_generation != binding.generation
    ):
        raise ValueError("Change hints require the current private discovery binding.")
    # Validate the entire captured pool, including deferred accounts, before
    # narrowing this occurrence to the account that actually changed.
    connections, _ = await service._execution_context(db, binding, principal, definition)
    if hint.connection_id not in connections:
        raise ValueError("The hinted account is not selected.")
    grants = await service.database.dots.grants(db, binding.owner_id, [hint.connection_id])
    if len(grants) != 1:
        raise ValueError("The hinted account is unavailable.")
    grant = grants[0]
    credential = await db.get(OAuthCredential, grant.id, populate_existing=True)
    if (
        grant.kind not in {"gmail", "google_calendar"} or grant.policy.get("oauth") is not True
        or grant.policy.get("use_proactively") is not True or credential is None or not credential.encrypted
        or grant.revision != hint.connection_revision or account_key(grant) != hint.account_key
    ):
        raise ValueError("The hinted account authority changed.")
    return grant


async def accept(
    events: ProductAutomationEvents, db: AsyncSession, automation_id: str,
    connection_id: str, connection_revision: int, identity: str,
) -> str:
    """Caller verifies the provider callback and holds the canonical writer lock."""
    from .product_automation_events import DISPATCHED, PENDING
    from .product_automations import _definition

    service = events.service
    row = await service._row(db, automation_id)
    binding = await db.get(Binding, automation_id, populate_existing=True)
    if binding is None:
        return "ignored"
    hint = AttentionHint(
        native_generation=binding.generation, connection_id=connection_id,
        connection_revision=connection_revision, account_key=identity,
    )
    if not await events._eligible(db, row, binding, _definition(row), hint=hint):
        return "ignored"
    table = service._table("automation_events")
    prefix = f"{PREFIX}{automation_id}:{binding.generation}:{connection_id}:"
    pending = await db.scalar(text(
        f"SELECT occurrence FROM {table} WHERE automation_id=:id AND revision=:revision "
        "AND status IN (:pending,:dispatched) AND expires_at>:stamp AND occurrence LIKE :prefix LIMIT 1"
    ), {
        "id": automation_id, "revision": row["revision"], "pending": PENDING,
        "dispatched": DISPATCHED, "prefix": prefix + "%", "stamp": now(),
    })
    if pending:
        # Do not move received_at: a steady burst must not postpone admission.
        return "coalesced"
    if await db.scalar(text(
        f"SELECT count(*) FROM {table} WHERE status IN ('pending','native_pending','native_dispatched')"
    )) >= 1000:
        raise HTTPException(503, "The event inbox is full. Retry later.", headers={"Retry-After": "60"})
    await db.execute(text(
        f"INSERT INTO {table} (occurrence,automation_id,revision,context,status,detail,received_at,expires_at) "
        "VALUES (:key,:id,:revision,:context,:status,:detail,:stamp,:expires)"
    ), {
        "key": prefix + uuid4().hex, "id": automation_id, "revision": row["revision"],
        "context": hint.model_dump_json(), "status": PENDING,
        "detail": "Waiting for a private account check.", "stamp": now(),
        "expires": (datetime.now(UTC) + timedelta(hours=24)).isoformat(),
    })
    await notify_dispatch(db, service.database.settings)
    return "accepted"


async def admit(
    service: ProductAutomationService, db: AsyncSession, binding: Binding,
    definition: Definition, hint: AttentionHint, occurrence: str, received_at: str,
) -> tuple[Session, Turn] | None:
    """Return None while the existing event workflow should continue waiting."""
    assert definition.session_id is not None
    stamp = datetime.now(UTC)
    if stamp < datetime.fromisoformat(received_at) + DEBOUNCE:
        return None
    if await service.database.dots.discovery.active(db, definition.session_id):
        return None
    since = (stamp - timedelta(hours=1)).isoformat()
    checks = await db.scalar(select(func.count()).select_from(Occurrence).where(
        Occurrence.automation_id == binding.id, Occurrence.trigger_id == PROVIDER,
        Occurrence.turn_id.is_not(None), Occurrence.created_at > since,
    ))
    if (checks or 0) >= HOURLY_LIMIT:
        return None
    if definition.max_runs_per_hour is not None and await db.scalar(text(
        f"SELECT count(*) FROM {service._table('automation_runs')} "
        "WHERE automation_id=:id AND outcome='started' AND created_at>:since"
    ), {"id": binding.id, "since": since}) >= definition.max_runs_per_hour:
        return None
    original = ProductGrant(binding.owner_id, binding.authority_version)
    principal = await service.identity.authorize_admission(db, original)
    grant = await authorized_account(service, db, binding, definition, hint, principal)
    session, turn = await service.database.admit_automation(
        db, grant=original, title=f"Automation · {definition.name}", prompt=definition.prompt,
        model=service.settings.resolve_model(definition.model or None),
        request_key="automation-" + hashlib.sha256(occurrence.encode()).hexdigest(),
        connections=[grant.id], visibility="private",
    )
    await service.database.dots.bind_attention(
        db, turn, automation_id=binding.id, generation=binding.generation,
        destination=definition.session_id, grants_key=grant_fingerprint([grant]), discovery=True,
        sources=[source.model_dump() for source in definition.attention_sources if source.connection_id == grant.id],
    )
    return session, turn

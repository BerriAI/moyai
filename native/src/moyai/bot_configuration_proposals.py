"""Shared source fencing for typed administration proposals.

Domain services own review permissions, transaction ordering and application.
This module cannot approve, execute a tool, or dispatch work.
"""

from __future__ import annotations

import json
from typing import TYPE_CHECKING

from sqlalchemy import delete, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from .bot_peer_models import BotPrivatePeerPending
from .bot_resource_models import BotSecretRequestIndex
from .models import Event, Session, Turn, User, now

if TYPE_CHECKING:
    from .database import Database

PENDING_KINDS = (
    "bot_schedule_proposal.pending", "bot_peer_proposal.pending", "bot_private_peer.pending",
    "bot_secret_request.pending", "bot_secret_request.ready",
    "bot_secret_change.pending", "bot_secret_change.ready", "bot_secret_change.saved",
)


async def source_fence(database: Database, db: AsyncSession, turn: Turn) -> None:
    """A completed human input remains attributable; Stop cannot be resumed."""
    if database.product_authority_enabled:
        grant = await database._saved_product_grant(db, turn)
        await database._check_product_turn(db, turn, grant)
    sender = await db.scalar(select(User).where(
        User.id == turn.actor_id,
    ).with_for_update(read=True).execution_options(populate_existing=True))
    if sender is None:
        raise PermissionError("The original requester is unavailable.")
    await database.bot_execution.authorize(db, turn, lock=True)
    session = await db.scalar(select(Session).where(
        Session.id == turn.session_id,
    ).with_for_update().execution_options(populate_existing=True))
    await db.refresh(turn)
    if session is None or session.deleted or session.status == "stopped" or turn.status in {"stopped", "failed"}:
        raise PermissionError("The source task stopped or failed.")


async def cancel_session(database: Database, db: AsyncSession, session_id: str) -> None:
    """Caller owns the Session fence, shared with domain application.

    Preserve the typed domain payload verbatim. Only common lifetime fields
    change, including for proposals whose source turn already completed.
    """
    # Domain settlement locks Event before its projection. Use the same order
    # after the caller's Session fence, and skip historical completed saves.
    active_secrets = select(BotSecretRequestIndex.event_id).where(BotSecretRequestIndex.active.is_(True))
    events = list(await db.scalars(select(Event).where(
        Event.session_id == session_id, Event.kind.in_(PENDING_KINDS),
        or_(Event.kind != "bot_secret_change.saved", Event.id.in_(active_secrets)),
    ).order_by(Event.id).with_for_update()))
    await db.execute(delete(BotPrivatePeerPending).where(BotPrivatePeerPending.event_id.in_(
        select(Event.id).where(Event.session_id == session_id),
    )))
    await db.execute(update(BotSecretRequestIndex).where(
        BotSecretRequestIndex.active.is_(True), BotSecretRequestIndex.event_id.in_(
            select(Event.id).where(Event.session_id == session_id),
        ),
    ).values(active=False))
    for event in events:
        value = json.loads(database.security.unseal(event.content))
        if event.kind == "bot_secret_change.saved":
            if value["continuation"] == "pending":
                value.update(continuation="suppressed", revision=value["revision"] + 1,
                             reason="The key change remains saved. The source conversation was closed.")
                event.content = database.security.seal(json.dumps(value))
            continue
        value.update(
            state="stale", reason="The source conversation was stopped or recycled. Request a new proposal.",
            resolved_at=now(),
        )
        if event.kind.startswith(("bot_secret_request.", "bot_secret_change.")):
            value["revision"] += 1
        event.kind = event.kind.rsplit(".", 1)[0] + ".stale"
        event.content = database.security.seal(json.dumps(value))

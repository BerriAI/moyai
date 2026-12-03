"""Shared source fencing for typed administration proposals.

Domain services own review permissions, transaction ordering and application.
This module cannot approve, execute a tool, or dispatch work.
"""

from __future__ import annotations

import json
from typing import TYPE_CHECKING

from fastapi import HTTPException
from sqlalchemy import delete, func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from .bot_contracts import BotOutput
from .bot_execution_models import BotTurnAuthority
from .bot_peer_models import BotPrivatePeerPending
from .bot_resource_models import BotSecretRequestIndex
from .bot_usage import BotPricesPending
from .contracts import RunScope
from .models import Event, Session, Turn, User, now

if TYPE_CHECKING:
    from .database import Database

PENDING_KINDS = (
    "bot_schedule_proposal.pending", "bot_peer_proposal.pending", "bot_private_peer.pending",
    "bot_secret_request.pending", "bot_secret_request.ready",
    "bot_secret_change.pending", "bot_secret_change.ready", "bot_secret_change.saved",
    "bot_connection_decision.pending", "bot_connection_decision.ready",
)


MAX_PER_INPUT = 8
MAX_PENDING = 50


class BotConfigurationIntent(BotOutput):
    bot_id: str
    root_turn_id: str
    parent_authority_digest: str


def admission_pending(error: Exception) -> bool:
    """Only missing final prices defer settlement; domain authority failures remain terminal."""
    return isinstance(error, BotPricesPending) or (
        isinstance(error, HTTPException) and isinstance(error.__cause__, BotPricesPending)
    )


def eligible(scope: RunScope, run_id: str | None) -> bool:
    return bool(
        scope.bot_clarifications and scope.bot_coordinator_events and scope.bot
        and scope.bot.conversation_scope == "bot" and scope.bot.peer is None and scope.bot.promise is None
        and not scope.delegation_depth and not scope.delegation_generated
        and scope.swarm_id is None and scope.goal_generation is None and run_id == scope.root_run_id
    )


async def source_binding(
    database: Database, db: AsyncSession, event: Event, value: BotConfigurationIntent,
) -> tuple[Turn, BotTurnAuthority]:
    """Verify immutable source bytes; each domain separately authorizes its decision."""
    from .bot_execution import authority_digest

    turn = await db.get(Turn, event.turn_id)
    binding = await db.get(BotTurnAuthority, turn.id) if turn else None
    if (
        turn is None or binding is None or binding.bot_id != value.bot_id or turn.session_id != event.session_id
        or authority_digest(database.security.unseal(binding.authority)) != value.parent_authority_digest
        or (turn.connector_budget_root or turn.id) != value.root_turn_id
    ):
        raise PermissionError("The request lost its original input authority.")
    return turn, binding


async def require_capacity(db: AsyncSession, bot_id: str, root: str) -> None:
    """Caller holds the bot fence; typed configuration domains consume the same limits."""
    count = await db.scalar(select(func.count()).select_from(BotSecretRequestIndex).join(
        Event, Event.id == BotSecretRequestIndex.event_id,
    ).join(Turn, Turn.id == Event.turn_id).where(
        or_(Turn.id == root, Turn.connector_budget_root == root),
    ))
    pending = await db.scalar(select(func.count()).select_from(BotSecretRequestIndex).where(
        BotSecretRequestIndex.bot_id == bot_id, BotSecretRequestIndex.active.is_(True),
    ))
    if (count or 0) >= MAX_PER_INPUT or (pending or 0) >= MAX_PENDING:
        raise HTTPException(409, "This bot reached its configuration request limit. Review existing requests.")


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
        if event.kind.startswith(("bot_secret_request.", "bot_secret_change.", "bot_connection_decision.")):
            value["revision"] += 1
        event.kind = event.kind.rsplit(".", 1)[0] + ".stale"
        event.content = database.security.seal(json.dumps(value))

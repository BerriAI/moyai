"""Human reconciliation over the existing effect receipt and conversation audit.

No provider calls or resend permissions live here. An elapsed deadline changes
the attention status only; settlement requires current authority and evidence.
"""

from __future__ import annotations

import hashlib
import json
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Any, Literal

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, JsonValue
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from . import chat_sharing
from .bot_execution import AUTHORITY
from .bot_execution_models import BotSession, BotTurnAuthority
from .bot_models import BotSharedCoordinator, BotSharedMemory
from .contracts import EffectResolution
from .failed_action_attempts import REVIEW_REQUIRED, UNSETTLED_EFFECT_STATES
from .models import Effect, Message, Session, User, now

if TYPE_CHECKING:
    from .database import Database


class EffectReviewStatus(BaseModel):
    model_config = ConfigDict(json_schema_serialization_defaults_required=True)

    receipt_version: str
    phase: Literal["reserved", "dispatched", "unknown", "partial", "legacy"]
    status: Literal["in_progress", "needs_review", "escalated"]
    created_at: str
    escalation_at: str
    can_review: bool
    can_mark_not_executed: bool
    acknowledged_parts: int
    # Provider-specific receipt payloads are intentionally opaque JSON. They
    # remain restricted to eligible reviewers with current conversation access.
    recorded_evidence: JsonValue


def document(database: Database, row: Effect) -> dict[str, Any]:
    value = json.loads(database.security.unseal(row.resolution)) if row.resolution else {}
    if not isinstance(value, dict):
        raise TypeError("The action receipt is not a structured evidence record.")
    return value


def receipt_version(row: Effect) -> str:
    """Opaque snapshot identity, including state and encrypted evidence."""
    return hashlib.sha256(json.dumps([
        row.id, row.state, row.fingerprint, row.resolution, row.settled_at,
    ]).encode()).hexdigest()


def acknowledged_parts(evidence: dict[str, Any]) -> int:
    receipt = evidence.get("receipt")
    progress = receipt.get("progress") if isinstance(receipt, dict) else None
    parts = progress.get("acknowledged_parts") if isinstance(progress, dict) else None
    return len(parts) if isinstance(parts, list) else 0


async def can_review_effect(
    database: Database, db: AsyncSession, actor: User, row: Effect, *, lock: bool = False,
) -> bool:
    """Evidence authority is separate from permission to make a new provider call."""
    link = await db.get(BotSession, row.session_id)
    if link is None:
        return await database.same_person(db, actor, row.actor_id)
    try:
        bot = await database.bots.require(db, actor, link.bot_id, "use", lock=lock)
    except HTTPException as error:
        if error.status_code in {403, 404}:
            return False
        raise
    if await database.same_person(db, actor, row.actor_id):
        return True
    if (
        link.audience != "web" or not (await database.bots.permissions(db, bot, actor)).can_configure
        or await db.get(BotSharedMemory, bot.id) is None
        or await db.get(BotSharedCoordinator, bot.id) is None
    ):
        return False
    binding = await db.get(BotTurnAuthority, row.turn_id)
    if binding is None or binding.bot_id != bot.id:
        return False
    # Inspect the original sealed sharing policy, not current connector access.
    # Grant revocation does not erase evidence; historical isolated input does
    # not acquire broader readers simply because the bot's policy changes.
    authority = AUTHORITY.validate_json(database.security.unseal(binding.authority))
    return (
        authority.bot_id == bot.id and authority.memory_scope == "bot"
        and authority.conversation_scope == "bot" and authority.session_audience == link.audience
    )


def review_status(
    database: Database, row: Effect, *, active: bool, observed_at: datetime | None = None,
) -> EffectReviewStatus:
    evidence = document(database, row)
    phase = evidence.get("connector_phase")
    phase = phase if phase in {"reserved", "dispatched", "unknown", "partial"} else "legacy"
    created = datetime.fromisoformat(row.created_at)
    if created.tzinfo is None:
        # Historical native timestamps are UTC, including older naive rows.
        created = created.replace(tzinfo=UTC)
    escalation = created + timedelta(seconds=database.settings.effect_review_after_seconds)
    observed = observed_at or datetime.now(UTC)
    count = acknowledged_parts(evidence)
    return EffectReviewStatus(
        receipt_version=receipt_version(row), phase=phase,
        status="escalated" if observed >= escalation else
               "in_progress" if active and phase not in {"partial", "unknown"} else "needs_review",
        created_at=row.created_at, escalation_at=escalation.isoformat(),
        can_review=not active, can_mark_not_executed=count == 0,
        acknowledged_parts=count, recorded_evidence=evidence,
    )


class EffectReconciliation:
    def __init__(self, database: Database):
        self.database = database

    async def resolve(self, actor: User, identity: str, body: EffectResolution) -> None:
        database = self.database
        async with database.sessions() as db:
            session_id = await db.scalar(select(Effect.session_id).where(Effect.id == identity))
        if session_id is not None:
            await database.prefetch_session_audiences(actor, [session_id])
        async with database.sessions.begin() as db:
            # Match admission's user -> bot -> session -> effect locking order. Source
            # audience I/O has already been prefetched outside this transaction.
            await database._actor_product_grant(db, actor)
            authorized = await db.scalar(update(User).where(
                User.id == actor.id, User.enabled.is_(True), User.auth_version == actor.auth_version,
            ).values(auth_version=User.auth_version).returning(User.id))
            if authorized is None:
                raise HTTPException(401, "Your access changed. Sign in again.")
            row = await db.get(Effect, identity)
            if row is None or not await can_review_effect(database, db, actor, row, lock=True):
                raise HTTPException(404, "Action not found.")
            session = await database.allowed_session(db, row.session_id, actor, access="contributor")
            locked = await db.scalar(update(Session).where(
                Session.id == row.session_id, Session.deleted.is_(False),
            ).values(revision=Session.revision + 1).returning(Session.id))
            if locked is None:
                raise HTTPException(404, "Conversation not found.")
            await db.refresh(session)
            if session.surface == chat_sharing.SURFACE:
                # Membership edits serialize on this session too. A reviewer
                # may have lost contributor access while waiting for the lock.
                await chat_sharing.require(db, session, actor.id, "contributor")
            row = await db.get(Effect, identity, with_for_update=True, populate_existing=True)
            assert row is not None
            evidence = document(database, row)
            review = evidence.get("review")
            if (
                isinstance(review, dict) and review.get("reviewer") == actor.id
                and review.get("outcome") == body.outcome and review.get("evidence") == body.evidence
                and (
                    review.get("receipt_version") == body.receipt_version
                    or body.receipt_version is None and not row.reconciliation_required
                )
                and row.state == f"reviewed_{body.outcome}"
            ):
                return  # A lost HTTP acknowledgement cannot create a second audit entry.
            if session.active_turn:
                raise HTTPException(409, "Stop or finish the active task before reconciling its actions.")
            if row.state not in UNSETTLED_EFFECT_STATES:
                raise HTTPException(409, "This action already has a recorded outcome.")
            version = receipt_version(row)
            if (
                body.receipt_version is not None and body.receipt_version != version
                or (row.reconciliation_required or row.state == REVIEW_REQUIRED) and body.receipt_version is None
            ):
                raise HTTPException(409, "The action evidence changed. Refresh it before recording a review.")
            if body.outcome == "not_executed" and acknowledged_parts(evidence):
                raise HTTPException(
                    409, "Part of this action is confirmed. Verify the remaining parts; "
                    "the whole action cannot be marked not executed.",
                )
            reviewed_at = now()
            row.state = f"reviewed_{body.outcome}"
            row.resolution = database.security.seal({
                **evidence,
                **({"prior_reviews": [*evidence.get("prior_reviews", []), review]} if review is not None else {}),
                "review": {
                    "reviewer": actor.id, "outcome": body.outcome, "evidence": body.evidence,
                    "receipt_version": version, "reviewed_at": reviewed_at,
                    "reviewer_scope": "requester" if await database.same_person(db, actor, row.actor_id)
                                      else "bot_configurer",
                },
            })
            row.settled_at = reviewed_at
            db.add(Message(
                session_id=row.session_id, turn_id=row.turn_id, author_id=actor.id,
                role="user", identity=(
                    f"effect-resolution:{row.id}:{version}" if review is not None else f"effect-resolution:{row.id}"
                ),
                content=database.security.seal(
                    f"Action reconciliation: {row.tool_name} was "
                    f"{body.outcome.replace('_', ' ')}. Evidence: {body.evidence}"
                ),
            ))
            session.last_grants = None

"""Preserve legacy turn settlement; evidence-required effects stay unresolved."""

from sqlalchemy import and_, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.sql.elements import ColumnElement

from .models import Effect, Turn, now

REVIEW_REQUIRED = "review_required"
UNSETTLED_EFFECT_STATES = ("pending", REVIEW_REQUIRED)
REVIEWED_EFFECT_STATES = ("reviewed_completed", "reviewed_partially_completed", "reviewed_not_executed")
SETTLED_EFFECT_STATES = ("confirmed", "not_dispatched", *REVIEWED_EFFECT_STATES)


def unsettled_effect() -> ColumnElement[bool]:
    """Unresolved evidence, including late corrections to a human review."""
    return Effect.state.in_(UNSETTLED_EFFECT_STATES)


def failed_action_attempt() -> ColumnElement[bool]:
    # Legacy turns release their attempt fence when execution ends. New effects
    # that require reconciliation cannot use a terminal turn as external evidence.
    return and_(
        Effect.reconciliation_required.is_not(True),
        or_(
            Effect.state == "failed",
            Effect.turn_id.in_(select(Turn.id).where(Turn.status.in_(("completed", "failed", "stopped")))),
        ),
    )


async def settle_failed_action_attempts(
    db: AsyncSession, session_id: str, *, accepted_turn_id: str | None = None,
) -> None:
    # Preserve the original arguments and dispatch evidence. "failed" describes
    # the attempt, not proof that its external action completed or did not run.
    # Keeping the row also prevents redelivery from dispatching its identity again.
    ended = failed_action_attempt()
    if accepted_turn_id is not None:
        # A final answer ends tool execution before computer saving completes.
        # Settle its unsuccessful attempts at that boundary, not on the next
        # user message. Deferred approvals do not use this path.
        ended = or_(ended, Effect.turn_id.in_(select(Turn.id).where(
            Turn.id == accepted_turn_id, Turn.session_id == session_id,
            Turn.status == "saving", Turn.result_accepted.is_(True),
            Turn.result_fingerprint.is_not(None), Turn.finished_at.is_not(None),
        )))
    await db.execute(update(Effect).where(
        Effect.session_id == session_id,
        Effect.state == "pending",
        Effect.reconciliation_required.is_not(True),
        ended,
    ).values(state="failed", settled_at=now()))

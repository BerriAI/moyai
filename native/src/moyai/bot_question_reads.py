"""Requester-only projections and exact cancellation of saved bot questions.

The decision is still the immutable native Turn plus its Event lifecycle. These
adapters reuse the ordinary answer endpoint; they never resume a snapshot or
turn an inbox preference into execution authority.
"""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any, Literal

from cryptography.fernet import InvalidToken
from fastapi import APIRouter, Depends, HTTPException, Query, Response
from pydantic import TypeAdapter
from pydantic_ai_harness.ask_user import AskUserRequest
from sqlalchemy import select
from sqlalchemy.orm import load_only

from .api_views import ApiView, PendingRequests
from .bot_clarifications import (
    ANSWERED,
    CANCELLED,
    HELD,
    PENDING,
    POLICY,
    QUESTION_KINDS,
    BotClarifications,
    BotQuestionState,
    Clarification,
    fingerprint,
    identity,
)
from .bot_execution_models import BotSession
from .models import Event, Session, Turn, User
from .product_requester import original_requester
from .questions import ordinary_questions, pending_questions

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

    from .database import Database

QuestionView = Literal["open", "closed", "all"]
CLOSED_REASONS = {
    "requester_cancelled": "You cancelled this question. A later answer will not continue this task.",
    "session_stopped": "This question is no longer active because its chat was stopped.",
    "coordinator_recycled": "This question is no longer active because the bot's chat was restarted.",
}
STALE = "This question can no longer be answered under its original access. Start a new request if it is still needed."


class BotQuestionItem(ApiView):
    turn_id: str
    session_id: str
    created_at: str
    state: BotQuestionState
    summary: str
    reason: str | None
    pending: PendingRequests | None
    can_cancel: bool
    deadline: str | None


class BotQuestionPage(ApiView):
    items: list[BotQuestionItem]
    next_before: str | None
    has_questions: bool


class BotQuestionCancelled(ApiView):
    turn_id: str
    cancelled: Literal[True] = True


def question_filter(view: QuestionView):
    return Event.kind.in_(
        (HELD, PENDING) if view == "open" else (ANSWERED, CANCELLED) if view == "closed" else QUESTION_KINDS,
    )


class BotQuestionReads:
    def __init__(self, database: Database):
        self.database = database

    async def source(self, db: AsyncSession, actor: User, session_id: str) -> Session:
        session = await self.database.allowed_session(db, session_id, actor, metadata_only=True)
        owner = await db.get(BotSession, session_id, populate_existing=True)
        if owner is None or owner.audience != "web" or owner.role != "coordinator":
            raise HTTPException(404, "This chat has no shared bot questions.")
        return session

    async def project(
        self, db: AsyncSession, actor: User, row: Event, turn: Turn, *, include_pending: bool = True,
    ) -> BotQuestionItem | None:
        """Caller verifies session read access before resolving its own requests."""
        if (
            row.kind not in QUESTION_KINDS or row.identity != identity(turn.id)
            or row.turn_id != turn.id or row.session_id != turn.session_id
            or not await self.database.same_person(db, actor, turn.actor_id)
        ):
            return None
        value = Clarification.model_validate_json(self.database.security.unseal(row.content))
        if value.policy != POLICY:
            return None
        # The listing deliberately loads metadata only. Hydrate the original
        # request explicitly after ownership is checked, so authorization never
        # triggers implicit async I/O or reads another requester's checkpoint.
        await db.refresh(turn, attribute_names=list(Turn.__mapper__.column_attrs.keys()))
        pending = pending_questions(self.database, turn)
        if not ordinary_questions(pending) or pending is None:
            return None
        summary = "\n\n".join(
            question.question for call in pending.calls
            for question in AskUserRequest.from_tool_call(call).questions
        )[:2000]
        state: BotQuestionState
        reason = None
        if row.kind == CANCELLED:
            state, reason = "cancelled", CLOSED_REASONS.get(value.closed_reason or "", STALE)
        elif row.kind == ANSWERED:
            state = "expired" if value.resolution == "expired" else "answered"
            reason = (
                "This optional question expired without an answer."
                if state == "expired" else "Your answer was accepted as a new input to the bot."
            )
        else:
            state = "settling" if row.kind == HELD else "pending"
            try:
                await original_requester(self.database, db, actor, turn)
                authorized = await self.database.bot_execution.authorize(db, turn)
                if (
                    authorized is None or fingerprint(self.database, turn) != value.pending_fingerprint
                    or turn.status != ("saving" if row.kind == HELD else "waiting")
                ):
                    raise PermissionError("The question is no longer current.")
            except PermissionError:
                state, reason = "stale", STALE
            except HTTPException as error:
                if error.status_code not in {401, 403, 404, 409}:
                    raise
                state, reason = "stale", STALE
            if state == "settling":
                reason = "The bot is saving this question. You can answer once saving finishes."
        deadline_row = await db.scalar(select(Event).where(Event.identity == f"optional-question:{turn.id}"))
        return BotQuestionItem(
            turn_id=turn.id, session_id=turn.session_id, created_at=row.created_at,
            state=state, summary=summary, reason=reason, can_cancel=state == "pending",
            pending=PendingRequests.model_validate(TypeAdapter(Any).dump_python(pending, mode="json"))
            if state == "pending" and include_pending else None,
            deadline=json.loads(self.database.security.unseal(deadline_row.content))["deadline"]
            if deadline_row is not None and state in {"pending", "settling"} else None,
        )

    async def listing(
        self, actor: User, session_id: str, *, view: QuestionView, before: str | None, limit: int,
    ) -> BotQuestionPage:
        if not 1 <= limit <= 50:
            raise HTTPException(422, "Choose a page size from 1 to 50.")
        await self.database.prefetch_session_audiences(actor, [session_id])
        async with self.database.sessions.begin() as db:
            await self.source(db, actor, session_id)
            query = select(Event, Turn).join(Turn, Turn.id == Event.turn_id).options(load_only(
                Turn.id, Turn.session_id, Turn.actor_id, Turn.status,
            )).where(Event.session_id == session_id, question_filter(view))
            if before is not None:
                try:
                    cursor = json.loads(self.database.security.unseal(before))
                    if (
                        cursor["viewer"] != actor.id or cursor["session"] != session_id
                        or type(cursor["id"]) is not int or cursor["id"] < 1
                    ):
                        raise ValueError("Different question source.")
                except (InvalidToken, ValueError, KeyError, TypeError) as error:
                    raise HTTPException(422, "This question page cursor is invalid.") from error
                query = query.where(Event.id < cursor["id"])
            rows = (await db.execute(query.order_by(Event.id.desc()).limit(limit + 1))).all()
            items = []
            for row, turn in rows[:limit]:
                item = await self.project(db, actor, row, turn)
                if item is not None:
                    items.append(item)
            # Admission and relationship checks can await other stores. Recheck
            # read authority before releasing any question content.
            await self.source(db, actor, session_id)
            return BotQuestionPage(
                items=items,
                has_questions=bool(await db.scalar(select(Event.id).where(
                    Event.session_id == session_id, Event.kind.in_(QUESTION_KINDS),
                ).limit(1))),
                next_before=self.database.security.seal({
                    "viewer": actor.id, "session": session_id, "id": rows[limit - 1][0].id,
                }) if len(rows) > limit else None,
            )

    async def cancel(self, actor: User, session_id: str, turn_id: str) -> BotQuestionCancelled:
        await self.database.prefetch_session_audiences(actor, [session_id])
        async with self.database._admission_session(None) as db:
            await self.source(db, actor, session_id)
            request = (await db.execute(select(Turn.session_id, Turn.actor_id).where(
                Turn.id == turn_id,
            ))).one_or_none()
            if request is None or request.session_id != session_id:
                raise HTTPException(404, "Question not found.")
            if not await self.database.same_person(db, actor, request.actor_id):
                raise HTTPException(403, "Only the original requester may cancel this question.")
            turn = await db.get(Turn, turn_id)
            if turn is None:
                raise HTTPException(404, "Question not found.")
            original = await original_requester(self.database, db, actor, turn)
            await BotClarifications(self.database).cancel(db, original, turn)
        return BotQuestionCancelled(turn_id=turn_id)


def routes(runtime, actor) -> APIRouter:
    router = APIRouter()
    service = BotQuestionReads(runtime.database)

    @router.get("/api/sessions/{session_id}/questions", operation_id="listSessionBotQuestions")
    async def listing(
        session_id: str, response: Response, view: QuestionView = "open",
        before: str | None = Query(None, max_length=2000),
        limit: int = Query(30, ge=1, le=50), user: User = Depends(actor),
    ) -> BotQuestionPage:
        response.headers["Cache-Control"] = "no-store"
        return await service.listing(user, session_id, view=view, before=before, limit=limit)

    @router.delete(
        "/api/sessions/{session_id}/questions/{turn_id}", operation_id="cancelSessionBotQuestion",
    )
    async def cancel(session_id: str, turn_id: str, user: User = Depends(actor)) -> BotQuestionCancelled:
        try:
            return await service.cancel(user, session_id, turn_id)
        except PermissionError as error:
            raise HTTPException(409, "This question is no longer active. Refresh before responding.") from error

    return router

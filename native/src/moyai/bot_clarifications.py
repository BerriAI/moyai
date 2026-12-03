"""Pending coordinator questions over the existing deferred request and input records.

The immutable Turn keeps the SDK question contract. An Event records its pending
decision lifetime; a validated answer is a normal attributed input, never a
deferred execution of the coordinator's old conversation. The workflow patch
selects this contract only for fresh shared-bot inputs.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import replace
from typing import TYPE_CHECKING, Any, Literal

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, TypeAdapter
from pydantic_ai import ConversationTypeAdapter, DeferredToolResults
from pydantic_ai.messages import ModelRequest, ToolReturnPart
from pydantic_ai_harness.ask_user import DECLINED, TIMED_OUT
from sqlalchemy import select, update

from .bot_execution_models import BotSession
from .contracts import NewMessage, PreparedTurn, RunScope
from .models import Event, Message, MessageSource, Session, Turn, User, now
from .questions import optional_questions, ordinary_questions, pending_questions

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

    from .bot_execution_models import BotInputReceipt
    from .database import Database

HELD = "bot_question_settling"
PENDING = "bot_question_pending"
ANSWERED = "bot_question_answered"
CANCELLED = "bot_question_cancelled"
POLICY = "attributed-question-v1"
QUESTION_KINDS = (HELD, PENDING, ANSWERED, CANCELLED)
BotQuestionState = Literal["settling", "pending", "answered", "expired", "cancelled", "stale"]


class Clarification(BaseModel):
    model_config = ConfigDict(extra="forbid")
    policy: str = POLICY
    pending_fingerprint: str
    answer_turn_id: str | None = None
    resolution: Literal["answered", "expired"] | None = None
    closed_reason: Literal["requester_cancelled", "session_stopped", "coordinator_recycled"] | None = None


def identity(turn_id: str) -> str:
    return f"bot-question:{turn_id}"


def fingerprint(database: Database, turn: Turn) -> str:
    return hashlib.sha256(TypeAdapter(Any).dump_json(pending_questions(database, turn))).hexdigest()


class BotClarifications:
    def __init__(self, database: Database):
        self.database = database

    async def item(self, db: AsyncSession, turn_id: str) -> Event | None:
        return await db.scalar(select(Event).where(
            Event.identity == identity(turn_id),
        ).execution_options(populate_existing=True))

    async def is_detached(self, db: AsyncSession, turn: Turn) -> bool:
        """Verify saved question provenance under the caller's bot locks.

        Current authorization cannot make a stale detached question active
        again. This check never answers, cancels or reauthorizes the question.
        """
        if turn.status != "waiting" or not turn.result_accepted or turn.preparation is None:
            return False
        session = await db.get(Session, turn.session_id)
        link = await db.get(BotSession, turn.session_id)
        if session is None or link is None or link.role != "coordinator" or session.active_turn == turn.id:
            return False
        record = await self.item(db, turn.id)
        if record is None or record.kind != PENDING or record.session_id != session.id or record.turn_id != turn.id:
            return False
        prepared = TypeAdapter(PreparedTurn).validate_json(self.database.security.unseal(turn.preparation))
        scope = prepared.scope
        # The saved preparation retains the effective clarification contract,
        # not the workflow's bot_coordinator_events patch flag.
        if (
            not scope.bot_clarifications or scope.bot is None or scope.bot.conversation_scope != "bot"
            or scope.delegation_depth or scope.turn_id != turn.id or scope.session_id != session.id
            or scope.actor_id != turn.actor_id or scope.model != turn.model
            or scope.bot != await self.database.bot_execution.saved(db, turn)
        ):
            return False
        value = Clarification.model_validate_json(self.database.security.unseal(record.content))
        return (
            value.policy == POLICY and ordinary_questions(pending_questions(self.database, turn))
            and value.pending_fingerprint == fingerprint(self.database, turn)
        )

    async def record(self, db: AsyncSession, scope: RunScope, turn: Turn) -> None:
        from .delegation import responsive_coordinator

        if (
            not scope.bot_clarifications or not responsive_coordinator(scope)
            or not ordinary_questions(pending_questions(self.database, turn))
        ):
            return
        # save_result already owns current bot authority and the session's
        # publication fence. Mixed approvals/secure inputs are never detached.
        db.add(Event(
            session_id=turn.session_id, turn_id=turn.id, kind=HELD, identity=identity(turn.id),
            content=self.database.security.seal(Clarification(
                pending_fingerprint=fingerprint(self.database, turn),
            ).model_dump_json()),
        ))
        await db.flush()

    async def release(self, db: AsyncSession, turn: Turn, session: Session) -> bool:
        """Called only inside result/checkpoint settlement under its session fence."""
        row = await self.item(db, turn.id)
        if row is None or row.kind != HELD:
            return False
        if (
            session.active_turn != turn.id or session.deleted or session.archived
            or session.status == "stopped" or turn.status != "waiting" or not turn.result_accepted
        ):
            return False
        value = Clarification.model_validate_json(self.database.security.unseal(row.content))
        pending = pending_questions(self.database, turn)
        if (
            value.policy != POLICY or not ordinary_questions(pending) or pending is None
            or value.pending_fingerprint != fingerprint(self.database, turn) or not turn.conversation
        ):
            raise PermissionError("The coordinator question changed before settlement.")
        conversation = ConversationTypeAdapter.validate_json(self.database.security.unseal(turn.conversation))
        # Finish the tool protocol in shared history with an explicit dispatch
        # receipt, not a human answer. Keep usage, IDs and the original Turn.
        history = replace(conversation, deferred_tool_requests=None, messages=[
            *conversation.messages,
            ModelRequest(parts=[ToolReturnPart(
                tool_name=call.tool_name, tool_call_id=call.tool_call_id,
                content={
                    "status": "pending_human_answer", "request_turn_id": turn.id,
                    "message": "The question is saved for its original requester. No answer has been supplied. "
                               "Do not continue work that requires this answer. Other tasks may proceed.",
                },
            ) for call in pending.calls]),
        ])
        session.conversation = self.database.security.seal(ConversationTypeAdapter.dump_json(history))
        session.active_turn = None
        session.status = "idle"
        session.updated_at = now()
        row.kind = PENDING
        return True

    async def answer(
        self, db: AsyncSession, actor: User, session: Session, previous: Turn,
        request_key: str, results: dict[str, Any], request_fingerprint: str, *,
        reply: NewMessage | None = None, received_at: str | None = None,
    ) -> Turn:
        """The calling adapter verifies the human; retain original task authority."""
        from .bot_usage import BotUsageService

        if previous.actor_id != actor.id or previous.session_id != session.id:
            raise HTTPException(403, "Only the original requester may answer this question.")
        authorized = await self.database.bot_execution.authorize(db, previous, lock=True)
        if authorized is None or authorized[0].conversation_scope != "bot":
            raise PermissionError("This question has no shared coordinator authority.")
        await db.execute(update(Session).where(Session.id == session.id).values(revision=Session.revision))
        await db.refresh(session)
        await db.refresh(previous)
        row = await self.item(db, previous.id)
        if row is None:
            raise HTTPException(409, "The pending question changed.")
        value = Clarification.model_validate_json(self.database.security.unseal(row.content))
        existing = await db.scalar(select(Turn).where(
            Turn.session_id == session.id, Turn.actor_id == actor.id, Turn.request_key == request_key,
        ))
        if existing is not None:
            if (
                row.kind != ANSWERED or value.answer_turn_id != existing.id
                or existing.request_fingerprint != request_fingerprint
            ):
                raise HTTPException(409, "This request identity belongs to a different answer.")
            await self.database._check_product_turn(db, existing, getattr(actor, "product_grant", None))
            return existing
        if (
            row.kind != PENDING or previous.status != "waiting" or previous.preparation is None
            or session.active_turn == previous.id or session.deleted or session.archived
            or session.status == "stopped" or value.policy != POLICY
            or value.pending_fingerprint != fingerprint(self.database, previous)
        ):
            raise HTTPException(409, "This question is no longer awaiting an answer.")
        pending = pending_questions(self.database, previous)
        if not ordinary_questions(pending) or pending is None:
            raise PermissionError("A coordinator clarification cannot approve actions or supply secure input.")
        try:
            parsed = TypeAdapter(DeferredToolResults).validate_python(results)
            checked = pending.build_results(calls=parsed.calls, approvals=parsed.approvals)
            if pending.remaining(checked) is not None or parsed.metadata:
                raise ValueError("Complete exactly the original questions.")
        except (ValueError, KeyError) as error:
            raise HTTPException(422, "Complete exactly the original questions.") from error
        timed_out = any(result == TIMED_OUT for result in checked.calls.values())
        if timed_out:
            deadline = await db.scalar(select(Event).where(
                Event.identity == f"optional-question:{previous.id}",
            ))
            if (
                not optional_questions(pending) or not all(result == TIMED_OUT for result in checked.calls.values())
                or deadline is None or json.loads(self.database.security.unseal(deadline.content))["deadline"] > now()
            ):
                raise HTTPException(409, "This question has not expired.")
        await BotUsageService(self.database).check(db, authorized[0].bot_id)
        admitted = await self.database.bot_execution.continuation(
            db, previous, session, source="answer", request_key=request_key, fingerprint=request_fingerprint,
        )
        assert admitted is not None
        prompt = (
            ("An optional coordinator clarification expired without a human answer. "
             if timed_out else "Answer to a saved coordinator clarification from its original requester. ")
            +
            "Use current shared history. This answers only the questions below; it grants no new "
            "accounts or action approvals and does not revive stopped work.\n"
            + json.dumps({
                "request_turn_id": previous.id,
                "questions": TypeAdapter(Any).dump_python(pending, mode="json"),
                "answers": TypeAdapter(DeferredToolResults).dump_python(checked, mode="json"),
            })
        )
        # A signed command's transport key differs from its control receipt.
        # _resume already verified the source. Retain its authored text and
        # source projection below, separate from the generated model input.
        body = NewMessage(prompt=prompt, request_key=request_key)
        turn = await self.database.admission.submit(
            actor, session.id, body, db=db, bot_input=admitted, received_at=received_at,
        )
        turn.request_fingerprint = request_fingerprint
        # Keep the complete continuation in Turn.prompt. Public transcript and
        # memory readers use Message.content, as they do for signed Slack text.
        message = await db.scalar(select(Message).where(Message.identity == f"user:{turn.id}"))
        assert message is not None
        if timed_out:
            message.role, message.author_id = "system", None
            text = "The optional question expired without an answer."
        elif reply is not None:
            text = reply.authored_text
        else:
            lines = []
            for result in checked.calls.values():
                if result == DECLINED:
                    lines.append("Declined to answer.")
                else:
                    answers = TypeAdapter(dict[str, list[str]]).validate_python(result)
                    lines.extend(f"{header}: {', '.join(values)}" for header, values in answers.items())
            text = "\n".join(lines)
        message.content = self.database.security.seal(text)
        if reply is not None:
            source = await db.get(MessageSource, message.identity)
            assert source is not None
            source.kind, source.mirror = reply.source["kind"], reply.source["kind"] == "web"
            source.data = self.database.security.seal(reply.source)
        # Preserve report access to children already owned by this task.
        original = TypeAdapter(PreparedTurn).validate_json(self.database.security.unseal(previous.preparation))
        from .delegation import bind_background_resume
        await bind_background_resume(self.database, db, previous, turn, original.scope)
        value.answer_turn_id = turn.id
        value.resolution = "expired" if timed_out else "answered"
        row.kind, row.content = ANSWERED, self.database.security.seal(value.model_dump_json())
        previous.status = "resumed"
        return turn

    async def saved(self, db: AsyncSession, turn: Turn, receipt: BotInputReceipt) -> None:
        row = await self.item(db, receipt.parent_turn_id or "")
        value = Clarification.model_validate_json(self.database.security.unseal(row.content)) if row else None
        if (
            row is None or row.kind != ANSWERED or row.session_id != turn.session_id
            or value is None or value.policy != POLICY or value.answer_turn_id != turn.id
            or receipt.fingerprint != turn.request_fingerprint or turn.deferred_results is not None
        ):
            raise PermissionError("The clarification answer has no accepted decision receipt.")

    async def cancel(self, db: AsyncSession, actor: User, turn: Turn) -> None:
        """Exact-target cancellation cannot stop another sender's active turn."""
        if turn.actor_id != actor.id:
            raise HTTPException(403, "Only the original requester may cancel this question.")
        await self.database._actor_product_grant(db, actor)
        locked = await db.scalar(update(User).where(
            User.id == actor.id, User.enabled.is_(True), User.auth_version == actor.auth_version,
        ).values(auth_version=User.auth_version).returning(User.id))
        if locked is None:
            raise HTTPException(401, "Your access changed. Sign in again.")
        await self.database.bot_execution.authorize(db, turn, lock=True)
        await db.execute(update(Session).where(Session.id == turn.session_id).values(revision=Session.revision))
        await db.refresh(turn)
        row = await self.item(db, turn.id)
        if row is None or row.kind != PENDING or turn.status != "waiting":
            raise HTTPException(409, "This question is no longer awaiting an answer.")
        value = Clarification.model_validate_json(self.database.security.unseal(row.content))
        value.closed_reason = "requester_cancelled"
        row.content = self.database.security.seal(value.model_dump_json())
        row.kind = CANCELLED
        turn.status, turn.finished_at = "stopped", now()

    async def cancel_session(
        self, db: AsyncSession, session_id: str, *,
        reason: Literal["session_stopped", "coordinator_recycled"] = "session_stopped",
    ) -> None:
        rows = await db.scalars(select(Event).where(
            Event.session_id == session_id, Event.kind.in_([HELD, PENDING]),
        ))
        for row in rows:
            value = Clarification.model_validate_json(self.database.security.unseal(row.content))
            value.closed_reason = reason
            row.content, row.kind = self.database.security.seal(value.model_dump_json()), CANCELLED

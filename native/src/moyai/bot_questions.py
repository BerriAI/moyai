"""Release settled web questions; answers are new inputs under their original authority."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any

from fastapi import HTTPException
from pydantic import TypeAdapter
from pydantic_ai import DeferredToolRequests, DeferredToolResults
from pydantic_ai_harness.ask_user import (
    DECLINED,
    AskUserAnswer,
    AskUserRequest,
    AskUserResponse,
    ask_user_result,
)
from sqlalchemy import and_, select, update
from sqlalchemy.orm import load_only
from sqlalchemy.sql.elements import ColumnElement
from sqlalchemy.sql.selectable import Exists

from .bot_account_contracts import account_request
from .bot_creation_proposals import single_proposal
from .bot_execution_models import BotInputReceipt, BotSession
from .contracts import NewMessage, PreparedTurn, RunScope
from .models import Event, Message, Session, Turn, User, now
from .questions import can_reply_with_text, optional_questions, pending_questions

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

    from .database import Database

VERSION = "moyai-web-bot-questions-v1"
PARKED = "bot_question_parked"
REQUESTS = TypeAdapter(DeferredToolRequests)
RESULTS = TypeAdapter(DeferredToolResults)


def parked_question_event() -> ColumnElement[bool]:
    """Join only the small immutable question published by settlement."""
    return and_(
        Event.kind == PARKED, Event.identity == "bot-question:" + Turn.id,
        Event.turn_id == Turn.id, Event.session_id == Turn.session_id,
    )


def parked_question() -> Exists:
    return select(Event.id).where(parked_question_event()).correlate(Turn).exists()


async def eligible(
    db: AsyncSession, scope: RunScope, pending: DeferredToolRequests | None,
) -> bool:
    if (
        not scope.bot_questions or scope.bot is None or scope.delegation_depth
        or scope.delegation_generated or scope.swarm_id or scope.background_agents
        or scope.bot.slack is not None or scope.bot.peer is not None or scope.bot.promise is not None
        or pending is None or not (
            (can_reply_with_text(pending) and not optional_questions(pending)
             and pending.calls[0].args_as_dict().get("required", True) is True)
            or (scope.can_propose_bots and single_proposal(pending))
            or (scope.bot_account_requests and account_request(pending) is not None)
        )
    ):
        return False
    owner = await db.get(BotSession, scope.session_id)
    source = await db.get(BotInputReceipt, scope.bot.input_id)
    return bool(
        owner and owner.role == "coordinator" and owner.audience == "web"
        and source and (source.source in {"web", "answer", "account_consent"} or (single_proposal(pending) and source.source == "approval"))
    )


async def release(database: Database, db: AsyncSession, turn: Turn, session: Session, scope: RunScope) -> None:
    """Caller owns settlement's session fence; never release a live computer early."""
    pending = pending_questions(database, turn)
    if not await eligible(db, scope, pending) or pending is None:
        raise PermissionError("The saved web question changed before settlement.")
    try:
        await database.bot_execution.authorize(db, turn, scope=scope)
    except (PermissionError, HTTPException) as error:
        if isinstance(error, HTTPException) and error.status_code not in {401, 403, 404, 409}:
            raise
        turn.status = "stopped"
    else:
        # Preserve the computer checkpoint's conversation digest. Fresh input
        # preparation already repairs pending calls without executing them.
        db.add(Event(
            session_id=session.id, turn_id=turn.id, kind=PARKED,
            identity=f"bot-question:{turn.id}", content=database.security.seal(REQUESTS.dump_json(pending)),
        ))
    session.active_turn, session.status, session.updated_at = None, "idle", now()


async def saved_answer(db: AsyncSession, turn: Turn, parent: Turn) -> None:
    """An answer receipt cannot be relabelled as approval or unrelated web work."""
    if (
        parent.session_id != turn.session_id or parent.status != "resumed" or turn.deferred_results is not None
        or not await db.scalar(select(Turn.id).where(Turn.id == parent.id, parked_question()))
    ):
        raise PermissionError("The bot answer has no settled question provenance.")


def question_reply(previous: Turn, pending: DeferredToolRequests, results: dict[str, Any]) -> tuple[str, str]:
    try:
        parsed = RESULTS.validate_python(results)
        checked = pending.build_results(calls=parsed.calls, approvals=parsed.approvals)
        if pending.remaining(checked) is not None or parsed.metadata:
            raise ValueError("Complete exactly the original question.")
        value = checked.calls[pending.calls[0].tool_call_id]
        text = "Declined to answer."
        if value != DECLINED:
            values = TypeAdapter(dict[str, list[str]]).validate_python(value)
            request = AskUserRequest.from_tool_call(pending.calls[0])
            question = request.questions[0]
            if set(values) != {question.header} or not values[question.header]:
                raise ValueError("Answer the original question.")
            items = values[question.header]
            selected = all(item in {option.label for option in question.options} for item in items)
            if not selected and len(items) != 1:
                raise ValueError("Use one custom answer.")
            response = AskUserResponse(answers=(AskUserAnswer(
                header=question.header, selected=tuple(items) if selected else (),
                custom_answer=None if selected else items[0],
            ),))
            if ask_user_result(request, response) != value:
                raise ValueError("The answer changed during validation.")
            text = f"{question.header}: {', '.join(items)}"
    except (ValueError, KeyError) as error:
        raise HTTPException(422, "Complete exactly the original question.") from error
    prompt = (
        "The original requester answered this saved question. Continue only that request using current "
        "conversation history. This answer grants no new accounts or action approvals and does not "
        "restore the old computer or replay earlier tools.\n"
        + json.dumps({
            "request_turn_id": previous.id,
            "questions": REQUESTS.dump_python(pending, mode="json"),
            "answers": RESULTS.dump_python(checked, mode="json"),
        }, ensure_ascii=False)
    )
    return text, prompt


async def answer(
    database: Database, db: AsyncSession, actor: User, session: Session, previous: Turn,
    request_key: str, results: dict[str, Any], fingerprint: str, *,
    reply: NewMessage | None, received_at: str | None, creation_outcome: str | None,
) -> Turn:
    """Called after _resume's requester, duplicate, product and grant validation."""
    admitted = await database.bot_execution.continuation(
        db, previous, session, source="answer", request_key=request_key, fingerprint=fingerprint,
    )
    if admitted is None:
        raise PermissionError("A parked question requires its original bot authority.")
    await db.execute(update(Session).where(Session.id == session.id).values(revision=Session.revision))
    await db.refresh(session)
    await db.refresh(previous)
    record = await db.scalar(select(Event).join(Turn, parked_question_event()).where(Turn.id == previous.id))
    if (
        record is None or previous.status != "waiting" or session.active_turn == previous.id
        or session.deleted or session.archived or session.status == "stopped" or previous.preparation is None
    ):
        raise HTTPException(409, "This question is no longer awaiting an answer.")
    pending = REQUESTS.validate_json(database.security.unseal(record.content))
    original = TypeAdapter(PreparedTurn).validate_json(database.security.unseal(previous.preparation))
    if pending != pending_questions(database, previous) or not await eligible(db, original.scope, pending):
        raise PermissionError("The original question cannot be replaced.")
    if single_proposal(pending):
        if creation_outcome is None or reply is not None:
            raise HTTPException(422, "Review the proposed private bot in the approval form.")
        text = creation_outcome
        prompt = f"The original requester reviewed the bot proposal in turn {previous.id}. {text} Continue the original request."
    else:
        text, prompt = question_reply(previous, pending, results)
    claimed = await db.scalar(update(Turn).where(
        Turn.id == previous.id, Turn.status == "waiting",
    ).values(status="resumed").returning(Turn.id))
    if claimed is None:
        raise HTTPException(409, "Another answer already resumed this question.")
    turn = await database.admission.submit(
        actor, session.id, NewMessage(prompt=prompt, request_key=request_key),
        db=db, bot_input=admitted, received_at=received_at,
    )
    turn.request_fingerprint = fingerprint
    message = await db.scalar(select(Message).where(Message.identity == f"user:{turn.id}"))
    assert message is not None
    message.content = database.security.seal(reply.authored_text if reply is not None else text)
    return turn


async def requester_questions(
    database: Database, db: AsyncSession, actor: User, scope: ColumnElement[bool],
    *, limit: int | None = None,
) -> tuple[dict[str, DeferredToolRequests], bool]:
    """Chat loads a small preview; inbox passes IDs from its own bounded page."""
    query = select(Turn, Event.content).join(Event, parked_question_event()).where(
        scope, Turn.actor_id == actor.id, Turn.status == "waiting",
    ).options(load_only(Turn.id, Turn.session_id, Turn.actor_id, Turn.model, Turn.connections,
                        Turn.status, Turn.deferred_results, Turn.request_fingerprint)).order_by(Event.id.desc())
    rows = (await db.execute(query.limit(limit + 1) if limit is not None else query)).all()
    result = {}
    for turn, content in reversed(rows[:limit]):
        try:
            await database.bot_execution.authorize(db, turn)
        except PermissionError:
            continue
        except HTTPException as error:
            if error.status_code not in {401, 403, 404, 409}:
                raise
            continue
        result[turn.id] = REQUESTS.validate_json(database.security.unseal(content))
    return result, limit is not None and len(rows) > limit

"""Materialize only the private bot definition the original requester reviewed."""

from __future__ import annotations

from datetime import datetime, timedelta
from typing import TYPE_CHECKING, Any

from fastapi import HTTPException
from pydantic import TypeAdapter
from pydantic_ai import DeferredToolRequests, DeferredToolResults
from pydantic_ai.messages import ToolCallPart

from .bot_contracts import BotCreate, BotDefinition
from .bot_execution_models import BotInputReceipt, BotSession
from .contracts import ExecutionContext, RunScope
from .models import Session, Turn, User, now
from .questions import pending_questions

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

    from .database import Database

TOOL_NAME = "propose_bot_creation"


def definition(call: ToolCallPart) -> BotDefinition:
    return BotDefinition.model_validate(call.args_as_dict())


def single_proposal(pending: DeferredToolRequests) -> bool:
    return not pending.calls and len(pending.approvals) == 1 and pending.approvals[0].tool_name == TOOL_NAME


def interactive(scope: RunScope) -> bool:
    if (scope.delegation_depth or scope.delegation_generated or scope.background_agents or scope.swarm_id
        or scope.goal_generation is not None or scope.responsibility_id or scope.attention or scope.discovery
        or scope.attention_judgment or scope.guest is not None):
        return False
    if scope.bot is None:
        return scope.authority == ExecutionContext("private", "web")
    return (scope.bot.audience == "web" and scope.bot.slack is None and scope.bot.peer is None
            and scope.bot.promise is None)


async def requester_chat(database: Database, db: AsyncSession, scope: RunScope, session: Session) -> bool:
    if not interactive(scope):
        return False
    if scope.bot is None:
        return (session.surface == "web" and session.visibility == "private" and session.owner_id == scope.actor_id
                and await database.human_origin(db, scope) is not None)
    owner = await db.get(BotSession, session.id)
    source = await db.get(BotInputReceipt, scope.bot.input_id)
    if (not owner or owner.role != "coordinator" or owner.audience != "web"
        or not source or source.sender_id != scope.actor_id):
        return False
    if source.source == "approval":
        return await database.human_origin(db, scope) is not None
    return source.source in {"web", "answer", "account_consent"}


async def apply_decisions(
    database: Database, db: AsyncSession, actor: User, session: Session, previous: Turn,
    scope: RunScope, results: dict[str, Any], reviewed: dict[str, bool] | None,
) -> str | None:
    if not results.get("approvals"):
        return None
    pending = pending_questions(database, previous)
    if pending is None:
        return None
    proposals = [call for call in pending.approvals if call.tool_name == TOOL_NAME]
    if not proposals:
        return None
    try:
        parsed = TypeAdapter(DeferredToolResults).validate_python(results)
        checked = pending.build_results(calls=parsed.calls, approvals=parsed.approvals)
        if pending.remaining(checked) is not None or parsed.metadata:
            raise ValueError("The original requests require complete, unmodified results.")
        if reviewed is None or any(
            call.tool_call_id not in reviewed or checked.approvals[call.tool_call_id] is not reviewed[call.tool_call_id]
            for call in proposals
        ):
            raise HTTPException(403, "Review this bot proposal in its original web conversation.")
    except (KeyError, ValueError) as error:
        raise HTTPException(422, "Review the original bot definition and all pending decisions.") from error
    if (not scope.can_propose_bots or scope.actor_id != actor.id or scope.session_id != session.id
        or scope.turn_id != previous.id or not await requester_chat(database, db, scope, session)):
        raise HTTPException(403, "This proposal requires the original requester's interactive web chat.")
    if scope.bot is not None:
        await database.bot_execution.authorize(db, previous, scope=scope, lock=True)
    assert reviewed is not None
    outcome = "Declined the proposed bot."
    for call in proposals:
        if reviewed[call.tool_call_id]:
            deadline = datetime.fromisoformat(previous.finished_at or previous.created_at) + timedelta(days=7)
            if datetime.fromisoformat(now()) >= deadline:
                raise HTTPException(409, "This bot proposal expired. Request a fresh proposal or decline it.")
            try:
                proposal = definition(call)
            except ValueError as error:
                raise HTTPException(422, "This bot definition is invalid. Request a fresh proposal.") from error
            identity = database.security.object_id(f"{previous.id}:{call.tool_call_id}".encode())
            await database.bots.create_in(db, actor, BotCreate(**proposal.model_dump(), request_key=f"proposal:{identity}"))
            outcome = "Created the proposed private bot."
    return outcome if single_proposal(pending) else None

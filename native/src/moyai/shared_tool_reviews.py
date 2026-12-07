"""Review each shared-chat tool call under the contributor's own live permissions."""
from __future__ import annotations

import hashlib
import json
from typing import TYPE_CHECKING

from fastapi import HTTPException
from pydantic import TypeAdapter
from pydantic_ai import DeferredToolRequests, DeferredToolResults
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from .billing.workspace_policy import require_tool_owner, shared_web_chat
from .connection_policy import ConnectionPolicy
from .contracts import ApprovalReply, Grant, PreparedTurn
from .models import Event, Session, Turn, User
from .product_requester import bound_requester

if TYPE_CHECKING:
    from .database import Database


def reviewable(session: Session, turn: Turn, pending: DeferredToolRequests | None) -> bool:
    return bool(shared_web_chat(session) and turn.tool_ownership and pending and pending.approvals)


async def decisions(database: Database, db: AsyncSession, turn: Turn) -> dict[str, bool]:
    events = await db.scalars(select(Event.content).where(Event.turn_id == turn.id, Event.kind == "shared_tool_review"))
    return {call: approved for event in events for call, approved in
            json.loads(database.security.unseal(event))["decisions"].items()}


async def visible_requests(database: Database, db: AsyncSession, session: Session, turn: Turn, user: User,
                           pending: DeferredToolRequests, saved: dict[str, bool]) -> DeferredToolRequests | None:
    """Show only calls this contributor may decide, including their arguments and metadata."""
    await database._actor_product_grant(db, user)
    await database.allowed_session(db, session.id, user, access="contributor")
    await require_tool_owner(database, db, turn)
    remaining = pending.remaining(pending.build_results(approvals=saved))
    if remaining is None:
        return None
    requester = await database.same_person(db, user, turn.actor_id)
    if not remaining.approvals:
        return remaining if requester else None
    if not turn.preparation:
        return None
    scope = TypeAdapter(PreparedTurn).validate_json(database.security.unseal(turn.preparation)).scope
    creator_mode = turn.tool_ownership == "session_creator"
    owner = await database.same_person(db, user, turn.tool_actor_id)
    accessible: dict[str, bool] = {}
    visible = []
    for call in remaining.approvals:
        grant_id = (pending.metadata.get(call.tool_call_id) or {}).get("moyai_connection_id")
        matches: list[Grant] = []
        for grant in scope.grants:
            prefix = f"{grant.kind}_{grant.id[:8]}_"
            named_tool_allowed = call.tool_name.startswith(prefix) and ConnectionPolicy.model_validate(
                grant.policy
            ).allows(call.tool_name[len(prefix):])
            github_connection = grant_id == grant.id and grant.kind == "github" and call.tool_name.startswith("github_")
            if named_tool_allowed or github_connection:
                matches.append(grant)
        if not matches:
            # Personal consent, account setup and other unbound requests retain
            # their originating human's specialized authorization checks.
            if requester and not grant_id and not call.tool_name.startswith("github_"):
                visible.append(call)
            continue
        if len(matches) != 1 or (creator_mode and not owner):
            continue
        grant = matches[0]
        if grant.id not in accessible:
            try:
                current = await database.resolve_grants(db, turn.tool_actor_id if owner else user.id, [grant.id],
                                                        shared_session=True, surface="web", personal_mcp=True)
            except HTTPException as error:
                if error.status_code not in {403, 404}:
                    raise
                current = []
            accessible[grant.id] = current == [grant]
        if accessible[grant.id]:
            visible.append(call)
    if not visible:
        return None
    ids = {call.tool_call_id for call in visible}
    return DeferredToolRequests(approvals=visible, metadata={k: v for k, v in remaining.metadata.items() if k in ids})


async def submit(database: Database, user: User, session_id: str, body: ApprovalReply,
                 pending: DeferredToolRequests, received_at: str) -> Turn | None:
    """Commit decisions and the last decision's continuation under the same session fence."""
    digest = hashlib.sha256(json.dumps([body.turn_id, user.id, body.request_key]).encode()).hexdigest()
    identity = f"shared-tool-review:{digest}"
    async with database.sessions.begin() as db:
        await database._actor_product_grant(db, user)
        await database.allowed_session(db, session_id, user, access="contributor")
        await db.execute(update(Session).where(Session.id == session_id).values(revision=Session.revision))
        session = await db.get(Session, session_id, populate_existing=True)
        turn = await db.get(Turn, body.turn_id)
        if session is None or turn is None or turn.session_id != session_id or not reviewable(session, turn, pending):
            raise HTTPException(409, "This tool review is unavailable.")
        await database.allowed_session(db, session_id, user, access="contributor")
        receipt = await db.scalar(select(Event).where(Event.identity == identity))
        if receipt is not None:
            previous = json.loads(database.security.unseal(receipt.content))
            if previous["decisions"] != body.approvals or body.answers or body.browser_logins:
                raise HTTPException(409, "This request already recorded a different decision.")
            return await db.get_one(Turn, previous["result"])
        saved = await decisions(database, db, turn)
        if not body.approvals and saved.keys() == {call.tool_call_id for call in pending.approvals} and pending.calls:
            return None  # The original requester now answers the remaining personal requests.
        if turn.status != "waiting" or session.active_turn != turn.id or session.status != "waiting":
            raise HTTPException(409, "Another response already resolved this request.")
        allowed = await visible_requests(database, db, session, turn, user, pending, saved)
        if (not body.approvals or body.answers or body.browser_logins or allowed is None or
            not body.approvals.keys() <= {call.tool_call_id for call in allowed.approvals}):
            raise HTTPException(403, "You can only review pending calls for tools you may use.")
        original = await bound_requester(database, db, turn)
        await database.execution_session(db, session.id, original, turn=turn)
        result = turn
        answers = pending.build_results(approvals={**saved, **body.approvals})
        event = Event(session_id=session.id, turn_id=turn.id, kind="shared_tool_review", identity=identity,
                      content=database.security.seal({"reviewer_id": user.id, "decisions": body.approvals, "result": turn.id}))
        db.add(event)
        await db.flush()
        if pending.remaining(answers) is None:
            result = await database.resume(original, session.id, turn.id, identity,
                TypeAdapter(DeferredToolResults).dump_python(answers, mode="json"),
                received_at=received_at, reviewed_bot_decisions=body.approvals, transaction=db)
            event.content = database.security.seal({"reviewer_id": user.id, "decisions": body.approvals, "result": result.id})
        return result

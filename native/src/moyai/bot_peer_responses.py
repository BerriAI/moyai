"""Original human replies through a peer task's admitted source conversation.

This is an input adapter for native deferred results. It grants neither target
membership nor authority to a model to answer on a person's behalf.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from cryptography.fernet import InvalidToken
from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import TypeAdapter
from pydantic_ai import DeferredToolResults
from sqlalchemy import and_, literal, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from .api_views import ApiView, PendingRequests, TurnView, turn_view
from .bot_authority import BotExecutionAuthority
from .bot_clarifications import PENDING
from .bot_clarifications import identity as question_identity
from .bot_execution_models import BotInputReceipt, BotSession
from .bot_models import Bot
from .contracts import ApprovalReply
from .deferred_answers import answer_results
from .models import Event, Session, Turn, User
from .product_requester import original_requester
from .product_slack_controls import deferred

if TYPE_CHECKING:
    from .database import Database


MAX_ANCESTORS = 1024
ANCESTRY_SOURCES = ("peer", "approval", "delegation", "answer")
SECURE_INPUT = "This task needs a secure input that cannot be completed through another bot yet."


class BotPeerPending(ApiView):
    turn_id: str
    bot_id: str
    bot_name: str
    pending: PendingRequests | None
    blocked_reason: str | None


class BotPeerPendingPage(ApiView):
    items: list[BotPeerPending]
    next_before: str | None


@dataclass(frozen=True)
class BotPeerResume:
    source_session_id: str
    caller: User
    body: ApprovalReply


class BotPeerResponses:
    def __init__(self, database: Database):
        self.database = database

    async def _source(self, db: AsyncSession, user: User, session_id: str) -> None:
        await self.database.allowed_session(db, session_id, user)
        link = await db.get(BotSession, session_id)
        if link is None or link.audience != "web":
            raise HTTPException(404, "This conversation has no web bot requests.")

    async def _resolve(
        self, db: AsyncSession, user: User, source_session_id: str, turn_id: str,
    ) -> tuple[Turn, User, BotExecutionAuthority]:
        await self._source(db, user, source_session_id)
        turn = await db.get(Turn, turn_id, populate_existing=True)
        if turn is None or turn.session_id == source_session_id:
            raise HTTPException(404, "This request does not belong to the source conversation.")
        actor = await original_requester(self.database, db, user, turn)
        checked = await self.database.bot_execution.authorize(db, turn)
        if checked is None or checked[0].peer is None or checked[0].audience != "web":
            raise HTTPException(404, "This request has no admitted peer source.")
        # Follow only native input receipts. A later ordinary human message in
        # the target's shared coordinator cannot inherit this capability.
        current, seen, crossed_peer = turn, set(), False
        for _ in range(MAX_ANCESTORS):
            if current.id in seen or current.actor_id != actor.id:
                break
            seen.add(current.id)
            if current.session_id == source_session_id:
                if crossed_peer:
                    await self.database.bot_execution.authorize(db, current)
                    return turn, actor, checked[0]
                break
            receipt = await db.scalar(select(BotInputReceipt).where(BotInputReceipt.turn_id == current.id))
            if receipt is None or receipt.source not in ANCESTRY_SOURCES:
                break
            # A descendant's admission does not validate an intermediate
            # answer's committed clarification receipt. Reuse the native
            # proof and live authority checks before traversing that link.
            if (
                receipt.source == "answer" and current.id != turn.id
                and await self.database.bot_execution.authorize(db, current) is None
            ):
                raise PermissionError("A peer answer requires its original admitted bot authority.")
            crossed_peer |= receipt.source == "peer"
            parent = await db.get(Turn, receipt.parent_turn_id) if receipt.parent_turn_id else None
            if parent is None:
                break
            current = parent
        raise HTTPException(404, "This request does not belong to the source conversation.")

    def _results(self, turn: Turn, body: ApprovalReply) -> dict[str, Any]:
        pending = deferred(self.database, turn)
        if body.browser_logins or any(call.tool_name != "ask_user_question" for call in pending.calls):
            raise HTTPException(409, SECURE_INPUT)
        return TypeAdapter(DeferredToolResults).dump_python(answer_results(pending, body), mode="json")

    async def pending(
        self, user: User, source_session_id: str, *, before: str | None = None, limit: int = 30,
    ) -> BotPeerPendingPage:
        if not 1 <= limit <= 50:
            raise HTTPException(422, "Choose a page size from 1 to 50.")
        async with self.database.sessions.begin() as db:
            await self._source(db, user, source_session_id)
            decision = aliased(Event)
            detached = select(decision.id).where(
                decision.turn_id == Turn.id, decision.session_id == Turn.session_id,
                decision.identity == question_identity("") + Turn.id, decision.kind == PENDING,
            ).exists()
            # Start at waiting tasks attributed to this conversation's senders,
            # then walk indexed receipt identities
            # backwards. No transcripts, checkpoints or bot directory are loaded
            # by this query. The bounded page is still authorized item by item.
            ancestry = select(
                Turn.id.label("target_id"), Turn.id.label("ancestor_id"), literal(0).label("depth"),
            ).join(Session, Session.id == Turn.session_id).join(
                BotSession, BotSession.session_id == Session.id,
            ).where(
                Turn.status == "waiting",
                or_(and_(Session.active_turn == Turn.id, Session.status == "waiting"), detached),
                BotSession.audience == "web", Turn.session_id != source_session_id,
                Turn.actor_id.in_(select(Turn.actor_id).where(Turn.session_id == source_session_id)),
            ).cte("peer_pending_ancestry", recursive=True)
            ancestor = aliased(Turn)
            ancestry = ancestry.union_all(select(
                ancestry.c.target_id, BotInputReceipt.parent_turn_id, ancestry.c.depth + 1,
            ).join(BotInputReceipt, BotInputReceipt.turn_id == ancestry.c.ancestor_id).join(
                ancestor, ancestor.id == ancestry.c.ancestor_id,
            ).where(
                ancestry.c.depth < MAX_ANCESTORS - 1, ancestor.session_id != source_session_id,
                BotInputReceipt.source.in_(ANCESTRY_SOURCES),
                BotInputReceipt.parent_turn_id.is_not(None),
            ))
            roots = select(ancestry.c.target_id).join(
                ancestor, ancestor.id == ancestry.c.ancestor_id,
            ).where(ancestor.session_id == source_session_id)
            query = select(Turn).where(Turn.id.in_(roots))
            if before:
                try:
                    cursor = json.loads(self.database.security.unseal(before))
                    if cursor["source"] != source_session_id or cursor["viewer"] != user.id:
                        raise ValueError("Different source.")
                    created_at, identity = cursor["created_at"], cursor["id"]
                    if not isinstance(created_at, str) or not isinstance(identity, str):
                        raise TypeError("Invalid cursor.")
                except (InvalidToken, ValueError, KeyError, TypeError) as error:
                    raise HTTPException(422, "This request page cursor is invalid.") from error
                query = query.where(or_(
                    Turn.created_at < created_at, (Turn.created_at == created_at) & (Turn.id < identity),
                ))
            rows = list(await db.scalars(query.order_by(Turn.created_at.desc(), Turn.id.desc()).limit(limit + 1)))
            items = []
            for row in rows[:limit]:
                try:
                    turn, _, authority = await self._resolve(db, user, source_session_id, row.id)
                except PermissionError:
                    continue
                except HTTPException as error:
                    if error.status_code not in {401, 403, 404}:
                        raise
                    continue
                pending = deferred(self.database, turn)
                secure = any(call.tool_name != "ask_user_question" for call in pending.calls)
                bot = await db.get(Bot, authority.bot_id)
                assert bot is not None
                items.append(BotPeerPending(
                    turn_id=turn.id, bot_id=bot.id, bot_name=bot.name,
                    pending=None if secure else PendingRequests.model_validate(
                        TypeAdapter(Any).dump_python(pending, mode="json"),
                    ),
                    blocked_reason=SECURE_INPUT if secure else None,
                ))
            last = rows[limit - 1] if len(rows) > limit else None
            return BotPeerPendingPage(
                items=items, next_before=self.database.security.seal({
                    "source": source_session_id, "viewer": user.id, "created_at": last.created_at, "id": last.id,
                }) if last else None,
            )

    async def answer(
        self, user: User, source_session_id: str, body: ApprovalReply, *, received_at: str | None = None,
    ) -> Turn:
        async with self.database._admission_session(None) as db:
            turn, actor, authority = await self._resolve(db, user, source_session_id, body.turn_id)
            # Match native admission's user-before-bot lock order. Peer mutations
            # lock bot IDs in sorted order; hold the entire captured path through
            # the resume CAS so a revoked intermediate edge cannot be restored.
            locked = await db.scalar(update(User).where(
                User.id == actor.id, User.enabled.is_(True), User.auth_version == actor.auth_version,
            ).values(auth_version=User.auth_version).returning(User.id))
            if locked is None:
                raise HTTPException(401, "Your access changed. Sign in again.")
            assert authority.peer is not None
            await db.scalars(select(Bot).where(
                Bot.id.in_(authority.peer.path),
            ).order_by(Bot.id).with_for_update())
            results = self._results(turn, body)
            request_key = "peer-answer:" + hashlib.sha256(
                f"{source_session_id}:{body.request_key}".encode(),
            ).hexdigest()
            fingerprint = hashlib.sha256(json.dumps(
                {"previous": turn.id, "results": results}, sort_keys=True,
            ).encode()).hexdigest()
            return await self.database._resume(
                actor, turn.session_id, turn.id, request_key, results, fingerprint,
                received_at=received_at, transaction=db,
                peer_control=BotPeerResume(source_session_id, user, body),
            )

    async def resume_session(
        self, db: AsyncSession, proof: BotPeerResume, actor: User, session_id: str,
        previous_id: str, results: dict[str, Any],
    ) -> Session:
        turn, original, _ = await self._resolve(db, proof.caller, proof.source_session_id, previous_id)
        if (
            original.id != actor.id or turn.session_id != session_id or proof.body.turn_id != previous_id
            or self._results(turn, proof.body) != results
        ):
            raise PermissionError("A peer response cannot replace its original human, task or deferred results.")
        return await self.database.execution_session(db, session_id, actor, turn=turn)


def routes(runtime, actor) -> APIRouter:
    router = APIRouter()
    service = BotPeerResponses(runtime.database)

    @router.get("/api/sessions/{session_id}/peer-requests", operation_id="listSessionPeerRequests")
    async def pending(
        session_id: str, response: Response, before: str | None = Query(None, max_length=2000),
        limit: int = Query(30, ge=1, le=50), user: User = Depends(actor),
    ) -> BotPeerPendingPage:
        response.headers["Cache-Control"] = "no-store"
        return await service.pending(user, session_id, before=before, limit=limit)

    @router.post("/api/sessions/{session_id}/peer-answers", status_code=202, operation_id="createSessionPeerAnswer")
    async def answer(
        session_id: str, body: ApprovalReply, request: Request, user: User = Depends(actor),
    ) -> TurnView:
        try:
            resumed = await service.answer(user, session_id, body, received_at=request.state.moyai_received_at)
        except PermissionError as error:
            raise HTTPException(403, "Bot access changed. Refresh the conversation before responding.") from error
        return TurnView.model_validate(turn_view(resumed))

    return router

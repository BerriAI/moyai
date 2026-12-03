"""Source-side peer request consent; target approval stays in BotPeerRequests."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Literal
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from .bot_configuration_proposals import source_fence
from .bot_contracts import BotInput, BotOutput
from .bot_execution_models import BotSession
from .bot_models import Bot
from .bot_peer_request_contracts import BotPeerRequestEdit, BotPeerRequestStatus
from .contracts import RunScope
from .effect_identity import effect_identity
from .models import Event, Session, Turn, User, now
from .workspace_recovery import locked_scope

if TYPE_CHECKING:
    from .database import Database

PREFIX = "bot-peer-proposal:"
PENDING = "bot_peer_proposal.pending"
KINDS = tuple("bot_peer_proposal." + state for state in ("pending", "applied", "declined", "cancelled", "stale"))
MAX_PENDING = 10


class BotPeerProposalInput(BotInput):
    target_bot_id: UUID
    action: Literal["request", "cancel"]
    reason: str = Field(default="", max_length=1000)


class BotPeerProposalReceipt(BotOutput):
    id: str
    bot_id: str
    state: Literal["pending", "applied", "declined", "cancelled", "stale"]
    reason: str


class BotPeerProposal(BotPeerProposalReceipt):
    request: BotPeerProposalInput
    request_revision: int
    bot_revision: int
    session_id: str
    turn_id: str
    requester_id: str
    created_at: str
    expires_at: str
    resolved_at: str | None = None
    resolved_by: str | None = None
    result: BotPeerRequestStatus | None = None


class BotPeerProposalPage(BotOutput):
    proposals: list[BotPeerProposal]
    next_before: int | None


class BotPeerProposalDecision(BotInput):
    decision: Literal["approve", "decline", "cancel"]
    acknowledge_audience: bool = False


class BotPeerProposals:
    def __init__(self, database: Database):
        self.database = database

    def load(self, event: Event) -> BotPeerProposal:
        return BotPeerProposal.model_validate_json(self.database.security.unseal(event.content))

    def save(self, event: Event, value: BotPeerProposal) -> None:
        event.kind = "bot_peer_proposal." + value.state
        event.content = self.database.security.seal(value.model_dump_json())

    def close(
        self, event: Event, value: BotPeerProposal,
        state: Literal["applied", "declined", "cancelled", "stale"], reason: str, actor_id: str | None = None,
    ) -> BotPeerProposal:
        value = value.model_copy(update={
            "state": state, "reason": reason, "resolved_at": now(), "resolved_by": actor_id,
        })
        self.save(event, value)
        return value

    @staticmethod
    def receipt(value: BotPeerProposal) -> BotPeerProposalReceipt:
        return BotPeerProposalReceipt(id=value.id, bot_id=value.bot_id, state=value.state, reason=value.reason)

    async def event(self, db: AsyncSession, bot_id: str, identity: str) -> Event:
        event = await db.scalar(select(Event).join(
            BotSession, BotSession.session_id == Event.session_id,
        ).where(BotSession.bot_id == bot_id, Event.identity == PREFIX + identity, Event.kind.in_(KINDS)))
        if event is None:
            raise HTTPException(404, "Bot connection proposal not found.")
        return event

    async def refresh(self, db: AsyncSession, event: Event, value: BotPeerProposal, bot: Bot) -> BotPeerProposal:
        """Caller owns the source Bot fence; no previous actor locks here."""
        if value.state != "pending":
            return value
        if bot.state != "active" or bot.revision != value.bot_revision:
            return self.close(event, value, "stale", "The source bot changed. Request a new proposal.")
        if datetime.fromisoformat(value.expires_at) <= datetime.now(UTC):
            return self.close(event, value, "stale", "This proposal expired. Request a new proposal.")
        current = await self.database.bot_peer_requests._status(db, bot.id, str(value.request.target_bot_id))
        if current.revision != value.request_revision or current.state == "granted":
            return self.close(event, value, "stale", "The connection request changed. Review its current state.")
        return value

    async def propose(
        self, scope: RunScope, run_id: str | None, call_id: str, body: BotPeerProposalInput,
    ) -> BotPeerProposalReceipt:
        if (
            not scope.bot_clarifications or not scope.bot_coordinator_events or scope.bot is None
            or scope.bot.conversation_scope != "bot" or scope.bot.peer is not None
            or scope.delegation_depth or scope.delegation_generated
            or run_id != scope.root_run_id or not call_id
        ):
            raise HTTPException(403, "Only this bot's shared coordinator can propose a connection request.")
        identity = effect_identity(scope.turn_id, run_id, call_id)
        async with self.database.sessions.begin() as db:
            _, turn = await locked_scope(self.database, db, scope, status="running")
            link = await db.get(BotSession, turn.session_id)
            if (
                link is None or link.role not in {"coordinator", "slack"}
                or await self.database.human_origin(db, scope) is None
            ):
                raise HTTPException(403, "A connection proposal needs an attributed human input.")
            bot = await db.get(Bot, scope.bot.bot_id)
            assert bot is not None
            if str(body.target_bot_id) == bot.id:
                raise HTTPException(422, "Choose another bot.")
            previous = await db.scalar(select(Event).where(Event.identity == PREFIX + identity))
            if previous is not None:
                value = self.load(previous)
                if value.request != body:
                    raise HTTPException(409, "This tool call already proposed a different connection request.")
                return self.receipt(value)
            pending = list(await db.scalars(select(Event).join(
                BotSession, BotSession.session_id == Event.session_id,
            ).where(BotSession.bot_id == bot.id, Event.kind == PENDING).limit(MAX_PENDING)))
            active = [await self.refresh(db, event, self.load(event), bot) for event in pending]
            if sum(value.state == "pending" for value in active) >= MAX_PENDING:
                raise HTTPException(409, "Review or cancel an existing connection proposal before adding another.")
            current = await self.database.bot_peer_requests._status(db, bot.id, str(body.target_bot_id))
            if current.state == "granted":
                raise HTTPException(409, "This bot already has a connection. Send a fresh message to use it.")
            if body.action == "request" and current.state == "pending":
                raise HTTPException(409, "A connection request is already pending. Review or cancel that request first.")
            if body.action == "cancel" and current.state != "pending":
                raise HTTPException(409, "There is no pending connection request to cancel.")
            value = BotPeerProposal(
                id=identity, bot_id=bot.id, state="pending",
                reason="Waiting for source-side consent from someone with Can configure.",
                request=body, request_revision=current.revision, bot_revision=bot.revision,
                session_id=turn.session_id, turn_id=turn.id, requester_id=turn.actor_id,
                created_at=now(), expires_at=(datetime.now(UTC) + timedelta(days=7)).isoformat(),
            )
            event = Event(session_id=turn.session_id, turn_id=turn.id, identity=PREFIX + identity)
            self.save(event, value)
            db.add(event)
            return self.receipt(value)

    async def listing(
        self, actor: User, bot_id: str, *, before: int | None = None, limit: int = 20,
    ) -> BotPeerProposalPage:
        limit = min(50, max(1, limit))
        async with self.database.sessions.begin() as db:
            bot = await self.database.bots.require(db, actor, bot_id, "configure", lock=True)
            query = select(Event).join(BotSession, BotSession.session_id == Event.session_id).where(
                BotSession.bot_id == bot_id, Event.kind.in_(KINDS),
            )
            if before is not None:
                query = query.where(Event.id < before)
            rows = list(await db.scalars(query.order_by(Event.id.desc()).limit(limit + 1)))
            page = rows[:limit]
            return BotPeerProposalPage(
                proposals=[await self.refresh(db, event, self.load(event), bot) for event in page],
                next_before=page[-1].id if len(rows) > limit else None,
            )

    async def decide(
        self, actor: User, bot_id: str, identity: str, body: BotPeerProposalDecision,
    ) -> BotPeerProposal:
        async with self.database.sessions.begin() as db:
            await self.database.bots._actor(db, actor, lock=True)
            await self.database.bots.require(db, actor, bot_id, "configure")
            event = await self.event(db, bot_id, identity)
            value = self.load(event)
            source_invalid = False
            if value.state == "pending":
                turn = await db.get(Turn, value.turn_id)
                try:
                    if turn is None:
                        raise PermissionError("The source input is unavailable.")
                    await source_fence(self.database, db, turn)
                except (HTTPException, PermissionError) as error:
                    if isinstance(error, HTTPException) and error.status_code not in {401, 403, 404, 409}:
                        raise
                    source_invalid = True
            bot = await self.database.bots.require(db, actor, bot_id, "configure", lock=True)
            # Stop uses Session→Event. Refresh only after that same fence, so
            # a duplicate cannot overwrite an applied/closed receipt after a
            # previous decision advanced the source bot's revision.
            await db.scalar(select(Session.id).where(Session.id == value.session_id).with_for_update())
            await db.refresh(event)
            value = self.load(event)
            if value.state != "pending":
                return value
            if source_invalid:
                return self.close(event, value, "stale", "The original request's authority or lifecycle changed.")
            value = await self.refresh(db, event, value, bot)
            if value.state != "pending":
                return value
            if body.decision != "approve":
                return self.close(
                    event, value, "declined" if body.decision == "decline" else "cancelled",
                    "The source-side proposal was closed without changing access.", actor.id,
                )
            result = await self.database.bot_peer_requests.edit_in(
                db, actor, bot.id, str(value.request.target_bot_id), BotPeerRequestEdit(
                    revision=value.request_revision, action=value.request.action,
                    reason=value.request.reason, acknowledge_audience=body.acknowledge_audience,
                ),
            )
            value.result = result
            return self.close(
                event, value, "applied",
                "The connection request was recorded. Target-side approval is still required."
                if value.request.action == "request" else "The connection request was cancelled.",
                actor.id,
            )


def routes(database: Database, actor_dependency) -> APIRouter:
    service = database.bot_peer_requests.proposals
    router = APIRouter(prefix="/api/bots/{bot_id}/peer-proposals")

    @router.get("", operation_id="listBotPeerProposals")
    async def listing(
        bot_id: str, before: int | None = Query(default=None, ge=1), limit: int = Query(default=20, ge=1, le=50),
        actor: User = Depends(actor_dependency),
    ) -> BotPeerProposalPage:
        return await service.listing(actor, bot_id, before=before, limit=limit)

    @router.post("/{proposal_id}", operation_id="decideBotPeerProposal")
    async def decide(
        bot_id: str, proposal_id: str, body: BotPeerProposalDecision, actor: User = Depends(actor_dependency),
    ) -> BotPeerProposal:
        return await service.decide(actor, bot_id, proposal_id, body)

    return router

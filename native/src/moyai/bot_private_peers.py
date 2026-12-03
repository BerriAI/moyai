"""Automatic creator-private grants after SDK output and before fresh admission.

The output tool records intent only. The existing dispatcher applies it once
both bots are quiescent. Grant, new attributed input and transition receipt
commit together; the old SDK run never receives expanded authority.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Any, Literal, cast
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import delete, func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from .bot_configuration_proposals import admission_pending, source_fence
from .bot_contracts import BotOutput
from .bot_execution import BotInputTransition
from .bot_execution import authority_digest as digest
from .bot_execution_models import BotInputReceipt, BotSession, BotTurnAuthority
from .bot_models import Bot
from .bot_peer_contracts import BotPeerAdd, BotPeerAvailable, BotPrivatePeerChoices
from .bot_peer_models import BotPeerGrant, BotPrivatePeerPending
from .bot_private_audience import ancestors, private_pair, require_private
from .contracts import NewMessage, RunScope
from .inbound_events import InboundEvent
from .models import Event, Message, Turn, User, now
from .workspace_recovery import locked_scope

if TYPE_CHECKING:
    from .bot_authority import BotExecutionAuthority
    from .database import Database

PREFIX = "bot-private-peer:"
PENDING = "bot_private_peer.pending"
APPLIED = "bot_private_peer.applied"
STALE = "bot_private_peer.stale"
KINDS = (PENDING, APPLIED, STALE)
MAX_PER_INPUT = 8


class PrivatePeerIntent(BotOutput):
    policy: Literal["private-creator-v1"] = "private-creator-v1"
    target_bot_id: str
    source_bot_id: str
    source_revision: int
    target_revision: int
    root_turn_id: str
    parent_authority_digest: str


class PrivatePeerTransition(BotInputTransition):
    grant_id: str
    grant_revision: int


class PrivatePeerRecord(BotOutput):
    intent: PrivatePeerIntent
    state: Literal["pending", "applied", "stale"] = "pending"
    reason: str = "Waiting for the current run and existing bot work to settle."
    expires_at: str
    resolved_at: str | None = None
    result: PrivatePeerTransition | None = None


def eligible(scope: RunScope, run_id: str | None) -> bool:
    return bool(
        scope.bot_clarifications and scope.bot_coordinator_events and scope.bot
        and scope.bot.conversation_scope == "bot" and scope.bot.audience == "web"
        and scope.bot.slack is None and scope.bot.peer is None and scope.bot.promise is None
        and not scope.delegation_depth and not scope.delegation_generated
        and scope.swarm_id is None and scope.goal_generation is None
        and run_id == scope.root_run_id
    )


class BotPrivatePeers:
    def __init__(self, database: Database):
        self.database = database

    def _load(self, event: Event) -> PrivatePeerRecord:
        return PrivatePeerRecord.model_validate_json(self.database.security.unseal(event.content))

    def _save(self, event: Event, value: PrivatePeerRecord) -> None:
        event.kind = "bot_private_peer." + value.state
        event.content = self.database.security.seal(value.model_dump_json())

    async def _owner(self, db: AsyncSession, scope: RunScope) -> Bot:
        await self.database.authorize_scope(scope, db=db)
        bot = await db.get(Bot, scope.bot.bot_id) if scope.bot else None
        link = await db.get(BotSession, scope.session_id)
        if (
            bot is None or bot.owner_id != scope.actor_id or link is None or link.role != "coordinator"
            or link.bot_id != bot.id or await self.database.human_origin(db, scope) is None
        ):
            raise HTTPException(403, "Automatic private connections require the creator's attributed request.")
        return bot

    async def available(self, scope: RunScope) -> bool:
        if not eligible(scope, scope.root_run_id):
            return False
        try:
            async with self.database.sessions() as db:
                bot = await self._owner(db, scope)
                await require_private(db, scope.actor_id, await ancestors(db, {bot.id}))
            return True
        except (PermissionError, HTTPException) as error:
            if isinstance(error, HTTPException) and error.status_code >= 500:
                raise
            return False

    async def choices(self, scope: RunScope, run_id: str | None) -> BotPrivatePeerChoices:
        if not eligible(scope, run_id):
            raise HTTPException(403, "Private bot discovery requires the creator's current coordinator.")
        async with self.database.sessions.begin() as db:
            await locked_scope(self.database, db, scope, status="running")
            source = await self._owner(db, scope)
            await require_private(db, scope.actor_id, await ancestors(db, {source.id}))
            connected = select(BotPeerGrant.target_bot_id).where(
                BotPeerGrant.source_bot_id == source.id, BotPeerGrant.revoked.is_(False),
            )
            rows = list(await db.scalars(select(Bot).where(
                Bot.owner_id == scope.actor_id, Bot.id != source.id,
                Bot.state.in_(("active", "paused")), Bot.id.not_in(connected),
            ).order_by(Bot.name, Bot.id).limit(51)))
            items = []
            for row in rows[:50]:
                try:
                    await require_private(db, scope.actor_id, await ancestors(db, {row.id}))
                except HTTPException as error:
                    if error.status_code != 409:
                        raise
                    continue
                items.append(BotPeerAvailable.model_validate({
                    "id": row.id, "name": row.name, "description": row.description, "state": row.state,
                }))
            return BotPrivatePeerChoices(items=items, truncated=len(rows) > 50)

    async def request(self, scope: RunScope, run_id: str | None, target_id: UUID) -> str:
        if not eligible(scope, run_id):
            raise HTTPException(403, "Only the creator's current coordinator can connect private bots.")
        async with self.database.sessions.begin() as db:
            source = await self._owner(db, scope)
            turn = await db.get(Turn, scope.turn_id)
            assert turn is not None
            # Same source identity -> actor -> bot -> session ordering as admission.
            await self.database._check_product_turn(db, turn, scope.product_grant)
            await db.execute(update(User).where(User.id == scope.actor_id).values(auth_version=User.auth_version))
            pair = await private_pair(db, scope.actor_id, source.id, str(target_id))
            session, turn = await locked_scope(self.database, db, scope, status="running")
            existing = await db.scalar(select(Event).where(Event.identity == PREFIX + turn.id))
            if existing is not None:
                value = self._load(existing)
                if value.intent.target_bot_id != str(target_id):
                    raise HTTPException(409, "This run already requested a different private connection.")
                return value.reason
            granted = await db.scalar(select(BotPeerGrant.id).where(
                BotPeerGrant.source_bot_id == source.id, BotPeerGrant.target_bot_id == str(target_id),
                BotPeerGrant.revoked.is_(False),
            ))
            if granted is not None:
                raise HTTPException(409, "This bot is already connected. Use its admitted peer tools or send a fresh message.")
            root = turn.connector_budget_root or turn.id
            count = await db.scalar(select(func.count()).select_from(Event).join(Turn, Turn.id == Event.turn_id).where(
                Event.kind.in_(KINDS), or_(Turn.id == root, Turn.connector_budget_root == root),
            ))
            if count is not None and count >= MAX_PER_INPUT:
                raise HTTPException(409, "This input reached its automatic connection limit. Review remaining access in Sharing.")
            binding = await db.get(BotTurnAuthority, turn.id)
            assert binding is not None
            value = PrivatePeerRecord(
                intent=PrivatePeerIntent(
                    target_bot_id=str(target_id), source_bot_id=source.id,
                    source_revision=pair.source.revision, target_revision=pair.target.revision,
                    root_turn_id=root, parent_authority_digest=digest(self.database.security.unseal(binding.authority)),
                ),
                expires_at=(datetime.now(UTC) + timedelta(days=7)).isoformat(),
            )
            event = Event(session_id=session.id, turn_id=turn.id, identity=PREFIX + turn.id)
            self._save(event, value)
            db.add(event)
            await db.flush()
            db.add(BotPrivatePeerPending(event_id=event.id))
            return (
                "Preparing the private bot connection. Moyai will continue this request automatically "
                "after existing work settles. No connection has been granted yet."
            )

    async def apply(self, event_id: int) -> Turn | None:
        try:
            return await self._apply(event_id)
        except (PermissionError, HTTPException) as error:
            if admission_pending(error):
                return None
            if isinstance(error, HTTPException) and error.status_code >= 500:
                raise
            # Any partial grant/admission rolled back before closing the intent.
            async with self.database.sessions.begin() as db:
                event = await db.get(Event, event_id, with_for_update=True)
                if event is not None and event.kind == PENDING:
                    value = self._load(event)
                    value.state, value.resolved_at = "stale", now()
                    value.reason = (
                        str(error.detail) if isinstance(error, HTTPException)
                        else "The original request's authority or lifecycle changed. Review access in Sharing."
                    )
                    self._save(event, value)
                    db.add(Message(
                        session_id=event.session_id, turn_id=event.turn_id, role="system",
                        identity=event.identity + ":outcome",
                        content=self.database.security.seal("Automatic connection was not applied. " + value.reason),
                    ))
                await db.execute(delete(BotPrivatePeerPending).where(BotPrivatePeerPending.event_id == event_id))
            return None

    async def _apply(self, event_id: int) -> Turn | None:
        async with self.database._admission_session(None) as db:
            event = await db.get(Event, event_id)
            if event is None or event.kind != PENDING:
                await db.execute(delete(BotPrivatePeerPending).where(BotPrivatePeerPending.event_id == event_id))
                return None
            value = self._load(event)
            if datetime.fromisoformat(value.expires_at) <= datetime.now(UTC):
                raise HTTPException(409, "The private connection request expired. Review access in Sharing.")
            turn = await db.get(Turn, event.turn_id)
            if turn is None:
                raise PermissionError("The source request is unavailable.")
            original = await db.get(BotTurnAuthority, turn.id)
            if (
                original is None or original.bot_id != value.intent.source_bot_id
                or digest(self.database.security.unseal(original.authority)) != value.intent.parent_authority_digest
                or (turn.connector_budget_root or turn.id) != value.intent.root_turn_id
                or event.session_id != turn.session_id
            ):
                raise PermissionError("The private connection lost its original input authority.")
            if turn.status in {"failed", "stopped"}:
                raise PermissionError("The source request stopped or failed.")
            if turn.status != "completed" or not turn.result_accepted:
                return None
            grant = await self.database._saved_product_grant(db, turn)
            await self.database._check_product_turn(db, turn, grant)
            actor = await db.scalar(update(User).where(
                User.id == turn.actor_id, User.enabled.is_(True),
            ).values(auth_version=User.auth_version).returning(User))
            if actor is None:
                raise PermissionError("The original creator is unavailable.")
            cast(Any, actor).product_grant = grant
            pair = await private_pair(db, actor.id, value.intent.source_bot_id, value.intent.target_bot_id)
            await source_fence(self.database, db, turn)
            # Stop and duplicate dispatch own this same Session -> Event fence.
            await db.refresh(event, with_for_update=True)
            if event.kind != PENDING:
                return None
            value = self._load(event)
            if (
                datetime.fromisoformat(value.expires_at) <= datetime.now(UTC)
                or pair.source.revision != value.intent.source_revision
                or pair.target.revision != value.intent.target_revision
            ):
                raise HTTPException(409, "The private connection request expired or a bot changed. Review access in Sharing.")
            if await self.database.bot_execution.has_live_work(db, {pair.source.id, pair.target.id}):
                return None
            result = await self.database.bot_peers._grant(db, actor, pair.source, pair.target, BotPeerAdd(
                target_bot_id=UUID(pair.target.id), revision=pair.source.revision, target_revision=pair.target.revision,
            ), private_pair=pair)
            body = NewMessage.from_event(InboundEvent(
                source="peer_connect", sender_id=actor.id, deduplication_key=event.identity,
                text=f'Connected your private bot "{pair.target.name}". Continuing the original request.',
                model_context=(
                    "\nThis is a host-generated continuation, not a new human instruction. "
                    "Use current shared history to continue the creator's request from source turn "
                    + turn.id + ". The new peer grant is now captured in this input. "
                    "Do not repeat completed actions or reset the original task's limits."
                ),
                provenance={"source_turn_id": turn.id, "target_bot_id": pair.target.id},
            ), mode="when_idle")
            following, transition = await self.database.bot_execution.continue_after_configuration(
                db, actor, pair.source, turn, body, source="peer_connect",
                fingerprint=digest(value.intent.model_dump_json().encode()),
            )
            value.state, value.reason, value.resolved_at = "applied", "Connected; the original request is queued to continue.", now()
            value.result = PrivatePeerTransition(
                **transition.model_dump(), grant_id=result.id, grant_revision=result.revision,
            )
            self._save(event, value)
            await db.execute(delete(BotPrivatePeerPending).where(BotPrivatePeerPending.event_id == event_id))
            return following

    async def saved(
        self, db: AsyncSession, turn: Turn, authority: BotExecutionAuthority,
        receipt: BotInputReceipt, link: BotSession,
    ) -> None:
        event = await db.scalar(select(Event).where(
            Event.identity == PREFIX + (receipt.parent_turn_id or ""), Event.kind == APPLIED,
        ))
        if event is None:
            raise PermissionError("Private connection continuation has no committed transition.")
        value = self._load(event)
        result = value.result
        if result is None:
            raise PermissionError("Private connection continuation has no committed transition.")
        origin = await self.database.bot_execution.saved_transition(db, turn, authority, receipt, link, event, result)
        if (
            value.intent.source_bot_id != link.bot_id
            or authority.peer is not None or authority.slack is not None or authority.promise is not None
            or receipt.request_key != "peer_connect-message:" + event.identity
            or receipt.fingerprint != digest(value.intent.model_dump_json().encode())
            or value.intent.parent_authority_digest != origin.authority_digest
            or origin.root_turn_id != value.intent.root_turn_id
        ):
            raise PermissionError("Private connection continuation cannot replace its saved authority or lineage.")

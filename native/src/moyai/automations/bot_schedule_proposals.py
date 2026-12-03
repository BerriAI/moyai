"""Typed bot schedule decisions within the canonical automation writer.

The encrypted Event is the review record; Operation is the mutation receipt.
There is no waiting agent run, SDK approval resume, or second schedule executor.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Annotated, Literal

from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from ..bot_configuration_proposals import source_fence
from ..bot_execution_models import BotSession
from ..bot_models import Bot
from ..contracts import RunScope
from ..effect_identity import effect_identity
from ..models import Event, Turn, now
from ..product_identity import ProductGrant, ProductPrincipal
from ..workspace_recovery import locked_scope
from .product_automations import (
    AUTOMATION_ID,
    AutomationDefinition,
    Mutation,
    ProductAutomationDefinition,
    ProductAutomationMutationResult,
    Save,
    _definition,
    mutation_fingerprint,
)

if TYPE_CHECKING:
    from .product_automations import ProductAutomationService

PREFIX = "bot-schedule-proposal:"
PENDING = "bot_schedule_proposal.pending"
STATES = ("pending", "applied", "declined", "cancelled", "stale")
KINDS = tuple("bot_schedule_proposal." + state for state in STATES)
MAX_PENDING = 10
LIFETIME = timedelta(days=7)
ProposalState = Literal["pending", "applied", "declined", "cancelled", "stale"]


class ProposalModel(BaseModel):
    model_config = ConfigDict(extra="forbid", json_schema_serialization_defaults_required=True)


class BotScheduleCreate(ProposalModel):
    action: Literal["create"]
    definition: AutomationDefinition


class BotScheduleUpdate(ProposalModel):
    action: Literal["update"]
    automation_id: str = Field(pattern=AUTOMATION_ID)
    revision: int = Field(ge=1)
    definition: AutomationDefinition


class BotScheduleStateChange(ProposalModel):
    action: Literal["enable", "pause", "retire"]
    automation_id: str = Field(pattern=AUTOMATION_ID)
    revision: int = Field(ge=1)


ScheduleIntent = Annotated[
    BotScheduleCreate | BotScheduleUpdate | BotScheduleStateChange, Field(discriminator="action"),
]


class BotScheduleProposalInput(ProposalModel):
    intent: ScheduleIntent
    supersedes: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")


class BotScheduleProposalReceipt(ProposalModel):
    id: str
    bot_id: str
    state: ProposalState
    reason: str


class BotScheduleProposal(BotScheduleProposalReceipt):
    request: BotScheduleProposalInput
    definition: ProductAutomationDefinition
    bot_revision: int
    session_id: str
    turn_id: str
    requester_id: str
    created_at: str
    expires_at: str
    resolved_at: str | None = None
    resolved_by: str | None = None
    result: ProductAutomationMutationResult | None = None


class BotScheduleProposalPage(ProposalModel):
    proposals: list[BotScheduleProposal]
    next_before: int | None


class BotScheduleDecision(ProposalModel):
    decision: Literal["approve", "decline", "cancel"]


def target(intent: ScheduleIntent) -> str | None:
    return None if isinstance(intent, BotScheduleCreate) else intent.automation_id


class BotScheduleProposals:
    def __init__(self, service: ProductAutomationService):
        self.service, self.database = service, service.database

    def _load(self, event: Event) -> BotScheduleProposal:
        return BotScheduleProposal.model_validate_json(self.database.security.unseal(event.content))

    @staticmethod
    def _receipt(value: BotScheduleProposal) -> BotScheduleProposalReceipt:
        return BotScheduleProposalReceipt(id=value.id, bot_id=value.bot_id, state=value.state, reason=value.reason)

    def _save(self, event: Event, value: BotScheduleProposal) -> None:
        event.kind = "bot_schedule_proposal." + value.state
        event.content = self.database.security.seal(value.model_dump_json())

    def _close(
        self, event: Event, value: BotScheduleProposal, state: ProposalState,
        reason: str, actor_id: str | None = None,
    ) -> BotScheduleProposal:
        value = value.model_copy(update={
            "state": state, "reason": reason, "resolved_by": actor_id, "resolved_at": now(),
        })
        self._save(event, value)
        return value

    async def _event(self, db: AsyncSession, bot_id: str, identity: str) -> Event:
        event = await db.scalar(select(Event).join(
            BotSession, BotSession.session_id == Event.session_id,
        ).where(
            Event.identity == PREFIX + identity, Event.kind.in_(KINDS), BotSession.bot_id == bot_id,
        ))
        if event is None:
            raise HTTPException(404, "Schedule proposal not found.")
        return event

    async def _reviewer(self, db: AsyncSession, grant: ProductGrant, bot_id: str) -> ProductPrincipal:
        principal = await self.service.identity.authorize_admission(db, grant)
        actor = await self.service.identity.project_native_user(db, principal)
        # Actor identity precedes source/bot/session locks. Keep the same
        # shared identity fence as ordinary bot administration.
        await self.database.bots._actor(db, actor, lock=True)
        await self.service.bots.require(db, principal, bot_id, "configure")
        return principal

    async def _source(self, db: AsyncSession, turn: Turn) -> None:
        """Original authority may outlive a completed turn, never Stop/Recycle."""
        await source_fence(self.database, db, turn)

    async def _refresh(
        self, db: AsyncSession, event: Event, value: BotScheduleProposal, *, verify_source: bool = True,
    ) -> BotScheduleProposal:
        if value.state != "pending":
            return value
        bot = await db.get(Bot, value.bot_id, populate_existing=True)
        if bot is None or bot.revision != value.bot_revision or bot.state != "active":
            return self._close(event, value, "stale", "The bot's settings or lifecycle changed. Request a new proposal.")
        if datetime.fromisoformat(value.expires_at) <= datetime.now(UTC):
            return self._close(event, value, "stale", "This proposal expired. Request a new proposal.")
        turn = await db.get(Turn, value.turn_id, populate_existing=True)
        if turn is None:
            return self._close(event, value, "stale", "The original request is unavailable.")
        if turn.status in {"stopped", "failed"}:
            return self._close(event, value, "stale", "The original request stopped or failed.")
        if verify_source:
            try:
                await self._source(db, turn)
            except (HTTPException, PermissionError) as error:
                if isinstance(error, HTTPException) and error.status_code not in {401, 403, 404, 409}:
                    raise  # An unavailable authority source is not a revocation.
                return self._close(event, value, "stale", "The original request's authority or lifecycle changed.")
            # Stop can settle a completed turn's proposal while we wait for
            # the Session fence. Its closure must survive a later new input.
            await db.refresh(event)
            value = self._load(event)
            if value.state != "pending":
                return value
            # Bot/Session fences can wait past the saved decision's deadline.
            # Judge the refreshed proposal only after those waits have ended.
            if datetime.fromisoformat(value.expires_at) <= datetime.now(UTC):
                return self._close(event, value, "stale", "This proposal expired. Request a new proposal.")
            # authorize refreshes and locks Bot. Never rely on the earlier
            # unlocked revision if configuration changed while taking fences.
            if bot.revision != value.bot_revision:
                return self._close(event, value, "stale", "The bot changed. Request a new proposal.")
        identity = target(value.request.intent)
        if not isinstance(value.request.intent, BotScheduleCreate):
            assert identity is not None
            try:
                row = await self.service._row(db, identity)
            except HTTPException as error:
                if error.status_code != 404:
                    raise
                return self._close(event, value, "stale", "The proposed automation is unavailable.")
            if (
                _definition(row).bot_id != value.bot_id
                or row["revision"] != value.request.intent.revision
            ):
                return self._close(event, value, "stale", "The automation changed. Request a proposal for its current revision.")
        return value

    async def propose(
        self, scope: RunScope, run_id: str | None, tool_call_id: str,
        body: BotScheduleProposalInput,
    ) -> BotScheduleProposalReceipt:
        if (
            not scope.bot_clarifications or not scope.bot_coordinator_events or scope.bot is None
            or scope.bot.conversation_scope != "bot" or scope.bot.peer is not None
            or scope.delegation_depth or scope.delegation_generated
            or run_id != scope.root_run_id or not tool_call_id
        ):
            raise HTTPException(403, "Only this bot's shared coordinator can propose a schedule change.")
        identity = effect_identity(scope.turn_id, run_id, tool_call_id)
        async with self.database.sessions.begin() as db:
            await self.service._writer(db)
            _, turn = await locked_scope(self.database, db, scope, status="running")
            link = await db.get(BotSession, turn.session_id)
            if (
                link is None or link.role not in {"coordinator", "slack"}
                or await self.database.human_origin(db, scope) is None
            ):
                raise HTTPException(403, "Schedule proposals require an attributed human input.")
            bot = await db.get(Bot, scope.bot.bot_id)
            assert bot is not None
            intent = body.intent
            definition: AutomationDefinition | None = None
            if isinstance(intent, (BotScheduleCreate, BotScheduleUpdate)):
                if intent.definition.bot_id not in {None, bot.id}:
                    raise HTTPException(403, "A schedule proposal cannot target another bot.")
                # Revalidate after assigning host-owned identity; Definition's
                # bot validator refuses personal accounts/repositories/events.
                definition = AutomationDefinition.model_validate({
                    **intent.definition.model_dump(), "bot_id": bot.id, "visibility": "private",
                    "environment_id": "none" if intent.definition.environment_id == "auto" else intent.definition.environment_id,
                })
                intent = intent.model_copy(update={"definition": definition})
                body = body.model_copy(update={"intent": intent})
            previous = await db.scalar(select(Event).where(Event.identity == PREFIX + identity))
            if previous is not None:
                value = self._load(previous)
                if value.request != body:
                    raise HTTPException(409, "This tool call already proposed different schedule changes.")
                return self._receipt(value)
            if not isinstance(intent, BotScheduleCreate):
                row = await self.service._row(db, intent.automation_id)
                if _definition(row).bot_id != bot.id:
                    raise HTTPException(404, "Bot automation not found.")
                if row["revision"] != intent.revision:
                    raise HTTPException(409, "The automation changed. Read its current revision.")
                if isinstance(intent, BotScheduleStateChange):
                    definition = AutomationDefinition.model_validate(_definition(row).model_dump())
            if body.supersedes:
                previous = await self._event(db, bot.id, body.supersedes)
                old = self._load(previous)
                if old.requester_id != turn.actor_id or target(old.request.intent) != target(intent):
                    raise HTTPException(403, "A replacement must target this requester's same schedule.")
                if old.state != "pending":
                    raise HTTPException(409, "The proposal to replace is already closed.")
                self._close(previous, old, "cancelled", "Replaced by a new proposal: " + identity, turn.actor_id)
            pending = list(await db.scalars(select(Event).join(
                BotSession, BotSession.session_id == Event.session_id,
            ).where(BotSession.bot_id == bot.id, Event.kind == PENDING).limit(MAX_PENDING)))
            # Revisions invalidate whole-bot proposals. Retire them before
            # counting capacity, without introducing a new periodic worker.
            active = [await self._refresh(db, event, self._load(event), verify_source=False) for event in pending]
            if sum(value.state == "pending" for value in active) >= MAX_PENDING:
                raise HTTPException(409, "This bot has ten pending schedule proposals. Review or cancel one first.")
            assert definition is not None
            value = BotScheduleProposal(
                id=identity, bot_id=bot.id, state="pending", reason="Waiting for someone with Can configure.",
                request=body, definition=ProductAutomationDefinition.model_validate(definition.model_dump()),
                bot_revision=bot.revision, session_id=turn.session_id, turn_id=turn.id,
                requester_id=turn.actor_id, created_at=now(), expires_at=(datetime.now(UTC) + LIFETIME).isoformat(),
            )
            event = Event(session_id=turn.session_id, turn_id=turn.id, identity=PREFIX + identity)
            self._save(event, value)
            db.add(event)
        return self._receipt(value)

    async def listing(
        self, grant: ProductGrant, bot_id: str, *, before: int | None = None, limit: int = 20,
    ) -> BotScheduleProposalPage:
        limit = min(50, max(1, limit))
        async with self.database.sessions.begin() as db:
            await self.service._writer(db)
            principal = await self._reviewer(db, grant, bot_id)
            await self.service.bots.require(db, principal, bot_id, "configure", lock=True)
            query = select(Event).join(BotSession, BotSession.session_id == Event.session_id).where(
                BotSession.bot_id == bot_id, Event.kind.in_(KINDS),
            )
            if before is not None:
                query = query.where(Event.id < before)
            rows = list(await db.scalars(query.order_by(Event.id.desc()).limit(limit + 1)))
            page = rows[:limit]
            # Listing never walks source authority after taking the bot lock.
            # Source authority is rechecked in source→actor→bot→session order
            # at application; lifecycle/revision/expiry closes are sufficient
            # for this bounded presentation pass.
            values = [await self._refresh(db, row, self._load(row), verify_source=False) for row in page]
        return BotScheduleProposalPage(
            proposals=values, next_before=page[-1].id if len(rows) > len(page) else None,
        )

    async def decide(
        self, grant: ProductGrant, bot_id: str, identity: str, body: BotScheduleDecision,
    ) -> BotScheduleProposal:
        sync_id: str | None = None
        async with self.database.sessions.begin() as db:
            await self.service._writer(db)
            principal = await self._reviewer(db, grant, bot_id)
            event = await self._event(db, bot_id, identity)
            value = await self._refresh(db, event, self._load(event))
            await self.service.bots.require(db, principal, bot_id, "configure", lock=True)
            if value.state == "pending":
                if body.decision != "approve":
                    value = self._close(
                        event, value, "declined" if body.decision == "decline" else "cancelled",
                        "Declined by a configurer." if body.decision == "decline" else "Cancelled by a configurer.",
                        principal.id,
                    )
                else:
                    intent = value.request.intent
                    mutation = (
                        Save(
                            revision=0 if isinstance(intent, BotScheduleCreate) else intent.revision,
                            request_key=identity, definition=intent.definition,
                        ) if isinstance(intent, (BotScheduleCreate, BotScheduleUpdate)) else
                        Mutation(revision=intent.revision, request_key=identity)
                    )
                    # Bot definitions explicitly prohibit repository/provider
                    # configuration. This path needs no external preflight.
                    fingerprint = mutation_fingerprint(intent.action, target(intent), mutation)
                    async with db.begin_nested():
                        result, touched = await self.service._mutate_locked(
                            db, grant, intent.action, target(intent), mutation,
                            fingerprint=fingerprint, operation_scope="bot-proposal:" + bot_id,
                        )
                        saved_result = ProductAutomationMutationResult.model_validate(result)
                        value.result = saved_result
                        value = self._close(event, value, "applied", "The exact proposed schedule change was saved.", principal.id)
                        if touched:
                            sync_id = saved_result.id
        if sync_id:
            await self.service.request_sync(sync_id)
        await self.service.identity.require_current(grant)
        return value


def routes(proposals: BotScheduleProposals) -> APIRouter:
    router = APIRouter(prefix="/api/bots/{bot_id}/schedule-proposals")

    @router.get("", operation_id="listBotScheduleProposals")
    async def listing(
        bot_id: str, request: Request, before: int | None = Query(default=None, ge=1),
        limit: int = Query(default=20, ge=1, le=50),
    ) -> BotScheduleProposalPage:
        actor = await proposals.service.identity.authenticate(request)
        return await proposals.listing(actor.grant, bot_id, before=before, limit=limit)

    @router.post("/{proposal_id}", operation_id="decideBotScheduleProposal")
    async def decide(
        bot_id: str, proposal_id: str, body: BotScheduleDecision, request: Request,
    ) -> BotScheduleProposal:
        actor = await proposals.service.identity.authenticate(request, mutation=True)
        return await proposals.decide(actor.grant, bot_id, proposal_id, body)

    return router

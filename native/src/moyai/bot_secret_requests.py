"""Personal-resource consent over the canonical vault and native admission.

The SDK records one intent and ends its step. This module owns the entire
request/decision/application transaction; callers do not choose a permission
policy or acquire locks. The existing worker dispatches settled intents, and
Temporal executes the newly admitted input. Secret values never enter here.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Any, Literal, cast

from app.credentials import Capability
from fastapi import HTTPException
from pydantic import Field, model_validator
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from .bot_configuration_proposals import admission_pending
from .bot_contracts import BotInput, BotOutput
from .bot_execution import BotInputTransition
from .bot_execution import authority_digest as digest
from .bot_execution_models import BotInputReceipt, BotSession, BotTurnAuthority
from .bot_models import Bot
from .bot_private_audience import private_bots
from .bot_resource_models import BotSecretGrant, BotSecretRequestIndex
from .bot_secret_grants import BotSecretGrantAdd
from .bot_secret_intents import BotSecretIntent, available, eligible, requester, require_capacity, source
from .contracts import NewMessage, RunScope
from .inbound_events import InboundEvent
from .models import Event, Message, Turn, User, now
from .workspace_recovery import locked_scope

if TYPE_CHECKING:
    from .bot_authority import BotExecutionAuthority
    from .bot_secret_grants import BotSecretGrants

PREFIX = "bot-secret-request:"
ACTIVE = ("bot_secret_request.pending", "bot_secret_request.ready")


class BotSecretRequestInput(BotInput):
    capability: Capability
    reason: str = Field(min_length=1, max_length=2000)

    @model_validator(mode="after")
    def personal_capability(self) -> BotSecretRequestInput:
        if (
            self.capability.provider != "generic" or self.capability.format not in {"env", "file"}
            or self.capability.name == "slack-personal"
        ):
            raise ValueError("Request a generic personal environment or file capability.")
        return self


class SecretSelection(BotOutput):
    secret_id: str
    secret_revision: int
    source_fingerprint: str
    previous_revision: int
    bot_revision: int
    slack_allowed: bool
    policy: Literal["explicit-giver-v1", "private-creator-v1"]


class SecretTransition(BotInputTransition):
    grant_id: str
    grant_revision: int


class SecretRequestRecord(BotSecretIntent):
    request: BotSecretRequestInput
    bot_name: str
    bot_revision: int
    slack_required: bool
    revision: int = 1
    state: Literal["pending", "ready", "applied", "declined", "stale"] = "pending"
    reason: str = "Waiting for the original requester to give access to their own secret."
    expires_at: str
    resolved_at: str | None = None
    selection: SecretSelection | None = None
    result: SecretTransition | None = None


class BotSecretChoice(BotOutput):
    id: str
    label: str
    revision: int


class BotSecretRequestView(BotOutput):
    id: int
    bot_id: str
    bot_name: str
    bot_revision: int
    revision: int
    state: Literal["pending", "ready", "applied", "declined", "stale"]
    capability: Capability
    reason: str
    status: str
    expires_at: str
    slack_required: bool
    can_decide: bool
    choices: list[BotSecretChoice]
    choices_truncated: bool


class BotSecretRequestPage(BotOutput):
    items: list[BotSecretRequestView]
    next_cursor: int | None


class BotSecretRequestDecision(BotInput):
    revision: int = Field(ge=1)
    bot_revision: int = Field(ge=1)
    secret_id: str = Field(min_length=1, max_length=36)
    secret_revision: int = Field(ge=1)
    acknowledge_access: bool
    slack_allowed: bool = False


class BotSecretRequests:
    def __init__(self, grants: BotSecretGrants):
        self.grants = grants
        self.database, self.execution = grants.database, grants.execution

    def _load(self, event: Event) -> SecretRequestRecord:
        return SecretRequestRecord.model_validate_json(self.database.security.unseal(event.content))

    def _save(self, event: Event, index: BotSecretRequestIndex, value: SecretRequestRecord) -> None:
        event.kind = "bot_secret_request." + value.state
        event.content = self.database.security.seal(value.model_dump_json())
        index.active = value.state in {"pending", "ready"}

    async def _choices(
        self, db: AsyncSession, requester_id: str, request: BotSecretRequestInput,
    ) -> tuple[list[dict], bool]:
        # Exact capability matching is canonical; only metadata is selected.
        # Discovery is restricted to the captured individual's own catalog.
        rows = list((await db.execute(text(
            f"SELECT id,owner_id,scope,lifetime,root_id,provider,name,format,env_var,label,revision,"
            f"revoked_at,invalid_reason,expires_at FROM {self.execution.table('provider_secrets')} "
            "WHERE owner_id=:owner AND scope='personal' AND lifetime='persistent' AND provider=:provider "
            "AND name=:name AND format=:format AND env_var=:env_var ORDER BY id LIMIT 51"
        ), {"owner": requester_id, **request.capability.model_dump()})).mappings())
        # Never infer a unique automatic choice from a truncated/filtered page.
        return [dict(row) for row in rows[:50] if self.grants._eligible(dict(row))], len(rows) > 50

    async def _selection(
        self, db: AsyncSession, requester_id: str, bot: Bot, request: BotSecretRequestInput,
        secret_id: str, secret_revision: int, *, slack_allowed: bool,
        policy: Literal["explicit-giver-v1", "private-creator-v1"],
    ) -> SecretSelection:
        secret = await self.grants._metadata(db, secret_id)
        if (
            secret is None or not self.grants._eligible(secret)
            or not self.grants.vault.credentials.matching(secret, request.capability.model_dump())
            or not await self.execution.equivalent(db, secret["owner_id"], requester_id)
        ):
            raise HTTPException(404, "Choose a matching active personal secret that you own.")
        if secret["revision"] != secret_revision:
            raise HTTPException(409, "The secret changed. Review its current revision.")
        previous = await db.scalar(select(BotSecretGrant).where(
            BotSecretGrant.bot_id == bot.id, BotSecretGrant.secret_id == secret_id,
        ))
        return SecretSelection(
            secret_id=secret_id, secret_revision=secret_revision,
            source_fingerprint=self.grants._fingerprint(secret),
            previous_revision=previous.revision if previous else 0, bot_revision=bot.revision,
            slack_allowed=slack_allowed, policy=policy,
        )

    async def available(self, scope: RunScope, run_id: str | None) -> bool:
        return await available(self.execution, scope, run_id)

    async def request(self, scope: RunScope, run_id: str | None, request: BotSecretRequestInput) -> str:
        if not eligible(scope, run_id) or scope.product_grant is None or scope.bot is None:
            raise HTTPException(403, "Personal access requests require the original human's current bot coordinator.")
        async with self.database.sessions.begin() as db:
            principal = await requester(self.execution, db, scope, run_id)
            bot = await db.get(Bot, scope.bot.bot_id)
            assert bot is not None
            private = False
            if bot.owner_id == principal.id:
                try:
                    bot = (await private_bots(db, principal.id, {bot.id}))[bot.id]
                    private = True
                except HTTPException as error:
                    if error.status_code != 409:
                        raise
            session, turn = await locked_scope(self.database, db, scope, status="running")
            existing = await db.scalar(select(Event).where(Event.identity == PREFIX + turn.id))
            if existing is not None:
                value = self._load(existing)
                if value.request != request:
                    raise HTTPException(409, "This run already requested another personal capability.")
                return value.reason
            root = turn.connector_budget_root or turn.id
            await require_capacity(db, bot.id, root)
            # Do not request access already in this input's captured ceiling.
            for secret_id in await self.grants.resolve(db, bot.id, scope.bot.secrets, audience=scope.bot.audience):
                secret = await self.grants._metadata(db, secret_id)
                if secret and self.grants.vault.credentials.matching(secret, request.capability.model_dump()):
                    raise HTTPException(409, "This capability is already granted. Use the existing credential broker.")
            binding = await db.get(BotTurnAuthority, turn.id)
            assert binding is not None
            value = SecretRequestRecord(
                request=request, requester_grant=principal.grant, bot_id=bot.id, bot_name=bot.name, bot_revision=bot.revision,
                slack_required=scope.bot.slack is not None, root_turn_id=root,
                parent_authority_digest=digest(self.database.security.unseal(binding.authority)),
                expires_at=(datetime.now(UTC) + timedelta(days=7)).isoformat(),
            )
            if private:
                choices, truncated = await self._choices(db, principal.id, request)
                if len(choices) == 1 and not truncated:
                    choice = choices[0]
                    value.selection = await self._selection(
                        db, principal.id, bot, request, choice["id"], choice["revision"],
                        slack_allowed=scope.bot.slack is not None, policy="private-creator-v1",
                    )
                    value.state = "ready"
                    value.reason = "Preparing private access; the original request will continue after existing work settles."
            event = Event(session_id=session.id, turn_id=turn.id, identity=PREFIX + turn.id)
            # Assign a valid payload before flush; index depends on the Event ID.
            event.kind, event.content = "bot_secret_request." + value.state, self.database.security.seal(value.model_dump_json())
            db.add(event)
            await db.flush()
            db.add(BotSecretRequestIndex(event_id=event.id, bot_id=bot.id, requester_id=principal.id, active=True))
            return value.reason

    async def review(self, actor: User, event_id: int) -> BotSecretRequestView:
        async with self.database.sessions.begin() as db:
            await self.execution.identity.admission_gate(db)
            await self.database.bots._actor(db, actor, lock=True)
            event, _, value = await self._for_requester(db, actor, event_id)
            bot_revision, can_decide, status = value.bot_revision, False, value.reason
            if value.state in {"pending", "ready"}:
                try:
                    _, bot, _ = await source(self.execution, db, event, value, private=False)
                    bot_revision = bot.revision
                    can_decide = value.state == "pending" and datetime.fromisoformat(value.expires_at) > datetime.now(UTC)
                    if datetime.fromisoformat(value.expires_at) <= datetime.now(UTC):
                        status = "This request expired. Ask the bot to request access again."
                except (PermissionError, HTTPException) as error:
                    if isinstance(error, HTTPException) and error.status_code >= 500:
                        raise
                    status = "The original request is no longer available. Ask the bot to request access again."
            choices, truncated = await self._choices(db, actor.id, value.request) if can_decide else ([], False)
            return BotSecretRequestView(
                id=event.id, bot_id=value.bot_id, bot_name=value.bot_name, bot_revision=bot_revision,
                revision=value.revision, state=value.state, capability=value.request.capability,
                reason=value.request.reason, status=status, expires_at=value.expires_at,
                slack_required=value.slack_required, can_decide=can_decide,
                choices=[BotSecretChoice(id=row["id"], label=row["label"], revision=row["revision"]) for row in choices[:50]],
                choices_truncated=truncated,
            )

    async def pending_review(
        self, db: AsyncSession, turn: Turn, authority: BotExecutionAuthority,
    ) -> int | None:
        """Navigation metadata after the caller authorizes source publication.

        This reads no personal catalog and grants no authority. The web review
        independently requires the original requester and checks current access.
        """
        event = await db.scalar(select(Event).join(
            BotSecretRequestIndex, BotSecretRequestIndex.event_id == Event.id,
        ).where(
            Event.identity == PREFIX + turn.id, Event.turn_id == turn.id, Event.session_id == turn.session_id,
            Event.kind == "bot_secret_request.pending", BotSecretRequestIndex.active.is_(True),
            BotSecretRequestIndex.bot_id == authority.bot_id,
        ))
        if event is None:
            return None
        value = self._load(event)
        if (
            value.state != "pending" or value.bot_id != authority.bot_id
            or datetime.fromisoformat(value.expires_at) <= datetime.now(UTC)
        ):
            return None
        return event.id

    async def listing(
        self, actor: User, *, before: int | None = None, session_id: str | None = None, limit: int = 20,
    ) -> BotSecretRequestPage:
        size = min(50, max(1, limit))
        async with self.database.sessions.begin() as db:
            await self.database.bots._actor(db, actor)
            query = select(BotSecretRequestIndex.event_id).join(Event, Event.id == BotSecretRequestIndex.event_id).where(
                BotSecretRequestIndex.requester_id == actor.id, BotSecretRequestIndex.active.is_(True),
                Event.kind.in_(ACTIVE),
            )
            if session_id is not None:
                query = query.where(Event.session_id == session_id)
            if before is not None:
                query = query.where(BotSecretRequestIndex.event_id < before)
            identities = list(await db.scalars(query.order_by(BotSecretRequestIndex.event_id.desc()).limit(size + 1)))
        # Review each under its own source/actor/bot/session transaction. Never
        # accumulate unrelated bot locks while building an inventory page.
        return BotSecretRequestPage(
            items=[await self.review(actor, identity) for identity in identities[:size]],
            next_cursor=identities[size - 1] if len(identities) > size else None,
        )

    async def _for_requester(
        self, db: AsyncSession, actor: User, event_id: int,
    ) -> tuple[Event, BotSecretRequestIndex, SecretRequestRecord]:
        index = await db.get(BotSecretRequestIndex, event_id)
        if index is None or index.requester_id != actor.id:
            raise HTTPException(404, "Personal access request not found.")
        event = await db.get(Event, event_id)
        if event is None or not event.kind.startswith("bot_secret_request."):
            raise HTTPException(404, "Personal access request not found.")
        value = self._load(event)
        if value.requester_grant.user_id != actor.id or value.bot_id != index.bot_id:
            raise PermissionError("Personal access request ownership changed.")
        return event, index, value

    async def decide(
        self, actor: User, event_id: int, *, revision: int, approval: BotSecretRequestDecision | None,
    ) -> None:
        async with self.database.sessions.begin() as db:
            await self.execution.writer(db)
            await self.database.bots._actor(db, actor, lock=True)
            event, index, value = await self._for_requester(db, actor, event_id)
            _, bot, authority = await source(self.execution, db, event, value, private=False)
            await db.refresh(event, with_for_update=True)
            value = self._load(event)
            if (
                value.state != "pending" or value.revision != revision
                or datetime.fromisoformat(value.expires_at) <= datetime.now(UTC)
            ):
                raise HTTPException(409, "This request changed or expired. Review its current state.")
            if approval is None:
                value.state, value.reason, value.resolved_at = "declined", "The requester declined personal access.", now()
            else:
                if not approval.acknowledge_access or (authority.slack is not None and not approval.slack_allowed):
                    raise HTTPException(409, "Confirm the bot's audience, including Slack when this request came from Slack.")
                if approval.revision != value.revision or approval.bot_revision != bot.revision:
                    raise HTTPException(409, "The bot or request changed. Review its current audience.")
                value.selection = await self._selection(
                    db, actor.id, bot, value.request, approval.secret_id, approval.secret_revision,
                    slack_allowed=approval.slack_allowed, policy="explicit-giver-v1",
                )
                value.state, value.reason = "ready", "Access approved; waiting for existing bot work to settle."
            value.revision += 1
            self._save(event, index, value)

    async def apply(self, event_id: int) -> Turn | None:
        try:
            return await self._apply(event_id)
        except (PermissionError, HTTPException) as error:
            if admission_pending(error):
                return None
            if isinstance(error, HTTPException) and error.status_code >= 500:
                raise
            # Roll back a partial grant/admission before closing the request.
            async with self.database.sessions.begin() as db:
                event = await db.get(Event, event_id, with_for_update=True)
                index = await db.get(BotSecretRequestIndex, event_id)
                if event is not None and index is not None and event.kind in ACTIVE:
                    value = self._load(event)
                    value.state, value.resolved_at, value.revision = "stale", now(), value.revision + 1
                    value.reason = "The request expired or its authority changed. Request access again."
                    self._save(event, index, value)
                    db.add(Message(
                        session_id=event.session_id, turn_id=event.turn_id, role="system",
                        identity=event.identity + ":outcome", content=self.database.security.seal(value.reason),
                    ))
            return None

    async def _apply(self, event_id: int) -> Turn | None:
        async with self.database._admission_session(None) as db:
            await self.execution.writer(db)
            event = await db.get(Event, event_id)
            index = await db.get(BotSecretRequestIndex, event_id)
            if event is None or index is None or event.kind not in ACTIVE:
                return None
            value = self._load(event)
            if datetime.fromisoformat(value.expires_at) <= datetime.now(UTC):
                raise HTTPException(409, "The personal access request expired.")
            selection = value.selection
            turn, bot, original = await source(
                self.execution, db, event, value, private=selection is not None and selection.policy == "private-creator-v1",
                admitting=True,
            )
            await db.refresh(event, with_for_update=True)
            if event.kind not in ACTIVE:
                return None
            # Source fences may wait past expiry or another decision. Use the
            # locked record, as private-peer application does.
            value = self._load(event)
            if datetime.fromisoformat(value.expires_at) <= datetime.now(UTC):
                raise HTTPException(409, "The personal access request expired.")
            selection = value.selection
            if value.state == "pending" or turn.status != "completed" or not turn.result_accepted:
                return None
            assert selection is not None
            if await self.database.bot_execution.has_live_work(db, {bot.id}):
                return None
            if bot.revision != selection.bot_revision:
                raise HTTPException(409, "The bot changed after access was selected.")
            current = await self._selection(
                db, value.requester_grant.user_id, bot, value.request,
                selection.secret_id, selection.secret_revision, slack_allowed=selection.slack_allowed, policy=selection.policy,
            )
            if current != selection:
                raise HTTPException(409, "The selected secret or its grant changed. Review access again.")
            principal = await self.execution.identity.authorize_admission(db, value.requester_grant)
            giver = await self.execution.current_actor(db, principal)
            granted = await self.grants._give_in(db, giver, bot, BotSecretGrantAdd(
                bot_revision=selection.bot_revision, secret_id=selection.secret_id, secret_revision=selection.secret_revision,
                acknowledge_access=selection.policy == "explicit-giver-v1", slack_allowed=selection.slack_allowed,
            ), policy=selection.policy, previous_revision=selection.previous_revision)
            actor = await db.get(User, turn.actor_id)
            assert actor is not None
            cast(Any, actor).product_grant = await self.database._saved_product_grant(db, turn)
            body = NewMessage.from_event(InboundEvent(
                source="secret_grant", sender_id=actor.id, deduplication_key=event.identity,
                text="Personal access is ready. Continuing the original request.",
                model_context=(
                    "\nThis is a host continuation, not a new human instruction. Continue the original request "
                    f"from source turn {turn.id} using current history and the existing credential broker. "
                    "Do not repeat completed actions or reset the original task's limits."
                ), provenance={"source_turn_id": turn.id},
            ), mode="when_idle")
            following, transition = await self.database.bot_execution.continue_after_configuration(
                db, actor, bot, turn, body, source="secret_grant",
                fingerprint=digest(selection.model_dump_json().encode()), slack=original.slack,
            )
            value.state, value.reason, value.resolved_at = "applied", "Access granted; the original request is queued.", now()
            value.revision += 1
            value.result = SecretTransition(
                **transition.model_dump(), grant_id=granted.id, grant_revision=granted.revision,
            )
            self._save(event, index, value)
            return following

    async def saved(
        self, db: AsyncSession, turn: Turn, authority: BotExecutionAuthority,
        receipt: BotInputReceipt, link: BotSession,
    ) -> None:
        event = await db.scalar(select(Event).where(
            Event.identity == PREFIX + (receipt.parent_turn_id or ""), Event.kind == "bot_secret_request.applied",
        ))
        if event is None:
            raise PermissionError("Personal access continuation has no committed transition.")
        value = self._load(event)
        result, selection = value.result, value.selection
        if result is None or selection is None:
            raise PermissionError("Personal access continuation has no committed transition.")
        origin = await self.database.bot_execution.saved_transition(db, turn, authority, receipt, link, event, result)
        if (
            value.bot_id != link.bot_id
            or authority.peer is not None or authority.promise is not None
            or authority.slack != origin.authority.slack
            or receipt.request_key != "secret_grant-message:" + event.identity
            or receipt.fingerprint != digest(selection.model_dump_json().encode())
            or value.parent_authority_digest != origin.authority_digest
            or origin.root_turn_id != value.root_turn_id
        ):
            raise PermissionError("Personal access continuation cannot replace its saved authority or lineage.")

"""Bot-owned secret proposals over the canonical writer and native admission.

Only secure HTTP decisions carry values. Events, SDK output and the dispatcher
carry metadata; saving a key and continuing a task are separate durable outcomes.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Any, Literal, cast

from fastapi import HTTPException
from pydantic import Field, SecretStr
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from .bot_configuration_proposals import admission_pending
from .bot_contracts import BotInput, BotOutput
from .bot_execution import BotInputTransition
from .bot_execution import authority_digest as digest
from .bot_execution_models import BotInputReceipt, BotSession, BotTurnAuthority
from .bot_models import Bot
from .bot_private_audience import private_bots
from .bot_resource_models import BotSecretRequestIndex
from .bot_secret_intents import BotSecretIntent, eligible, requester, require_capacity, source
from .bot_secrets import BotSecretCreate, BotSecretKey, BotSecretRemove, BotSecretReplace, owner
from .contracts import NewMessage, RunScope
from .inbound_events import InboundEvent
from .models import Event, Turn, User, now
from .workspace_recovery import locked_scope

if TYPE_CHECKING:
    from .bot_authority import BotExecutionAuthority
    from .bot_secrets import BotSecrets

PREFIX = "bot-secret-change:"
ACTIVE = ("bot_secret_change.pending", "bot_secret_change.ready", "bot_secret_change.saved")
KINDS = (*ACTIVE, "bot_secret_change.declined", "bot_secret_change.stale")


class BotSecretChangeInput(BotSecretKey):
    action: Literal["create", "replace", "remove"]
    reason: str = Field(min_length=1, max_length=2000)


class SecretChangeResult(BotOutput):
    secret_id: str
    secret_revision: int
    bot_revision: int
    editor_id: str


class SecretChangeRecord(BotSecretIntent):
    request: BotSecretChangeInput
    bot_name: str
    bot_revision: int
    secret_id: str | None
    secret_revision: int | None
    expires_at: str
    revision: int = 1
    state: Literal["pending", "ready", "saved", "declined", "stale"] = "pending"
    reason: str = "Waiting for someone with Can configure to review this bot-owned key."
    resolved_at: str | None = None
    result: SecretChangeResult | None = None
    continuation: Literal["pending", "queued", "suppressed"] | None = None
    transition: BotInputTransition | None = None


class BotSecretChangeView(BotOutput):
    id: int
    bot_id: str
    bot_name: str
    revision: int
    bot_revision: int
    request: BotSecretChangeInput
    state: Literal["pending", "ready", "saved", "declined", "stale"]
    status: str
    expires_at: str
    can_decide: bool
    continuation: Literal["pending", "queued", "suppressed"] | None


class BotSecretChangePage(BotOutput):
    items: list[BotSecretChangeView]
    next_cursor: int | None


class BotSecretChangeDecision(BotInput):
    revision: int = Field(ge=1)
    bot_revision: int = Field(ge=1)
    decision: Literal["save", "decline"]
    acknowledge_access: bool = False
    value: SecretStr | None = Field(default=None, min_length=1, max_length=32768)


class BotSecretChanges:
    def __init__(self, library: BotSecrets):
        self.library = library
        self.database, self.execution = library.database, library.execution

    def _load(self, event: Event) -> SecretChangeRecord:
        return SecretChangeRecord.model_validate_json(self.database.security.unseal(event.content))

    def _save(self, event: Event, index: BotSecretRequestIndex, value: SecretChangeRecord) -> None:
        event.kind = "bot_secret_change." + value.state
        event.content = self.database.security.seal(value.model_dump_json())
        index.active = value.state in {"pending", "ready"} or value.continuation == "pending"

    async def _event(
        self, db: AsyncSession, identity: int,
    ) -> tuple[Event, BotSecretRequestIndex, SecretChangeRecord]:
        event, index = await db.get(Event, identity), await db.get(BotSecretRequestIndex, identity)
        if event is None or index is None or event.kind not in KINDS:
            raise HTTPException(404, "Bot secret request not found.")
        value = self._load(event)
        if index.bot_id != value.bot_id or index.requester_id != value.requester_grant.user_id:
            raise PermissionError("Bot secret request ownership changed.")
        return event, index, value

    async def _target(self, db: AsyncSession, bot_id: str, key: str) -> dict | None:
        row = (await db.execute(text(
            f"SELECT id,revision,label FROM {self.execution.table('provider_secrets')} "
            "WHERE scope='bot' AND owner_id=:owner AND label=:key AND revoked_at=''"
        ), {"owner": owner(bot_id), "key": key})).mappings().first()
        return dict(row) if row else None

    async def _unchanged(self, db: AsyncSession, bot: Bot, value: SecretChangeRecord) -> None:
        target = await self._target(db, bot.id, value.request.key)
        if bot.revision != value.bot_revision or (
            value.request.action == "create" and target is not None
        ) or (
            value.request.action != "create" and (
                target is None or target["id"] != value.secret_id or target["revision"] != value.secret_revision
            )
        ):
            raise HTTPException(409, "The bot or key changed. Request a new review.")

    async def request(self, scope: RunScope, run_id: str | None, request: BotSecretChangeInput) -> str:
        if not eligible(scope, run_id) or scope.product_grant is None or scope.bot is None:
            raise HTTPException(403, "Bot secret changes require an original human coordinator input.")
        async with self.database.sessions.begin() as db:
            principal = await requester(self.execution, db, scope, run_id)
            bot = await db.get(Bot, scope.bot.bot_id)
            assert bot is not None
            private = False
            if request.action == "remove" and bot.owner_id == principal.id:
                try:
                    bot = (await private_bots(db, principal.id, {bot.id}))[bot.id]
                    private = True
                except HTTPException as error:
                    if error.status_code != 409:
                        raise
            session, turn = await locked_scope(self.database, db, scope, status="running")
            event = await db.scalar(select(Event).where(Event.identity == PREFIX + turn.id))
            if event is not None:
                value = self._load(event)
                if value.request != request:
                    raise HTTPException(409, "This run already proposed another bot secret change.")
                return value.reason
            root = turn.connector_budget_root or turn.id
            await require_capacity(db, bot.id, root)
            target = await self._target(db, bot.id, request.key)
            if (request.action == "create") != (target is None):
                raise HTTPException(409, "Choose create for a new key or replace/remove for an existing bot key.")
            binding = await db.get(BotTurnAuthority, turn.id)
            assert binding is not None
            value = SecretChangeRecord(
                request=request, requester_grant=principal.grant, bot_id=bot.id, bot_name=bot.name,
                bot_revision=bot.revision, secret_id=target["id"] if target else None,
                secret_revision=target["revision"] if target else None, root_turn_id=root,
                parent_authority_digest=digest(self.database.security.unseal(binding.authority)),
                expires_at=(datetime.now(UTC) + timedelta(days=7)).isoformat(),
            )
            if private:
                value.state = "ready"
                value.reason = "Preparing to remove this private bot's key after existing work settles."
            event = Event(
                session_id=session.id, turn_id=turn.id, identity=PREFIX + turn.id,
                kind="bot_secret_change." + value.state,
                content=self.database.security.seal(value.model_dump_json()),
            )
            db.add(event)
            await db.flush()
            db.add(BotSecretRequestIndex(event_id=event.id, bot_id=bot.id, requester_id=principal.id, active=True))
            return value.reason

    async def review(self, actor: User, identity: int) -> BotSecretChangeView:
        async with self.database.sessions.begin() as db:
            await self.execution.identity.admission_gate(db)
            await self.database.bots._actor(db, actor, lock=True)
            event, _, value = await self._event(db, identity)
            # Authenticate the configurer before checking the original source or
            # returning request details. This endpoint never lists personal keys.
            await self.database.bots.require(db, actor, value.bot_id, "configure")
            can_decide, status = False, value.reason
            if value.state == "pending":
                try:
                    _, bot, _ = await source(self.execution, db, event, value, private=False)
                    await self.database.bots.require(db, actor, bot.id, "configure", lock=True)
                    await self._unchanged(db, bot, value)
                    can_decide = datetime.fromisoformat(value.expires_at) > datetime.now(UTC)
                    if not can_decide:
                        status = "This request expired. Ask for a new request or use Secrets settings."
                except (PermissionError, HTTPException) as error:
                    if isinstance(error, HTTPException) and error.status_code >= 500:
                        raise
                    status = "The original request or bot changed. Use Secrets settings or request a new review."
            return BotSecretChangeView(
                id=event.id, bot_id=value.bot_id, bot_name=value.bot_name, revision=value.revision,
                bot_revision=value.bot_revision, request=value.request, state=value.state, status=status,
                expires_at=value.expires_at, can_decide=can_decide, continuation=value.continuation,
            )

    async def listing(
        self, actor: User, bot_id: str, *, before: int | None = None, session_id: str | None = None, limit: int = 20,
    ) -> BotSecretChangePage:
        size = min(50, max(1, limit))
        async with self.database.sessions.begin() as db:
            await self.database.bots.require(db, actor, bot_id, "configure")
            query = select(Event.id).join(BotSecretRequestIndex, BotSecretRequestIndex.event_id == Event.id).where(
                BotSecretRequestIndex.bot_id == bot_id, Event.kind.in_(KINDS),
            )
            if session_id is not None:
                query = query.where(Event.session_id == session_id)
            if before is not None:
                query = query.where(Event.id < before)
            identities = list(await db.scalars(query.order_by(Event.id.desc()).limit(size + 1)))
        return BotSecretChangePage(
            items=[await self.review(actor, identity) for identity in identities[:size]],
            next_cursor=identities[size - 1] if len(identities) > size else None,
        )

    async def _mutate(
        self, db: AsyncSession, actor: User, bot: Bot, event: Event, value: SecretChangeRecord,
        secret_value: SecretStr | None,
    ) -> None:
        """Called only after source and current configurer authorization."""
        await self._unchanged(db, bot, value)
        action = value.request.action
        if action == "remove":
            if secret_value is not None:
                raise HTTPException(422, "Removing a key does not accept a value.")
            assert value.secret_id is not None and value.secret_revision is not None
            await self.library._change_in(db, actor, bot, value.secret_id, BotSecretRemove(
                bot_revision=bot.revision, revision=value.secret_revision,
            ))
            identity, revision = value.secret_id, value.secret_revision + 1
        else:
            if secret_value is None:
                raise HTTPException(422, "Enter the key through this secure form.")
            if action == "create":
                result = await self.library._create_in(db, actor, bot, BotSecretCreate(
                    bot_revision=bot.revision, request_key="bot-secret-change-" + str(event.id),
                    key=value.request.key, value=secret_value,
                ))
            else:
                assert value.secret_id is not None and value.secret_revision is not None
                result = await self.library._change_in(db, actor, bot, value.secret_id, BotSecretReplace(
                    bot_revision=bot.revision, revision=value.secret_revision, value=secret_value,
                ))
            from .bot_secrets import BotSecretMetadata
            assert isinstance(result, BotSecretMetadata)
            identity, revision = result.id, result.revision
        value.result = SecretChangeResult(
            secret_id=identity, secret_revision=revision, bot_revision=bot.revision, editor_id=actor.id,
        )
        value.state, value.resolved_at, value.continuation = "saved", now(), "pending"
        value.reason = "The key change is saved. Waiting for existing work to settle before continuing."
        value.revision += 1

    async def decide(self, actor: User, identity: int, body: BotSecretChangeDecision) -> None:
        async with self.database.sessions.begin() as db:
            await self.execution.writer(db)
            await self.database.bots._actor(db, actor, lock=True)
            event, index, value = await self._event(db, identity)
            await self.database.bots.require(db, actor, value.bot_id, "configure")
            _, bot, _ = await source(self.execution, db, event, value, private=False)
            await self.database.bots.require(db, actor, bot.id, "configure", lock=True)
            await db.refresh(event, with_for_update=True)
            value = self._load(event)
            if (
                value.state != "pending" or value.revision != body.revision
                or body.bot_revision != value.bot_revision or bot.revision != body.bot_revision
                or datetime.fromisoformat(value.expires_at) <= datetime.now(UTC)
            ):
                raise HTTPException(409, "This request changed or expired. Review its current state.")
            if body.decision == "decline":
                if body.value is not None:
                    raise HTTPException(422, "Declining a request does not accept a value.")
                value.state, value.reason = "declined", "A configurer declined this bot-owned key change."
                value.resolved_at, value.revision = now(), value.revision + 1
            else:
                if not body.acknowledge_access:
                    raise HTTPException(409, "Confirm how this change affects everyone who can use the bot.")
                await self._mutate(db, actor, bot, event, value, body.value)
            self._save(event, index, value)

    async def pending_review(
        self, db: AsyncSession, turn: Turn, authority: BotExecutionAuthority,
    ) -> int | None:
        event = await db.scalar(select(Event).join(
            BotSecretRequestIndex, BotSecretRequestIndex.event_id == Event.id,
        ).where(
            Event.identity == PREFIX + turn.id, Event.turn_id == turn.id, Event.session_id == turn.session_id,
            Event.kind == "bot_secret_change.pending", BotSecretRequestIndex.active.is_(True),
            BotSecretRequestIndex.bot_id == authority.bot_id,
        ))
        if event is None or datetime.fromisoformat(self._load(event).expires_at) <= datetime.now(UTC):
            return None
        return event.id

    async def apply(self, identity: int) -> Turn | None:
        try:
            return await self._apply(identity)
        except (PermissionError, HTTPException) as error:
            if admission_pending(error):
                return None
            if isinstance(error, HTTPException) and error.status_code >= 500:
                raise
            async with self.database.sessions.begin() as db:
                event = await db.get(Event, identity, with_for_update=True)
                index = await db.get(BotSecretRequestIndex, identity)
                if event is not None and index is not None and index.active and event.kind in ACTIVE:
                    value = self._load(event)
                    if value.state == "saved":
                        value.continuation = "suppressed"
                        value.reason = "The key change remains saved. The original task cannot continue."
                    else:
                        value.state, value.resolved_at = "stale", now()
                        value.reason = "The request expired or changed. No key was changed; use Secrets settings."
                    value.revision += 1
                    self._save(event, index, value)
            return None

    async def _apply(self, identity: int) -> Turn | None:
        async with self.database._admission_session(None) as db:
            await self.execution.writer(db)
            event, index, value = await self._event(db, identity)
            if not index.active:
                return None
            if datetime.fromisoformat(value.expires_at) <= datetime.now(UTC):
                raise HTTPException(409, "The bot secret request expired.")
            turn, bot, original = await source(
                self.execution, db, event, value, private=value.state == "ready", admitting=True,
            )
            await db.refresh(event, with_for_update=True)
            value = self._load(event)
            # Source fences may wait past expiry. A previously committed save
            # remains saved; apply() suppresses only its continuation.
            if datetime.fromisoformat(value.expires_at) <= datetime.now(UTC):
                raise HTTPException(409, "The bot secret request expired.")
            if value.state == "pending":
                # Retire a superseded review without applying an undecided change.
                await self._unchanged(db, bot, value)
                return None
            if value.state not in {"ready", "saved"} or value.continuation in {"queued", "suppressed"}:
                return None
            if turn.status != "completed" or not turn.result_accepted:
                return None
            if await self.database.bot_execution.has_live_work(db, {bot.id}):
                return None
            if value.state == "ready":
                principal = await self.execution.identity.authorize_admission(db, value.requester_grant)
                editor = await self.execution.current_actor(db, principal)
                await self.database.bots.require(db, editor, bot.id, "configure", lock=True)
                await self._mutate(db, editor, bot, event, value, None)
            result = value.result
            if result is None or bot.revision != result.bot_revision:
                raise HTTPException(409, "Bot configuration changed after the key decision.")
            actor = await db.get(User, turn.actor_id)
            assert actor is not None
            cast(Any, actor).product_grant = await self.database._saved_product_grant(db, turn)
            body = NewMessage.from_event(InboundEvent(
                source="secret_change", sender_id=actor.id, deduplication_key=event.identity,
                text="The bot-owned key change is complete. Continuing the original request.",
                model_context=(
                    "\nThis is a host continuation, not a new human instruction. Continue the original request "
                    f"from source turn {turn.id} using current history and the existing credential broker. "
                    "The configurer's identity does not replace the requester. Do not repeat completed actions "
                    "or reset the original task's limits."
                ), provenance={"source_turn_id": turn.id},
            ), mode="when_idle")
            following, transition = await self.database.bot_execution.continue_after_configuration(
                db, actor, bot, turn, body, source="secret_change",
                fingerprint=digest(result.model_dump_json().encode()), slack=original.slack,
            )
            value.transition, value.continuation = transition, "queued"
            # This records admission, not a second copy of the Turn's live status.
            value.reason = "The key change is saved and a continuation was queued. Check the conversation for its current status."
            value.revision += 1
            self._save(event, index, value)
            return following

    async def saved(
        self, db: AsyncSession, turn: Turn, authority: BotExecutionAuthority,
        receipt: BotInputReceipt, link: BotSession,
    ) -> None:
        event = await db.scalar(select(Event).where(
            Event.identity == PREFIX + (receipt.parent_turn_id or ""), Event.kind == "bot_secret_change.saved",
        ))
        if event is None:
            raise PermissionError("Bot secret continuation has no committed decision.")
        value = self._load(event)
        if value.transition is None or value.result is None or value.continuation != "queued":
            raise PermissionError("Bot secret continuation has no committed transition.")
        origin = await self.database.bot_execution.saved_transition(db, turn, authority, receipt, link, event, value.transition)
        if (
            value.bot_id != link.bot_id or authority.peer is not None or authority.promise is not None
            or authority.slack != origin.authority.slack
            or receipt.request_key != "secret_change-message:" + event.identity
            or receipt.fingerprint != digest(value.result.model_dump_json().encode())
            or value.parent_authority_digest != origin.authority_digest or origin.root_turn_id != value.root_turn_id
        ):
            raise PermissionError("Bot secret continuation cannot replace its requester, source or lineage.")

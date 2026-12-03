"""Account consent and removal over existing bot grants and attributed inputs."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Any, Literal, cast

from fastapi import HTTPException
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from .bot_configuration_proposals import (
    BotConfigurationIntent,
    admission_pending,
    eligible,
    require_capacity,
    source_binding,
    source_fence,
)
from .bot_connection_contracts import (
    BotAccountKind,
    BotConnectionChoice,
    BotConnectionDecision,
    BotConnectionDecisionPage,
    BotConnectionDecisionState,
    BotConnectionDecisionView,
    BotConnectionGrantRequest,
    BotConnectionRemoveRequest,
    BotConnectionRequest,
)
from .bot_contracts import BotConnectionAccess, BotConnectionAdd, BotConnectionRevoke, BotOutput
from .bot_execution import AUTHORITY, BotInputTransition, authority_digest
from .bot_execution_models import BotInputReceipt, BotSession, BotTurnAuthority
from .bot_models import Bot
from .bot_private_audience import private_bots
from .bot_resource_models import BotConnectionGrant, BotSecretRequestIndex
from .connection_policy import ConnectionPolicy
from .contracts import NewMessage, RunScope
from .inbound_events import InboundEvent
from .models import Connection, Event, Turn, User, now
from .product_identity import ProductGrant
from .workspace_recovery import locked_scope

if TYPE_CHECKING:
    from .bot_authority import BotExecutionAuthority
    from .database import Database

PREFIX = "bot-connection-decision:"
ACTIVE = ("bot_connection_decision.pending", "bot_connection_decision.ready")


class ConnectionRequester(BotOutput):
    id: str
    auth_version: int
    product_grant: ProductGrant | None


class ConnectionSelection(BotOutput):
    grant: BotConnectionAdd
    source_fingerprint: str
    previous_revision: int
    policy: Literal["explicit-giver-v1", "private-creator-v1"]


class ConnectionTransition(BotInputTransition):
    grant_id: str
    grant_revision: int


class ConnectionDecisionRecord(BotConfigurationIntent):
    requester: ConnectionRequester
    request: BotConnectionRequest
    bot_name: str
    bot_revision: int
    slack_required: bool
    revision: int = 1
    state: BotConnectionDecisionState = "pending"
    reason: str = "Review the exact account and the bot's audience."
    expires_at: str
    resolved_at: str | None = None
    selection: ConnectionSelection | None = None
    result: ConnectionTransition | None = None


class BotConnectionDecisions:
    def __init__(self, database: Database):
        self.database, self.resources = database, database.bot_resources

    def _load(self, event: Event) -> ConnectionDecisionRecord:
        return ConnectionDecisionRecord.model_validate_json(self.database.security.unseal(event.content))

    def _save(self, event: Event, index: BotSecretRequestIndex, value: ConnectionDecisionRecord) -> None:
        event.kind = "bot_connection_decision." + value.state
        event.content = self.database.security.seal(value.model_dump_json())
        index.active = event.kind in ACTIVE

    async def _event(self, db: AsyncSession, identity: int) -> tuple[Event, BotSecretRequestIndex, ConnectionDecisionRecord]:
        event, index = await db.get(Event, identity), await db.get(BotSecretRequestIndex, identity)
        if event is None or index is None or not event.kind.startswith("bot_connection_decision."):
            raise HTTPException(404, "Connection request not found.")
        value = self._load(event)
        if index.bot_id != value.bot_id or index.requester_id != value.requester.id:
            raise PermissionError("The connection request lost its recorded owner.")
        return event, index, value

    async def _actor(self, db: AsyncSession, proof: ConnectionRequester) -> User:
        actor = await db.get(User, proof.id, populate_existing=True)
        if actor is None or actor.auth_version != proof.auth_version:
            raise PermissionError("The original requester's sign-in changed.")
        cast(Any, actor).product_grant = proof.product_grant
        await self.database.bots._actor(db, actor)
        return actor

    async def _requester(self, db: AsyncSession, scope: RunScope) -> ConnectionRequester:
        await self.database.authorize_scope(scope, db=db)
        if await self.database.human_origin(db, scope) is None:
            raise PermissionError("Connection requests require an original human input.")
        if self.database.product_authority_enabled:
            if scope.product_grant is None:
                raise PermissionError("The original product sign-in is unavailable.")
            principal = await self.database._identity().individual_for_admission(db, scope.product_grant)
            return ConnectionRequester(
                id=principal.id, auth_version=principal.native_auth_version, product_grant=principal.grant,
            )
        actor = await db.get(User, scope.actor_id)
        if actor is None or not actor.enabled:
            raise PermissionError("The original requester is unavailable.")
        return ConnectionRequester(id=actor.id, auth_version=actor.auth_version, product_grant=None)

    async def _source(
        self, db: AsyncSession, event: Event, value: ConnectionDecisionRecord, *, admitting: bool = False,
    ) -> tuple[Turn, Bot, BotExecutionAuthority, User]:
        turn, binding = await source_binding(self.database, db, event, value)
        actor = await self._actor(db, value.requester)
        if turn.actor_id != actor.id and (
            not self.database.product_authority_enabled
            or await self.database._identity().personal_memory_owner(db, turn.actor_id) != actor.id
        ):
            raise PermissionError("The original requester's verified relationship changed.")
        if admitting:
            # Admission updates the same actor; take its writer fence before Bot/Session.
            await db.execute(update(User).where(User.id == turn.actor_id).values(auth_version=User.auth_version))
        else:
            await db.scalar(select(User).where(User.id == turn.actor_id).with_for_update(read=True))
        if value.selection and value.selection.policy == "private-creator-v1":
            bot = (await private_bots(db, actor.id, {value.bot_id}))[value.bot_id]
        else:
            bot = await db.scalar(select(Bot).where(Bot.id == value.bot_id).with_for_update())
            if bot is None:
                raise PermissionError("The requested bot is unavailable.")
        await source_fence(self.database, db, turn)
        authority = AUTHORITY.validate_json(self.database.security.unseal(binding.authority))
        if authority.peer is not None or authority.promise is not None or authority.conversation_scope != "bot":
            raise PermissionError("Connection consent requires the original human coordinator.")
        return turn, bot, authority, actor

    async def _choices(
        self, db: AsyncSession, requester: str, request: BotConnectionGrantRequest,
    ) -> tuple[list[BotConnectionChoice], bool]:
        query = select(Connection).where(
            Connection.owner_id == requester, Connection.shared.is_(False), Connection.enabled.is_(True),
            Connection.kind == request.kind,
        )
        if request.connection_id is not None:
            query = query.where(Connection.id == request.connection_id)
        rows = list(await db.scalars(query.order_by(Connection.id).limit(51)))
        metadata = [{"id": row.id, "name": row.name} for row in rows[:50]]
        truncated = len(rows) > 50
        if self.database.product_connections is not None and request.kind == "slack":
            # Personal Slack is the canonical personal account; all other
            # personal sign-ins are native connections. Resolve through the
            # existing transaction adapter, never a second Store pool checkout.
            try:
                sources = await self.database.product_connections.resolve_grants(
                    requester, [request.connection_id or "slack"], db=db,
                )
            except HTTPException as error:
                if error.status_code not in {403, 404}:
                    raise
                sources = []
            metadata.extend({"id": source.id, "name": "Personal Slack"} for source in sources if (
                (source.policy.get("product") or {}).get("personal_owner") == requester
            ))
        result = []
        for item in metadata[:50]:
            try:
                source = await self.resources.owned_source(db, requester, item["id"])
            except (HTTPException, PermissionError) as error:
                if isinstance(error, HTTPException) and error.status_code >= 500:
                    raise
                continue
            policy = ConnectionPolicy.model_validate(source.policy)
            result.append(BotConnectionChoice(
                id=source.id, revision=source.revision, name=item["name"], kind=cast(BotAccountKind, source.kind),
                account=policy.oauth_account, endpoint=policy.mcp.url if policy.mcp else None,
                read_only=source.read_only or source.kind == "slack", require_approval=policy.require_approval,
                allowed_tools=policy.allowed_tools,
            ))
        return result, truncated or len(metadata) > 50

    async def _selection(
        self, db: AsyncSession, actor: User, bot: Bot, request: BotConnectionGrantRequest,
        grant: BotConnectionAdd, policy: Literal["explicit-giver-v1", "private-creator-v1"],
    ) -> ConnectionSelection:
        source = await self.resources.owned_source(db, actor.id, grant.connection_id)
        if source.kind != request.kind or (request.connection_id is not None and source.id != request.connection_id):
            raise HTTPException(404, "Choose the requested account that you own.")
        if source.revision != grant.connection_revision or grant.revision != bot.revision:
            raise HTTPException(409, "The account or bot changed. Review its current access.")
        self.resources.validate_access(source, grant)
        previous = await db.scalar(select(BotConnectionGrant).where(
            BotConnectionGrant.bot_id == bot.id, BotConnectionGrant.connection_id == source.id,
        ))
        if previous is not None and not previous.revoked:
            raise HTTPException(409, "This account is already granted. A configurer must review any replacement.")
        return ConnectionSelection(
            grant=grant, source_fingerprint=self.resources._fingerprint(source),
            previous_revision=previous.revision if previous else 0, policy=policy,
        )

    async def _target(
        self, db: AsyncSession, actor: User, value: ConnectionDecisionRecord,
    ) -> BotConnectionAccess | None:
        request = value.request
        if not isinstance(request, BotConnectionRemoveRequest):
            return None
        row = await db.get(BotConnectionGrant, request.grant_id, populate_existing=True)
        bot = await db.get(Bot, value.bot_id)
        if row is None or bot is None or row.bot_id != bot.id:
            raise HTTPException(404, "Bot connection not found.")
        permissions = await self.database.bots.permissions(db, bot, actor)
        can_manage = permissions.can_configure or permissions.can_share
        if row.giver_id != actor.id and not can_manage:
            raise HTTPException(404, "Bot connection not found.")
        return await self.resources._view(db, row, can_manage=can_manage, actor_id=actor.id)

    async def available(self, scope: RunScope, run_id: str | None) -> bool:
        if not eligible(scope, run_id):
            return False
        try:
            async with self.database.sessions.begin() as db:
                await self._requester(db, scope)
            return True
        except (HTTPException, PermissionError) as error:
            if isinstance(error, HTTPException) and error.status_code >= 500:
                raise
            return False

    async def inventory(self, scope: RunScope, run_id: str | None) -> list[BotConnectionAccess]:
        """Only already-granted accounts the requester can manage; no personal catalog."""
        if not eligible(scope, run_id) or scope.bot is None:
            raise HTTPException(403, "Connection review requires the original human coordinator.")
        async with self.database.sessions.begin() as db:
            proof = await self._requester(db, scope)
            actor = await self._actor(db, proof)
            bot = await db.get(Bot, scope.bot.bot_id)
            assert bot is not None
            permissions = await self.database.bots.permissions(db, bot, actor)
            can_manage = permissions.can_configure or permissions.can_share
            query = select(BotConnectionGrant).where(
                BotConnectionGrant.bot_id == bot.id, BotConnectionGrant.revoked.is_(False),
            )
            if not can_manage:
                query = query.where(BotConnectionGrant.giver_id == actor.id)
            rows = await db.scalars(query.order_by(BotConnectionGrant.id).limit(50))
            return [await self.resources._view(db, row, can_manage=can_manage, actor_id=actor.id) for row in rows]

    async def request(self, scope: RunScope, run_id: str | None, request: BotConnectionRequest) -> str:
        if not eligible(scope, run_id) or scope.bot is None:
            raise HTTPException(403, "Connection requests require the original human coordinator.")
        async with self.database.sessions.begin() as db:
            proof = await self._requester(db, scope)
            actor = await self._actor(db, proof)
            await db.execute(update(User).where(User.id == scope.actor_id).values(auth_version=User.auth_version))
            private = False
            if scope.bot.payer_id == actor.id and isinstance(request, BotConnectionGrantRequest):
                try:
                    await private_bots(db, actor.id, {scope.bot.bot_id})
                    private = True
                except HTTPException as error:
                    if error.status_code != 409:
                        raise
            session, turn = await locked_scope(self.database, db, scope, status="running")
            existing = await db.scalar(select(Event).where(Event.identity == PREFIX + turn.id))
            if existing is not None:
                value = self._load(existing)
                if value.request != request:
                    raise HTTPException(409, "This turn already requested a different connection decision.")
                return self._message(existing, value)
            bot = await db.get(Bot, scope.bot.bot_id)
            binding = await db.get(BotTurnAuthority, turn.id)
            assert bot is not None and binding is not None
            await require_capacity(db, bot.id, turn.connector_budget_root or turn.id)
            value = ConnectionDecisionRecord(
                requester=proof, request=request, bot_id=bot.id, bot_name=bot.name, bot_revision=bot.revision,
                root_turn_id=turn.connector_budget_root or turn.id,
                parent_authority_digest=authority_digest(self.database.security.unseal(binding.authority)),
                slack_required=scope.bot.slack is not None,
                expires_at=(datetime.now(UTC) + timedelta(days=7)).isoformat(),
            )
            if isinstance(request, BotConnectionRemoveRequest):
                target = await self._target(db, actor, value)
                if target is None or target.revision != request.grant_revision or not target.can_revoke:
                    raise HTTPException(409, "The connection grant changed. Review its current access.")
            elif private:
                choices, truncated = await self._choices(db, actor.id, request)
                if len(choices) == 1 and not truncated:
                    choice = choices[0]
                    value.selection = await self._selection(db, actor, bot, request, BotConnectionAdd(
                        revision=bot.revision, connection_id=choice.id, connection_revision=choice.revision,
                        slack_allowed=value.slack_required,
                    ), "private-creator-v1")
                    value.state, value.reason = "ready", "Preparing access to the creator's private account."
            event = Event(
                session_id=session.id, turn_id=turn.id, identity=PREFIX + turn.id,
                kind="bot_connection_decision." + value.state, content=self.database.security.seal(value.model_dump_json()),
            )
            db.add(event)
            await db.flush()
            db.add(BotSecretRequestIndex(event_id=event.id, bot_id=bot.id, requester_id=actor.id, active=True))
            return self._message(event, value)

    @staticmethod
    def _message(event: Event, value: ConnectionDecisionRecord) -> str:
        return value.reason + f" Review: #bots/connection-decisions?request={event.id}"

    async def review(self, actor: User, identity: int) -> BotConnectionDecisionView:
        async with self.database.sessions.begin() as db:
            await self.database.bots._actor(db, actor)
            event, _, value = await self._event(db, identity)
            if isinstance(value.request, BotConnectionGrantRequest) and actor.id != value.requester.id:
                raise HTTPException(404, "Connection request not found.")
            target = await self._target(db, actor, value)
            can_decide, status, revision = False, value.reason, value.bot_revision
            if value.state in {"pending", "ready"}:
                try:
                    turn, bot, _, _ = await self._source(db, event, value)
                    revision = bot.revision
                    can_decide = value.state == "pending" and datetime.fromisoformat(value.expires_at) > datetime.now(UTC)
                    if target is not None:
                        can_decide &= (
                            turn.status == "completed" and turn.result_accepted is True and target.can_revoke
                            and isinstance(value.request, BotConnectionRemoveRequest)
                            and target.revision == value.request.grant_revision
                        )
                    if not can_decide:
                        status = "This request is settling, changed or expired. Refresh before deciding."
                except (HTTPException, PermissionError) as error:
                    if isinstance(error, HTTPException) and error.status_code >= 500:
                        raise
                    status = "The original request is unavailable. Use Connections settings or ask again."
            choices, truncated = await self._choices(db, actor.id, value.request) if (
                can_decide and isinstance(value.request, BotConnectionGrantRequest)
            ) else ([], False)
            return BotConnectionDecisionView(
                id=event.id, bot_id=value.bot_id, bot_name=value.bot_name, bot_revision=revision,
                revision=value.revision, request=value.request, state=value.state, status=status,
                expires_at=value.expires_at, slack_required=value.slack_required, can_decide=can_decide,
                choices=choices, choices_truncated=truncated, target=target,
            )

    async def listing(
        self, actor: User, *, before: int | None = None, session_id: str | None = None, limit: int = 20,
    ) -> BotConnectionDecisionPage:
        size = min(50, max(1, limit))
        async with self.database.sessions.begin() as db:
            await self.database.bots._actor(db, actor)
            query = select(Event.id).join(BotSecretRequestIndex, BotSecretRequestIndex.event_id == Event.id).where(
                BotSecretRequestIndex.requester_id == actor.id, BotSecretRequestIndex.active.is_(True),
                Event.kind.in_(ACTIVE),
            )
            if session_id is not None:
                query = query.where(Event.session_id == session_id)
            if before is not None:
                query = query.where(Event.id < before)
            identities = list(await db.scalars(query.order_by(Event.id.desc()).limit(size + 1)))
        items = []
        for identity in identities[:size]:
            try:
                items.append(await self.review(actor, identity))
            except PermissionError:
                continue
            except HTTPException as error:
                if error.status_code not in {401, 403, 404}:
                    raise
        return BotConnectionDecisionPage(
            items=items,
            # Advance past every consumed ID, even when its card became hidden.
            next_cursor=identities[size - 1] if len(identities) > size else None,
        )

    async def pending_review(
        self, db: AsyncSession, turn: Turn, authority: BotExecutionAuthority,
    ) -> int | None:
        """Navigation only, after source publication is authorized; no account catalog."""
        event = await db.scalar(select(Event).join(
            BotSecretRequestIndex, BotSecretRequestIndex.event_id == Event.id,
        ).where(
            Event.identity == PREFIX + turn.id, Event.turn_id == turn.id, Event.session_id == turn.session_id,
            Event.kind == "bot_connection_decision.pending", BotSecretRequestIndex.active.is_(True),
            BotSecretRequestIndex.bot_id == authority.bot_id,
        ))
        if event is None:
            return None
        value = self._load(event)
        return event.id if (
            value.state == "pending" and value.bot_id == authority.bot_id
            and datetime.fromisoformat(value.expires_at) > datetime.now(UTC)
        ) else None

    async def decide(self, actor: User, identity: int, decision: BotConnectionDecision) -> None:
        async with self.database.sessions.begin() as db:
            await self.database.bots._actor(db, actor, lock=True)
            event, index, value = await self._event(db, identity)
            if isinstance(value.request, BotConnectionGrantRequest) and actor.id != value.requester.id:
                raise HTTPException(404, "Connection request not found.")
            await self._target(db, actor, value)
            if value.state != "pending":
                raise HTTPException(409, "This request has already been decided.")
            turn, bot, authority, _ = await self._source(db, event, value)
            await db.refresh(event, with_for_update=True)
            value = self._load(event)
            if value.state != "pending" or decision.revision != value.revision or datetime.fromisoformat(value.expires_at) <= datetime.now(UTC):
                raise HTTPException(409, "This request changed or expired. Review its current state.")
            if decision.action == "decline":
                value.state, value.reason = "declined", "Connection request declined."
            elif decision.action == "grant" and isinstance(value.request, BotConnectionGrantRequest):
                if not decision.acknowledge_access or (authority.slack is not None and not decision.slack_allowed):
                    raise HTTPException(409, "Confirm the bot's audience, including Slack when required.")
                grant = BotConnectionAdd.model_validate({
                    **decision.model_dump(exclude={"action", "bot_revision"}), "revision": decision.bot_revision,
                })
                value.selection = await self._selection(db, actor, bot, value.request, grant, "explicit-giver-v1")
                value.state, value.reason = "ready", "Consent recorded; access will be granted after current work settles."
            elif decision.action == "remove" and isinstance(value.request, BotConnectionRemoveRequest):
                if (
                    not decision.acknowledge_removal or decision.bot_revision != bot.revision
                    or decision.grant_id != value.request.grant_id or decision.grant_revision != value.request.grant_revision
                    or turn.status != "completed" or not turn.result_accepted
                ):
                    raise HTTPException(409, "Confirm the current grant after the original request finishes.")
                # Revocation does not wait for children/effects and never resumes
                # their old scope. The ordinary canonical revoke fences dispatch.
                await self.resources._revoke_in(db, actor, bot, decision.grant_id, BotConnectionRevoke(
                    revision=decision.grant_revision,
                ))
                value.state, value.reason = "applied", "Connection access removed."
            else:
                raise HTTPException(409, "Choose the decision matching this request.")
            value.revision += 1
            if value.state in {"declined", "applied"}:
                value.resolved_at = now()
            if datetime.fromisoformat(value.expires_at) <= datetime.now(UTC):
                raise HTTPException(409, "The connection request expired while applying the decision.")
            self._save(event, index, value)

    async def apply(self, identity: int) -> Turn | None:
        try:
            return await self._apply(identity)
        except (HTTPException, PermissionError) as error:
            if admission_pending(error):
                # Admission rolled back the grant and input together. The
                # existing dispatcher revisits this unchanged active decision.
                return None
            if isinstance(error, HTTPException) and error.status_code >= 500:
                raise
            async with self.database.sessions.begin() as db:
                if await db.get(Event, identity) is None:
                    return None
                event, index, value = await self._event(db, identity)
                await db.refresh(event, with_for_update=True)
                value = self._load(event)
                if event.kind in ACTIVE:
                    value.state, value.resolved_at = "stale", now()
                    value.revision += 1
                    value.reason = "The request or account changed. No access was granted; request a fresh review."
                    self._save(event, index, value)
            return None

    async def _apply(self, identity: int) -> Turn | None:
        async with self.database._admission_session(None) as db:
            event, index, value = await self._event(db, identity)
            if event.kind not in ACTIVE:
                return None
            turn, bot, original, giver = await self._source(db, event, value, admitting=True)
            await db.refresh(event, with_for_update=True)
            value = self._load(event)
            if event.kind not in ACTIVE:
                return None
            if datetime.fromisoformat(value.expires_at) <= datetime.now(UTC):
                raise HTTPException(409, "The connection request expired.")
            if value.state != "ready" or turn.status != "completed" or not turn.result_accepted:
                return None
            if await self.database.bot_execution.has_live_work(db, {bot.id}):
                return None
            selection = value.selection
            if selection is None or not isinstance(value.request, BotConnectionGrantRequest):
                raise PermissionError("The connection decision has no exact account consent.")
            if await self._selection(db, giver, bot, value.request, selection.grant, selection.policy) != selection:
                raise HTTPException(409, "The account or its grant changed after consent.")
            granted = await self.resources._give_in(db, giver, bot, selection.grant, consent=selection.policy)
            actor = await db.get(User, turn.actor_id)
            assert actor is not None
            cast(Any, actor).product_grant = await self.database._saved_product_grant(db, turn)
            body = NewMessage.from_event(InboundEvent(
                source="connection_grant", sender_id=actor.id, deduplication_key=event.identity,
                text="Account access is ready. Continuing the original request.",
                model_context=(
                    f"\nHost continuation of source turn {turn.id}, not a new human instruction. "
                    "Use current history and the newly granted account. Do not repeat completed actions "
                    "or reset the original task's limits."
                ), provenance={"source_turn_id": turn.id},
            ), mode="when_idle")
            following, transition = await self.database.bot_execution.continue_after_configuration(
                db, actor, bot, turn, body, source="connection_grant",
                fingerprint=authority_digest(selection.model_dump_json().encode()), slack=original.slack,
            )
            # Account and admission fences can wait too. Expiry rolls back the
            # grant and fresh input together; no provider action has run here.
            if datetime.fromisoformat(value.expires_at) <= datetime.now(UTC):
                raise HTTPException(409, "The connection request expired while granting access.")
            value.state, value.resolved_at, value.reason = "applied", now(), "Access granted; the original request is queued."
            value.revision += 1
            value.result = ConnectionTransition(**transition.model_dump(), grant_id=granted.id, grant_revision=granted.revision)
            self._save(event, index, value)
            return following

    async def saved(
        self, db: AsyncSession, turn: Turn, authority: BotExecutionAuthority, receipt: BotInputReceipt, link: BotSession,
    ) -> None:
        event = await db.scalar(select(Event).where(
            Event.identity == PREFIX + (receipt.parent_turn_id or ""), Event.kind == "bot_connection_decision.applied",
        ))
        if event is None:
            raise PermissionError("Account continuation has no committed decision.")
        value = self._load(event)
        result, selection = value.result, value.selection
        if result is None or selection is None:
            raise PermissionError("Account continuation has no committed grant.")
        origin = await self.database.bot_execution.saved_transition(db, turn, authority, receipt, link, event, result)
        if (
            value.bot_id != link.bot_id or authority.peer is not None or authority.promise is not None
            or authority.slack != origin.authority.slack
            or receipt.request_key != "connection_grant-message:" + event.identity
            or receipt.fingerprint != authority_digest(selection.model_dump_json().encode())
            or value.parent_authority_digest != origin.authority_digest or value.root_turn_id != origin.root_turn_id
            or not any(item.id == result.grant_id and item.revision == result.grant_revision for item in authority.resources)
        ):
            raise PermissionError("Account continuation cannot replace its saved authority or lineage.")

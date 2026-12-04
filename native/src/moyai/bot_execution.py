"""Bot admission provenance over the existing native sessions and turn runtime.

Sender, bot, resource giver, and payer remain distinct. Saved references can
attenuate existing connection authority; they cannot manufacture user authority.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass, replace
from typing import TYPE_CHECKING, Literal

from fastapi import HTTPException
from pydantic import TypeAdapter
from sqlalchemy import and_, func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import load_only

from .bot_authority import (
    BotConnectionAuthority,
    BotConversationScope,
    BotExecutionAuthority,
    BotMemoryScope,
    BotPeerSource,
    BotPromiseSource,
    BotSlackSource,
)
from .bot_contracts import BotChatHistory, BotChatRecord, BotConversation
from .bot_execution_models import (
    BotInputReceipt,
    BotModelDefaults,
    BotRuntimeState,
    BotSession,
    BotTurnAuthority,
)
from .bot_models import Bot, BotSharedCoordinator, BotSharedMemory
from .bot_resource_models import BotConnectionGrant
from .contracts import ExecutionContext, Grant, NewMessage, RunScope
from .models import Session, Turn, User, new_id
from .product_identity import ProductGrant

if TYPE_CHECKING:
    from .database import Database


AUTHORITY = TypeAdapter(BotExecutionAuthority)


@dataclass(frozen=True)
class AdmittedBotInput:
    session_id: str
    authority: BotExecutionAuthority
    instructions: str
    grants: list[Grant]
    model: str


class BotExecution:
    def __init__(self, database: Database):
        self.database = database

    async def memory_scope(self, db: AsyncSession, bot_id: str) -> BotMemoryScope:
        return "bot" if await db.get(BotSharedMemory, bot_id, populate_existing=True) else "audience"

    async def conversation_scope(self, db: AsyncSession, bot_id: str) -> BotConversationScope:
        return "bot" if await db.get(BotSharedCoordinator, bot_id, populate_existing=True) else "audience"

    async def models(self, db: AsyncSession, state: BotRuntimeState) -> tuple[str, str | None]:
        defaults = await db.get(BotModelDefaults, state.bot_id, populate_existing=True)
        return (defaults.coordinator_model, defaults.child_model) if defaults else (state.model, None)

    async def open(self, actor: User, bot_id: str) -> Session:
        async with self.database.sessions.begin() as db:
            bot = await self.database.bots.require(db, actor, bot_id, "use", lock=True)
            return await self.coordinator(db, actor, bot, for_execution=False)

    async def restart(self, db: AsyncSession, actor: User, bot: Bot) -> None:
        """Replace only the web coordinator, retaining independent child authority."""
        state = await db.get(BotRuntimeState, bot.id, populate_existing=True)
        if state is None or state.session_id is None:
            raise HTTPException(409, "Open this bot's chat before restarting it.")
        session = await self.coordinator(db, actor, bot, for_execution=False)
        await self.database._stop_in(db, session)
        # The existing Stop dispatcher owns cancellation and cleanup. Keeping
        # generation/authority unchanged lets admitted children finish normally.
        state.session_id = None
        await db.flush()

    async def history(self, actor: User, bot_id: str, *, before: str | None, limit: int) -> BotChatHistory:
        async with self.database.sessions.begin() as db:
            await self.database.bots.require(db, actor, bot_id, "use")
            state = await db.get(BotRuntimeState, bot_id, populate_existing=True)
            query = select(Session).join(BotSession, BotSession.session_id == Session.id).where(
                BotSession.bot_id == bot_id, BotSession.role == "coordinator", BotSession.audience == "web",
                Session.deleted.is_(False),
            )
            if before is not None:
                cursor = await db.scalar(query.where(Session.id == before))
                if cursor is None:
                    raise HTTPException(404, "Bot chat history cursor not found.")
                query = query.where(or_(
                    Session.created_at < cursor.created_at,
                    and_(Session.created_at == cursor.created_at, Session.id < cursor.id),
                ))
            rows = list(await db.scalars(query.order_by(Session.created_at.desc(), Session.id.desc()).limit(limit + 1)))
            return BotChatHistory(
                items=[BotChatRecord(
                    session_id=row.id, title=row.title, created_at=row.created_at,
                    current=state is not None and state.session_id == row.id,
                ) for row in rows[:limit]],
                next_cursor=rows[limit - 1].id if len(rows) > limit else None,
            )

    async def submit(
        self, actor: User, bot_id: str, body: NewMessage, *, received_at: str | None = None,
        session_id: str | None = None,
    ) -> Turn:
        """Publish the input receipt, native turn and authority in one transaction."""
        body.validate_event(actor.id)
        async with self.database._admission_session(None) as db:
            admitted = await self.admit(db, actor, bot_id, body, session_id=session_id, received_at=received_at)
            if isinstance(admitted, Turn):
                return admitted
            return await self.database.admission.submit(
                actor, admitted.session_id, body, db=db, bot_input=admitted, received_at=received_at,
            )

    async def initialize(self, db: AsyncSession, actor: User, bot: Bot) -> BotRuntimeState:
        state = await db.get(BotRuntimeState, bot.id, populate_existing=True)
        if state is not None:
            return state
        if actor.id != bot.owner_id:
            raise HTTPException(409, "The creator needs to open this bot's chat before others can start work.")
        product = await self.database._actor_product_grant(db, actor)
        state = BotRuntimeState(
            bot_id=bot.id, payer_id=actor.id, payer_auth_version=actor.auth_version,
            payer_product_version=product.authority_version if product else None,
            model=self.database.settings.default_model,
        )
        db.add(state)
        await db.flush()
        return state

    async def payer(self, db: AsyncSession, state: BotRuntimeState) -> ProductGrant | None:
        user = await db.get(User, state.payer_id, populate_existing=True)
        if user is None or not user.enabled or user.auth_version != state.payer_auth_version:
            raise PermissionError("The bot payer's access changed.")
        if self.database.product_authority_enabled:
            if state.payer_product_version is None:
                raise PermissionError("The bot has no admitted billing authority.")
            grant = ProductGrant(state.payer_id, state.payer_product_version)
            principal = await self.database._identity().authorize_admission(db, grant)
            if not principal.individual:
                raise PermissionError("The bot payer is no longer an eligible individual.")
            return grant
        if state.payer_product_version is not None:
            raise PermissionError("The bot's original billing authority is unavailable.")
        return None

    async def require_session(self, db: AsyncSession, actor: User, session_id: str) -> BotSession | None:
        link = await db.get(BotSession, session_id, populate_existing=True)
        if link is not None:
            await self.database.bots.require(db, actor, link.bot_id, "use")
        return link

    async def source_input_session(self, db: AsyncSession, actor: User, admitted: AdmittedBotInput) -> Session:
        """Use the adapter's unbound receipt while native admission creates its turn.

        This is internal to admission. Fresh human reads always use
        require_session; workers use the bound turn's complete saved authority.
        """
        from .bot_peer_execution import authorize_source

        saved = admitted.authority
        receipt = await db.get(BotInputReceipt, saved.input_id)
        session = await db.get(Session, admitted.session_id)
        link = await db.get(BotSession, admitted.session_id)
        if (
            (saved.peer is None) == (saved.slack is None) or receipt is None or receipt.turn_id is not None
            or receipt.sender_id != actor.id or receipt.bot_id != saved.bot_id
            or receipt.source not in {"peer", "slack", "delegation", "approval", "promise"}
            or (receipt.source == "peer" and saved.peer is None)
            or (receipt.source == "slack" and saved.slack is None)
            or (receipt.source == "promise" and saved.promise is None)
            or session is None or session.deleted or session.archived
            or session.owner_id != saved.payer_id or session.surface != "bot" or session.visibility != "private"
            or link is None or link.bot_id != saved.bot_id or link.audience != saved.session_audience
        ):
            raise PermissionError("This bot input has no pending source admission.")
        if saved.peer is not None:
            await authorize_source(self.database, db, actor.id, saved, frozenset())
        else:
            await self.database.bot_slack_inputs.authorize(db, saved, actor)
        return session

    async def conversation(self, db: AsyncSession, actor: User, session_id: str) -> BotConversation:
        link = await self.require_session(db, actor, session_id)
        if link is None or link.role not in ("coordinator", "child"):
            raise HTTPException(404, "Bot conversation not found.")
        bot = await self.database.bots.require(db, actor, link.bot_id, "use")
        state = await db.get(BotRuntimeState, bot.id, populate_existing=True)
        return BotConversation(
            bot=await self.database.bots._summary(db, actor, bot),
            role="coordinator" if link.role == "coordinator" else "child",
            can_send=bool(
                bot.state == "active" and state is not None and link.audience == "web"
                and (link.role == "child" or state.session_id == session_id)
                and state.generation == link.generation
            ),
        )

    async def ordinary(self, db: AsyncSession, session_id: str) -> None:
        if await db.get(BotSession, session_id) is not None:
            raise HTTPException(409, "Use the bot's chat and controls for this conversation.")

    async def connection_giver(self, db: AsyncSession, scope: RunScope, grant: Grant) -> str:
        """Resolve account identity from a verified grant, never from the sender."""
        if scope.bot is None or grant not in scope.grants:
            raise PermissionError("This account was not granted to the bot.")
        await self.database.authorize_scope(scope, db=db)
        rows = await db.scalars(select(BotConnectionGrant).where(
            BotConnectionGrant.id.in_([item.id for item in scope.bot.resources]),
            BotConnectionGrant.bot_id == scope.bot.bot_id, BotConnectionGrant.connection_id == grant.id,
        ))
        matches = list(rows)
        if len(matches) != 1:
            raise PermissionError("The bot's account giver is unavailable.")
        return matches[0].giver_id

    async def coordinator(
        self, db: AsyncSession, actor: User, bot: Bot, *, for_execution: bool = True,
    ) -> Session:
        state = await self.initialize(db, actor, bot)
        if for_execution or state.session_id is None:
            await self.payer(db, state)
        if state.session_id is None:
            if bot.state != "active":
                raise HTTPException(409, "Resume this bot before starting its conversation.")
            model, _ = await self.models(db, state)
            session = Session(
                id=new_id(), owner_id=bot.owner_id, title=bot.name,
                visibility="private", surface="bot", model=model,
            )
            db.add(session)
            await db.flush()
            db.add(BotSession(
                session_id=session.id, bot_id=bot.id, role="coordinator", generation=state.generation,
            ))
            state.session_id = session.id
            await db.flush()
        else:
            session = await db.get(Session, state.session_id, populate_existing=True)
            link = await db.get(BotSession, state.session_id, populate_existing=True)
            if (
                session is None or link is None or link.bot_id != bot.id or link.role != "coordinator"
                or link.generation != state.generation or session.owner_id != bot.owner_id
                or session.visibility != "private" or session.surface != "bot" or session.deleted or session.archived
            ):
                raise PermissionError("The bot's coordinator ownership changed.")
        return session

    async def admit(
        self, db: AsyncSession, actor: User, bot_id: str, body: NewMessage, *,
        session_id: str | None = None, automation_generated: bool = False, received_at: str | None = None,
    ) -> AdmittedBotInput | Turn:
        """Called inside the existing turn admission transaction, never after it."""
        if body.connections or body.model is not None or body.source != {"kind": "web"}:
            raise HTTPException(422, "Bot accounts, models, and message provenance are assigned by the server.")
        if body.reply_to is not None and (automation_generated or body.attachments):
            raise HTTPException(409, "Answer the bot's question with text or use its question controls.")
        await self.database.bots._actor(db, actor)
        authorized = await db.scalar(update(User).where(
            User.id == actor.id, User.enabled.is_(True), User.auth_version == actor.auth_version,
        ).values(auth_version=User.auth_version).returning(User.id))
        if authorized is None:
            raise HTTPException(401, "Your access changed. Sign in again.")
        bot = await self.database.bots.require(db, actor, bot_id, "use", lock=True)
        # Serialize different senders on SQLite as well as PostgreSQL.
        await db.execute(update(Bot).where(Bot.id == bot.id).values(revision=Bot.revision))
        fingerprint = self.database.security.object_id(body.model_dump_json().encode())
        source = "automation" if automation_generated else "web"
        if automation_generated and (session_id is not None or body.attachments):
            raise HTTPException(422, "Bot schedules target the current coordinator without attachments.")
        existing = await db.scalar(select(BotInputReceipt).where(
            BotInputReceipt.bot_id == bot.id, BotInputReceipt.sender_id == actor.id,
            BotInputReceipt.source == source, BotInputReceipt.request_key == body.request_key,
        ))
        if existing is not None:
            if existing.fingerprint != fingerprint or existing.turn_id is None:
                raise HTTPException(409, "This bot request identity already belongs to another input.")
            turn = await db.get(Turn, existing.turn_id)
            if turn is None or turn.actor_id != actor.id:
                raise PermissionError("The original bot input receipt is unavailable.")
            original = await db.get(BotSession, turn.session_id)
            if (
                original is None or original.bot_id != bot.id
                or (turn.session_id != session_id if session_id else original.role != "coordinator")
            ):
                raise HTTPException(409, "This bot request identity belongs to another conversation.")
            return turn
        if body.reply_to is not None:
            # Recover accepted replies before current-chat admission. _resume
            # rechecks the original grant and live bot authority for fresh answers.
            from .product_requester import original_requester
            from .questions import pending_questions, text_results

            previous = await db.get(Turn, body.reply_to)
            link = await db.get(BotSession, previous.session_id) if previous else None
            if (
                previous is None or link is None or link.bot_id != bot.id
                or link.role not in {"coordinator", "child"}
                or (previous.session_id != session_id if session_id else link.role != "coordinator")
            ):
                raise HTTPException(409, "That question is no longer available in this bot chat.")
            await self.database.allowed_session(db, previous.session_id, actor, access="contributor")
            if link.role == "child":
                await self.require_child(db, link)
            requester = await original_requester(self.database, db, actor, previous)
            if previous.status == "waiting" and bot.state != "active":
                raise HTTPException(409, "Resume this bot before answering its question.")
            pending = pending_questions(self.database, previous)
            if pending is None:
                raise HTTPException(409, "This bot request has no pending question.")
            return await self.database._resume(
                requester, previous.session_id, previous.id, body.request_key, text_results(pending, body.prompt),
                fingerprint, transaction=db, reply=body, received_at=received_at,
            )
        if bot.state != "active":
            raise HTTPException(409, "Resume this bot before sending a message.")
        session = await self.coordinator(db, actor, bot)
        state = await db.get(BotRuntimeState, bot.id)
        assert state is not None
        if session_id is not None and session_id != session.id:
            session = await self.database.allowed_session(db, session_id, actor)
            link = await db.get(BotSession, session.id, populate_existing=True)
            if link is not None and link.bot_id == bot.id and link.role == "coordinator":
                raise HTTPException(409, "This bot chat was restarted. Open its current chat before sending.")
            if link is None or link.bot_id != bot.id or link.role != "child":
                raise HTTPException(404, "Bot conversation not found.")
            if (
                link.generation != state.generation or link.audience != "web"
                or session.surface != "bot" or session.visibility != "private"
                or session.owner_id != state.payer_id or session.archived
            ):
                raise HTTPException(409, "This bot conversation no longer accepts web messages.")
            await self.require_child(db, link)
        if source == "web":
            await self._check_web_queue(db, bot.id, actor.id)
        return await self.capture(db, actor, bot, session, body, source=source, fingerprint=fingerprint)

    async def _check_web_queue(self, db: AsyncSession, bot_id: str, sender_id: str) -> None:
        """The caller holds the bot lock and has already recovered exact retries and replies."""
        settings = self.database.settings
        queued = (
            select(BotInputReceipt.sender_id)
            .join(Turn, Turn.id == BotInputReceipt.turn_id)
            .where(BotInputReceipt.bot_id == bot_id, BotInputReceipt.source == "web", Turn.status == "queued")
            .limit(settings.bot_web_queue_limit)
            .subquery()
        )
        total, sender = (await db.execute(
            select(func.count(), func.count().filter(queued.c.sender_id == sender_id)).select_from(queued)
        )).one()
        if total >= settings.bot_web_queue_limit:
            raise HTTPException(429, "This bot's message queue is full. Try again after a queued message starts.")
        if sender >= settings.bot_web_sender_queue_limit:
            raise HTTPException(429, "You have too many messages queued for this bot. Try again after one starts.")

    async def _check_budget(self, db: AsyncSession, bot_id: str) -> None:
        from .bot_usage import BotBudgetReached, BotUsageService

        try:
            await BotUsageService(self.database).check(db, bot_id)
        except BotBudgetReached as error:
            raise HTTPException(409, str(error)) from None

    async def capture(
        self, db: AsyncSession, actor: User, bot: Bot, session: Session, body: NewMessage, *,
        source: Literal["web", "slack", "automation", "peer", "promise"], fingerprint: str,
        slack: BotSlackSource | None = None, peer: BotPeerSource | None = None,
        promise: BotPromiseSource | None = None, ceiling: BotExecutionAuthority | None = None,
    ) -> AdmittedBotInput:
        """Capture bot configuration and grants after the adapter admits its source."""
        await self._check_budget(db, bot.id)
        state = await db.get(BotRuntimeState, bot.id)
        link = await db.get(BotSession, session.id)
        if state is None or link is None or link.bot_id != bot.id or link.generation != state.generation:
            raise PermissionError("Bot conversation ownership changed before input capture.")
        conversation_scope = await self.conversation_scope(db, bot.id)
        audience = link.audience
        if slack is not None:
            from .bot_slack_inputs import audience as slack_audience
            audience = slack_audience(
                slack.installation_id, slack.installation_generation, slack.team_id, slack.channel_id,
            )
        session_audience = "web" if conversation_scope == "bot" else audience
        if (source == "promise") != (promise is not None and ceiling is not None):
            raise PermissionError("Promise input requires its saved source and resource ceiling.")
        if source != "promise" and (promise is not None or ceiling is not None):
            raise PermissionError("Ordinary input cannot replace its admitted resource selection.")
        slack_source = source == "slack" or (source == "promise" and slack is not None)
        if (
            (not slack_source) != (slack is None) or link.audience != session_audience
            or (not slack_source) != (audience == "web")
            or (slack is not None and conversation_scope == "bot" and slack.session_id != session.id)
        ):
            raise PermissionError("The bot input source does not match its conversation.")
        if (source == "peer") != (peer is not None):
            raise PermissionError("Peer input requires its original bot provenance.")
        resources = ceiling.resources if ceiling else await self.database.bot_resources.capture(db, bot.id, audience=audience)
        resolved = await self.database.bot_resources.resolve(db, bot.id, resources, audience=audience)
        receipt = BotInputReceipt(
            id=new_id(), bot_id=bot.id, sender_id=actor.id, source=source,
            request_key=body.request_key, fingerprint=fingerprint,
            parent_turn_id=peer.source_turn_id if peer else None,
        )
        db.add(receipt)
        await db.flush()
        coordinator_model, child_model = await self.models(db, state)
        authority = BotExecutionAuthority(
            bot_id=bot.id, input_id=receipt.id, settings_revision=bot.revision,
            authority_revision=bot.authority_revision, sender_auth_version=actor.auth_version,
            payer_id=state.payer_id, payer_auth_version=state.payer_auth_version,
            payer_product_grant=await self.payer(db, state), resources=resources,
            audience=audience, slack=slack, child_model=child_model or coordinator_model,
            peers=ceiling.peers if ceiling else await self.database.bot_peers.capture(db, bot.id, audience=audience), peer=peer,
            memory_scope=await self.memory_scope(db, bot.id),
            conversation_scope=conversation_scope,
            promise=promise,
        )
        instructions = json.dumps({
            "name": bot.name, "purpose": bot.description,
            "instructions": self.database.security.unseal(bot.instructions).decode(),
        }, ensure_ascii=False)
        return AdmittedBotInput(
            session.id, authority, instructions, [item.grant for item in resolved],
            session.model if link.role == "child" else coordinator_model,
        )

    async def require_child(self, db: AsyncSession, link: BotSession) -> None:
        """Human follow-ups keep existing child ownership, without generated authority."""
        from .delegation_models import DelegatedSession
        delegated = await db.get(DelegatedSession, link.session_id, populate_existing=True)
        parent = await db.get(BotSession, link.parent_session_id) if link.parent_session_id else None
        initial = await db.get(BotTurnAuthority, delegated.initial_turn_id) if delegated else None
        if (
            delegated is None or parent is None or initial is None or link.role != "child"
            or parent.bot_id != link.bot_id or initial.bot_id != link.bot_id
            or parent.audience != link.audience or parent.generation != link.generation
            or delegated.parent_session_id != link.parent_session_id
        ):
            raise PermissionError("This bot child has no original delegation.")

    async def bind(self, db: AsyncSession, turn: Turn, admitted: AdmittedBotInput) -> None:
        receipt = await db.get(BotInputReceipt, admitted.authority.input_id)
        link = await db.get(BotSession, turn.session_id)
        if (
            receipt is None or receipt.turn_id is not None or receipt.sender_id != turn.actor_id
            or receipt.bot_id != admitted.authority.bot_id or admitted.session_id != turn.session_id
            or link is None or link.bot_id != receipt.bot_id
            or json.loads(turn.connections) != [grant.id for grant in admitted.grants]
        ):
            raise PermissionError("Bot turn authority does not match its admitted input.")
        receipt.turn_id = turn.id
        db.add(BotTurnAuthority(
            turn_id=turn.id, bot_id=receipt.bot_id, input_id=receipt.id,
            authority=self.database.security.seal(AUTHORITY.dump_json(admitted.authority)),
            instructions=self.database.security.seal(admitted.instructions),
        ))
        if admitted.authority.slack is not None and admitted.authority.promise is None:
            from .bot_slack_models import BotSlackTurnRoute, BotSlackTurnSource
            db.add(BotSlackTurnSource(
                turn_id=turn.id, inbox_id=admitted.authority.slack.inbox_id,
            ))
            if admitted.authority.conversation_scope == "bot":
                db.add(BotSlackTurnRoute(
                    turn_id=turn.id, subscription_id=admitted.authority.slack.thread_id,
                ))

    async def continuation(
        self, db: AsyncSession, previous: Turn, session: Session, *, source: Literal["approval", "delegation", "answer", "account_consent"],
        request_key: str, fingerprint: str, approved_resource: BotConnectionAuthority | None = None,
    ) -> AdmittedBotInput | None:
        """Copy bounded authority with explicit parent provenance in the caller's transaction."""
        original = await self.authorize(db, previous, lock=True)
        if original is None:
            return None
        authority, grants = original
        if (source == "account_consent") != (approved_resource is not None):
            raise PermissionError("Account continuation requires exactly one reviewed grant.")
        if approved_resource is not None:
            resolved = await self.database.bot_resources.resolve(db, authority.bot_id, [approved_resource])
            if (authority.slack or authority.peer or authority.promise or resolved[0].giver_id != previous.actor_id
                    or not resolved[0].grant.read_only or approved_resource in authority.resources):
                raise PermissionError("Account consent requires the original web requester's private read grant.")
            authority = replace(authority, resources=[*authority.resources, approved_resource])
            grants = [*grants, resolved[0].grant]
        if source in {"account_consent", "answer"}:
            await self._check_budget(db, authority.bot_id)
        binding = await db.get(BotTurnAuthority, previous.id)
        parent = await db.get(BotSession, previous.session_id)
        assert binding is not None and parent is not None
        if source == "delegation":
            if session.id == previous.session_id or session.owner_id != authority.payer_id or session.surface != "bot":
                raise PermissionError("A bot child needs its own bot-owned conversation.")
            db.add(BotSession(
                session_id=session.id, bot_id=authority.bot_id, role="child", audience=authority.session_audience,
                generation=parent.generation, parent_session_id=previous.session_id,
            ))
        elif session.id != previous.session_id:
            raise PermissionError("An approval cannot change the bot's conversation.")
        receipt = BotInputReceipt(
            id=new_id(), bot_id=authority.bot_id, sender_id=previous.actor_id, source=source,
            parent_turn_id=previous.id,
            request_key=hashlib.sha256(f"{previous.id}:{request_key}".encode()).hexdigest(),
            fingerprint=fingerprint,
        )
        db.add(receipt)
        await db.flush()
        return AdmittedBotInput(
            session.id, replace(authority, input_id=receipt.id),
            self.database.security.unseal(binding.instructions).decode(), grants,
            session.model if source == "delegation" else previous.model,
        )

    async def saved(self, db: AsyncSession, turn: Turn) -> BotExecutionAuthority | None:
        link = await db.get(BotSession, turn.session_id, populate_existing=True)
        binding = await db.get(BotTurnAuthority, turn.id, populate_existing=True)
        session = (await db.execute(select(
            Session.surface, Session.owner_id, Session.visibility, Session.deleted, Session.archived,
        ).where(Session.id == turn.session_id))).one_or_none()
        if link is None:
            if binding is not None or (session is not None and session.surface == "bot"):
                raise PermissionError("Bot authority requires persistent session ownership.")
            return None
        if binding is None:
            raise PermissionError("This bot turn has no admitted authority.")
        authority = AUTHORITY.validate_json(self.database.security.unseal(binding.authority))
        receipt = await db.get(BotInputReceipt, binding.input_id, populate_existing=True)
        if (
            receipt is None or receipt.bot_id != link.bot_id or receipt.sender_id != turn.actor_id
            or receipt.turn_id != turn.id
            or binding.bot_id != link.bot_id or authority.bot_id != link.bot_id
            or authority.input_id != receipt.id or authority.session_audience != link.audience
            or (authority.slack is None and authority.audience != "web")
            or session is None or session.owner_id != authority.payer_id or session.surface != "bot"
            or session.visibility != "private" or session.deleted or session.archived
        ):
            raise PermissionError("The bot's original input and session authority do not match.")
        if authority.promise is not None and receipt.source not in {"promise", "approval", "delegation"}:
            raise PermissionError("An ordinary input cannot acquire promise execution authority.")
        if receipt.source == "web":
            if (
                receipt.parent_turn_id is not None or link.audience != "web"
                or authority.slack is not None or authority.peer is not None
            ):
                raise PermissionError("A web input requires its own bot admission.")
            if link.role == "child":
                await self.require_child(db, link)
            elif link.role != "coordinator":
                raise PermissionError("This bot conversation does not accept web input.")
        elif receipt.source == "promise":
            await self.database.bot_promises.wakes.saved(db, turn, authority, receipt, link)
        elif receipt.source == "automation":
            from .automations.product_automation_models import (
                ProductAutomationOccurrence,
                ProductAutomationTurn,
            )
            generated = await db.get(ProductAutomationTurn, turn.id)
            occurrence = await db.scalar(select(ProductAutomationOccurrence).where(
                ProductAutomationOccurrence.turn_id == turn.id,
                ProductAutomationOccurrence.session_id == turn.session_id,
                ProductAutomationOccurrence.owner_id == turn.actor_id,
            ))
            if (
                receipt.parent_turn_id is not None or link.role != "coordinator"
                or link.audience != "web" or authority.slack is not None or authority.peer is not None
                or generated is None or generated.origin_turn_id != turn.id or occurrence is None
            ):
                raise PermissionError("A scheduled bot input requires its committed occurrence receipt.")
        elif receipt.source == "slack":
            if authority.peer is not None:
                raise PermissionError("Slack input cannot acquire peer provenance.")
            await self.database.bot_slack_inputs.saved(db, turn, link, authority, receipt)
        elif receipt.source == "peer":
            from .bot_peer_execution import validate_source
            await validate_source(self.database, db, turn, authority, receipt, link)
        else:
            parent = await db.get(Turn, receipt.parent_turn_id, options=[
                load_only(Turn.id, Turn.session_id, Turn.actor_id, Turn.status),
            ]) if receipt.parent_turn_id else None
            parent_binding = await db.get(BotTurnAuthority, parent.id) if parent else None
            if parent is None or parent_binding is None or parent.actor_id != turn.actor_id:
                raise PermissionError("A bot continuation requires its original parent.")
            parent_authority = AUTHORITY.validate_json(self.database.security.unseal(parent_binding.authority))
            if receipt.source == "account_consent":
                from .bot_account_decisions import saved_grant
                approved = await saved_grant(self.database, db, turn, parent, receipt)
                parent_authority = replace(parent_authority, resources=[*parent_authority.resources, approved])
            if (
                replace(parent_authority, input_id=authority.input_id) != authority
                or self.database.security.unseal(parent_binding.instructions)
                != self.database.security.unseal(binding.instructions)
            ):
                raise PermissionError("A bot continuation cannot expand its parent's authority.")
            if receipt.source == "approval":
                if parent.session_id != turn.session_id or parent.status != "resumed" or not turn.deferred_results:
                    raise PermissionError("The bot approval has no resumed parent.")
            elif receipt.source in {"answer", "account_consent"}:
                from .bot_questions import saved_answer
                if receipt.fingerprint != turn.request_fingerprint:
                    raise PermissionError("The bot answer receipt changed.")
                await saved_answer(db, turn, parent)
            elif receipt.source == "delegation":
                from .delegation_models import DelegatedSession
                delegated = await db.get(DelegatedSession, turn.session_id)
                if (
                    link.role != "child" or link.parent_session_id != parent.session_id
                    or delegated is None or delegated.parent_turn_id != parent.id or delegated.initial_turn_id != turn.id
                ):
                    raise PermissionError("The bot child has no admitted delegation.")
            else:
                raise PermissionError("This bot input source is not supported.")
        return authority

    async def authorize(
        self, db: AsyncSession, turn: Turn, *, scope: RunScope | None = None, lock: bool = False,
        peer_ancestors: frozenset[str] = frozenset(),
    ) -> tuple[BotExecutionAuthority, list[Grant]] | None:
        if turn.id in peer_ancestors or len(peer_ancestors) >= 8:
            raise PermissionError("Peer execution cannot repeat or exceed its admitted call path.")
        saved = await self.saved(db, turn)
        if saved is None:
            if scope is not None and scope.bot is not None:
                raise PermissionError("An ordinary turn cannot acquire bot authority.")
            return None
        if scope is not None and (
            scope.bot != saved or scope.session_id != turn.session_id or scope.turn_id != turn.id
            or scope.actor_id != turn.actor_id or scope.model != turn.model
            or scope.authority != ExecutionContext("bot", "bot")
            or scope.visibility != "private" or scope.surface != "bot"
        ):
            raise PermissionError("The bot's admitted authority cannot be replaced.")
        if self.database.product_authority_enabled:
            sender_grant = await self.database._saved_product_grant(db, turn)
            await self.database._check_product_turn(db, turn, scope.product_grant if scope else sender_grant)
        query = select(Bot).where(Bot.id == saved.bot_id).execution_options(populate_existing=True)
        bot = await db.scalar(query.with_for_update() if lock else query)
        sender = await db.get(User, turn.actor_id, populate_existing=True)
        state = await db.get(BotRuntimeState, saved.bot_id, populate_existing=True)
        ownership = await db.get(BotSession, turn.session_id, populate_existing=True)
        if (
            bot is None or bot.state != "active" or bot.authority_revision != saved.authority_revision
            or sender is None or not sender.enabled or sender.auth_version != saved.sender_auth_version
            or state is None or state.payer_id != saved.payer_id or state.payer_auth_version != saved.payer_auth_version
            or bot.owner_id != state.payer_id
            or ownership is None or ownership.generation != state.generation
            or (ownership.role == "coordinator" and state.session_id != turn.session_id)
        ):
            raise PermissionError("The bot's access or lifecycle changed.")
        if saved.memory_scope != await self.memory_scope(db, bot.id):
            raise PermissionError("The bot's admitted memory scope changed.")
        if saved.conversation_scope != await self.conversation_scope(db, bot.id):
            raise PermissionError("The bot's admitted conversation scope changed.")
        await self.database.bot_promises.wakes.authorize(db, turn, saved)
        if saved.peer is not None:
            from .bot_peer_execution import authorize_source
            await authorize_source(self.database, db, turn.actor_id, saved, peer_ancestors | {turn.id})
        elif saved.slack is not None:
            await self.database.bot_slack_inputs.authorize(db, saved, sender)
        else:
            permissions = await self.database.bots.permissions(db, bot, sender)
            if not permissions.can_use:
                raise PermissionError("The original sender can no longer use this bot.")
        if await self.payer(db, state) != saved.payer_product_grant:
            raise PermissionError("The bot's original billing authority changed.")
        grants = [item.grant for item in await self.database.bot_resources.resolve(
            db, bot.id, saved.resources, audience=saved.audience,
        )]
        await self.database.bot_peers.resolve(db, bot.id, saved.peers, audience=saved.audience)
        if json.loads(turn.connections) != [grant.id for grant in grants]:
            raise PermissionError("The bot's admitted accounts cannot be replaced.")
        if scope is not None and grants != scope.grants:
            raise PermissionError("The bot's admitted resource permissions changed.")
        return saved, grants

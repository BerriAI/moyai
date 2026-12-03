"""Signed bot inbox → attributed native turn, within one admission transaction.

SlackHost owns normalization and mention/subscription semantics. This adapter
owns the bot installation, verified sender, conversation audience and receipt.
It does not borrow the deployment-wide Slack token or a sender's tool accounts.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass, replace
from typing import TYPE_CHECKING, Any

from agentchat.channels.slack.host import SlackHost
from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from .bot_authority import (
    BotExecutionAuthority,
    BotSlackDestinationAcceptance,
    BotSlackPolicyAuthority,
    BotSlackSource,
)
from .bot_execution_models import BotInputReceipt, BotRuntimeState, BotSession
from .bot_models import Bot
from .bot_slack_identity import BotSlackIdentity, BotSlackSender
from .bot_slack_models import BotSlackApp, BotSlackSubscription, BotSlackThread, BotSlackTurnRoute
from .contracts import NewMessage
from .inbound_events import InboundEvent
from .models import Session, SlackInbox, Turn, User, new_id
from .product_slack_events import SlackMessage

if TYPE_CHECKING:
    from .database import Database


class BotSlackAttachments(BaseModel):
    model_config = ConfigDict(extra="forbid")
    actor_id: str
    auth_version: int
    sender_link: str
    installation_id: str
    generation: int
    message_key: str
    uploads: list[str]
    images: list[str]
    files: list[dict[str, Any]]
    context: str

    def check(self, verified: VerifiedBotSlackInput) -> None:
        if (
            self.actor_id != verified.actor.id or self.auth_version != verified.actor.auth_version
            or self.sender_link != verified.sender.link or self.installation_id != verified.app.id
            or self.generation != verified.app.generation or self.message_key != verified.message.key
        ):
            raise PermissionError("The attachments belong to an earlier Slack sender or installation.")


class BotSlackEnvelope(BaseModel):
    model_config = ConfigDict(extra="forbid")
    installation_id: str
    bot_id: str
    generation: int
    envelope: dict[str, Any]
    attachments: BotSlackAttachments | None = None
    destination_acceptance: BotSlackDestinationAcceptance | None = None


@dataclass(frozen=True)
class VerifiedBotSlackInput:
    app: BotSlackApp
    bot: Bot
    actor: User
    sender: BotSlackSender
    message: SlackMessage
    thread: BotSlackThread | BotSlackSubscription | None
    policy: BotSlackPolicyAuthority


def audience(installation_id: str, generation: int, team: str, channel: str) -> str:
    return "slack:" + hashlib.sha256(json.dumps([installation_id, generation, team, channel]).encode()).hexdigest()


def message_body(
    message: SlackMessage, actor_id: str, installation_id: str, generation: int,
    attachments: BotSlackAttachments | None = None,
) -> NewMessage:
    key = hashlib.sha256(json.dumps([installation_id, generation, message.key]).encode()).hexdigest()
    context = ""
    provenance: dict[str, Any] = {key: value for key, value in message.origin.items() if key != "event_id"}
    if attachments is not None:
        context = attachments.context
        provenance["files"] = attachments.files
    elif message.event.get("files"):
        context = (
            "\n\nSlack attachment import is unavailable for this bot input. Do not claim to have read "
            "the attachments. Ask the sender to paste the relevant content when needed."
        )
    return NewMessage.from_event(InboundEvent(
        source="slack", sender_id=actor_id, deduplication_key=key,
        text=message.prompt, model_context=context,
        attachments=tuple(attachments.images) if attachments is not None else (),
        provenance=provenance,
    ), mode="when_idle")


class BotSlackInputs:
    def __init__(self, database: Database):
        self.database = database
        self.identities = BotSlackIdentity(database)

    def envelope(self, inbox: SlackInbox) -> BotSlackEnvelope:
        return BotSlackEnvelope.model_validate_json(self.database.security.unseal(inbox.payload))

    @staticmethod
    def message(saved: BotSlackEnvelope, app: BotSlackApp) -> tuple[SlackHost, SlackMessage | None]:
        if (
            saved.installation_id != app.id or saved.bot_id != app.bot_id or saved.generation != app.generation
            or app.installation is None or not app.bot_user_id or not app.team_id
            or saved.envelope.get("api_app_id") != app.app_id or saved.envelope.get("team_id") != app.team_id
        ):
            raise PermissionError("The admitted Slack installation changed.")
        host = SlackHost(bot_user_id=app.bot_user_id, workspace_id=app.team_id)
        event = saved.envelope.get("event")
        if not isinstance(event, dict) or (
            event.get("type") not in {"message", "app_mention"}
            or event.get("subtype") not in {None, "file_share"}
            or event.get("bot_id") or event.get("bot_profile") or event.get("user") == app.bot_user_id
            or saved.envelope.get("is_ext_shared_channel") or event.get("is_ext_shared_channel")
        ):
            return host, None
        message = SlackMessage.parse(saved.envelope, event, host)
        if message is not None and message.command is None:
            from .bot_slack_controls import additional_command
            message = replace(message, command=additional_command(message.prompt))
        return host, message

    @staticmethod
    def channel(app: BotSlackApp, message: SlackMessage) -> None:
        channel = message.origin["channel_id"]
        if message.direct and channel.startswith("D"):
            return
        if channel.startswith(("C", "G")) and not message.direct and channel in json.loads(app.channels):
            return
        raise PermissionError("This Slack channel is not enabled for the bot.")

    def fingerprint(self, body: NewMessage) -> str:
        return self.database.security.object_id(json.dumps(
            [body.model_dump(mode="json"), body.source], sort_keys=True,
        ).encode())

    async def thread(
        self, db: AsyncSession, app: BotSlackApp, message: SlackMessage,
    ) -> BotSlackThread | BotSlackSubscription | None:
        model = (
            BotSlackSubscription
            if await self.database.bot_execution.conversation_scope(db, app.bot_id) == "bot"
            else BotSlackThread
        )
        return await db.scalar(select(model).where(
            model.installation_id == app.id, model.generation == app.generation,
            model.channel_id == message.origin["channel_id"], model.thread_ts == message.origin["thread_ts"],
        ))

    async def control_target(
        self, db: AsyncSession, thread: BotSlackThread | BotSlackSubscription,
    ) -> tuple[Session, str | None]:
        """Find this source's root, never a later web or different Slack turn."""
        if isinstance(thread, BotSlackThread):
            session_id = thread.session_id
            latest = None
        else:
            latest = await db.scalar(select(Turn).join(
                BotSlackTurnRoute, BotSlackTurnRoute.turn_id == Turn.id,
            ).join(BotSession, BotSession.session_id == Turn.session_id).where(
                BotSlackTurnRoute.subscription_id == thread.id, BotSession.role == "coordinator",
            ).order_by(Turn.created_at.desc(), Turn.id.desc()).limit(1))
            if latest is None:
                raise HTTPException(409, "This Slack thread has no task to control.")
            session_id = latest.session_id
        await db.execute(update(Session).where(
            Session.id == session_id,
        ).values(revision=Session.revision + 1))
        session = await db.get(Session, session_id, populate_existing=True)
        if session is None:
            raise HTTPException(404, "The Slack task is unavailable.")
        target = latest.id if latest is not None else session.active_turn or await db.scalar(select(Turn.id).where(
            Turn.session_id == session.id,
        ).order_by(Turn.created_at.desc(), Turn.id.desc()).limit(1))
        return session, target

    async def root_session_id(self, db: AsyncSession, authority: BotExecutionAuthority) -> str:
        thread, _ = await self.origin(db, authority)
        if isinstance(thread, BotSlackThread):
            return thread.session_id
        assert authority.slack is not None and authority.slack.session_id is not None
        return authority.slack.session_id

    async def inspect(
        self, db: AsyncSession, inbox: SlackInbox, *, lock: bool = False,
    ) -> VerifiedBotSlackInput | None:
        """Verify the signed source before transport reads or native admission."""
        saved = self.envelope(inbox)
        app = await self.database.bot_slack._app(db, saved.bot_id)
        _, message = self.message(saved, app)
        if message is None:
            return None
        sender = await self.identities.resolve(db, message.origin["team_id"], message.origin["user_id"])
        actor = await self.identities.actor(db, sender)
        bot, policy = await self.database.bot_slack.policies.admit(db, actor, saved.bot_id, lock=lock)
        app = await self.database.bot_slack._app(db, saved.bot_id, lock=lock)
        host, message = self.message(saved, app)
        assert message is not None
        self.channel(app, message)
        await self.database.bot_slack.destinations.authorize(
            db, app, message.origin["channel_id"], saved.destination_acceptance,
        )
        if bot.state != "active":
            raise PermissionError("The bot is not active.")
        thread = await self.thread(db, app, message)
        if not host.accepts(message.source, subscribed=thread is not None):
            return None
        return VerifiedBotSlackInput(app, bot, actor, sender, message, thread, policy)

    async def admit(self, inbox_id: str) -> Turn | None:
        """Consume one durable input; competing/retried envelopes share one turn."""
        async with self.database._admission_session(None) as db:
            inbox = await db.get(SlackInbox, inbox_id, with_for_update=True, populate_existing=True)
            if inbox is None or inbox.status not in {"bot_pending", "bot_admitted", "bot_controlled"}:
                return None
            await db.execute(update(SlackInbox).where(SlackInbox.id == inbox_id).values(status=SlackInbox.status))
            verified = await self.inspect(db, inbox, lock=True)
            if verified is None:
                inbox.status = "bot_ignored"
                return None
            app, bot, actor, sender, message, thread = (
                verified.app, verified.bot, verified.actor, verified.sender, verified.message, verified.thread,
            )
            if message.command is not None:
                from .bot_slack_controls import BotSlackControls
                return await BotSlackControls(self.database).consume(db, actor, inbox, app, message, thread)
            attachments = self.envelope(inbox).attachments
            if attachments is not None:
                attachments.check(verified)
            body = message_body(message, actor.id, app.id, app.generation, attachments)
            fingerprint = self.fingerprint(body)
            existing = await db.scalar(select(BotInputReceipt).where(
                BotInputReceipt.bot_id == bot.id, BotInputReceipt.source == "slack",
                BotInputReceipt.request_key == body.request_key,
            ))
            if existing is not None:
                if existing.sender_id != actor.id or existing.fingerprint != fingerprint or not existing.turn_id:
                    raise HTTPException(409, "This Slack message already belongs to another admitted input.")
                turn = await db.get(Turn, existing.turn_id)
                if turn is None:
                    raise PermissionError("The original Slack turn is unavailable.")
                inbox.status = "bot_admitted"
                return turn
            state = await db.get(BotRuntimeState, bot.id)
            if state is None:
                raise PermissionError("The creator must authorize this bot's billing before Slack work starts.")
            await self.database.bot_execution.payer(db, state)
            audience_id = audience(app.id, app.generation, message.origin["team_id"], message.origin["channel_id"])
            shared = await self.database.bot_execution.conversation_scope(db, bot.id) == "bot"
            if shared:
                session = await self.database.bot_execution.coordinator(db, actor, bot)
                if thread is None:
                    thread = BotSlackSubscription(
                        installation_id=app.id, generation=app.generation, app_id=app.app_id,
                        team_id=message.origin["team_id"], channel_id=message.origin["channel_id"],
                        thread_ts=message.origin["thread_ts"],
                    )
                    db.add(thread)
                    await db.flush()
                if not isinstance(thread, BotSlackSubscription):
                    raise PermissionError("The Slack conversation policy changed.")
            elif thread is None:
                session = Session(
                    id=new_id(), owner_id=bot.owner_id, title=f"{bot.name} · Slack",
                    visibility="private", surface="bot", model=state.model,
                )
                db.add(session)
                await db.flush()
                thread = BotSlackThread(
                    installation_id=app.id, generation=app.generation, app_id=app.app_id,
                    team_id=message.origin["team_id"], channel_id=message.origin["channel_id"],
                    thread_ts=message.origin["thread_ts"], session_id=session.id,
                )
                db.add(thread)
                db.add(BotSession(
                    session_id=session.id, bot_id=bot.id, role="slack", audience=audience_id,
                    generation=state.generation,
                ))
                await db.flush()
            else:
                if not isinstance(thread, BotSlackThread):
                    raise PermissionError("The Slack conversation policy changed.")
                session = await db.get(Session, thread.session_id, populate_existing=True)
                link = await db.get(BotSession, thread.session_id, populate_existing=True)
                if (
                    session is None or link is None or session.owner_id != bot.owner_id
                    or session.surface != "bot" or session.visibility != "private" or session.archived or session.deleted
                    or link.bot_id != bot.id or link.role != "slack" or link.generation != state.generation
                    or link.audience != audience_id
                ):
                    raise PermissionError("The Slack thread's bot ownership changed.")
            source = BotSlackSource(
                inbox_id=inbox.id, thread_id=thread.id, installation_id=app.id,
                installation_generation=app.generation, app_id=app.app_id, team_id=thread.team_id,
                channel_id=thread.channel_id, thread_ts=thread.thread_ts,
                message_ts=message.origin["message_ts"], user_id=message.origin["user_id"], sender_link=sender.link,
                session_id=session.id if shared else None,
                policy=verified.policy,
                destination_acceptance=self.envelope(inbox).destination_acceptance,
            )
            admitted = await self.database.bot_execution.capture(
                db, actor, bot, session, body, source="slack", fingerprint=fingerprint, slack=source,
            )
            if attachments is not None:
                from .slack_input_files import SlackInputFiles
                await SlackInputFiles.bind(db, actor.id, session.id, attachments.uploads)
            # The pending source capability is checked inside native admission.
            # This state and the new turn commit together or roll back together.
            inbox.status = "bot_admitted"
            turn = await self.database.admission.submit(actor, session.id, body, db=db, bot_input=admitted)
            return turn

    async def origin(
        self, db: AsyncSession, authority: BotExecutionAuthority,
    ) -> tuple[BotSlackThread | BotSlackSubscription, SlackMessage]:
        source = authority.slack
        if source is None:
            raise PermissionError("The bot has no Slack source authority.")
        app = await db.get(BotSlackApp, authority.bot_id, populate_existing=True)
        model = BotSlackSubscription if authority.conversation_scope == "bot" else BotSlackThread
        thread = await db.get(model, source.thread_id, populate_existing=True)
        inbox = await db.get(SlackInbox, source.inbox_id, populate_existing=True)
        if app is None or thread is None or inbox is None or inbox.status != "bot_admitted":
            raise PermissionError("The bot's original Slack source is unavailable.")
        _, message = self.message(self.envelope(inbox), app)
        if message is None or (
            source.installation_id != app.id or source.installation_generation != app.generation
            or source.installation_id != thread.installation_id or source.installation_generation != thread.generation
            or source.app_id != thread.app_id or source.app_id != app.app_id
            or source.team_id != thread.team_id or source.channel_id != thread.channel_id
            or source.thread_ts != thread.thread_ts
            or authority.audience != audience(app.id, app.generation, thread.team_id, thread.channel_id)
            or any(message.origin[key] != getattr(source, key) for key in (
                "team_id", "channel_id", "thread_ts", "message_ts", "user_id",
            ))
        ):
            raise PermissionError("The bot's Slack message provenance cannot be replaced.")
        if isinstance(thread, BotSlackSubscription):
            root = await db.get(BotSession, source.session_id) if source.session_id else None
            if root is None or root.bot_id != authority.bot_id or root.role != "coordinator" or root.audience != "web":
                raise PermissionError("The shared Slack source requires its original coordinator.")
        elif source.session_id is not None:
            raise PermissionError("An isolated Slack thread cannot acquire shared coordinator provenance.")
        self.channel(app, message)
        await self.database.bot_slack.destinations.authorize(
            db, app, source.channel_id, source.destination_acceptance,
        )
        return thread, message

    async def saved(
        self, db: AsyncSession, turn: Turn, link: BotSession, authority: BotExecutionAuthority, receipt: BotInputReceipt,
    ) -> None:
        thread, message = await self.origin(db, authority)
        source = authority.slack
        assert source is not None
        if isinstance(thread, BotSlackSubscription):
            route = await db.get(BotSlackTurnRoute, turn.id)
            valid = (
                link.role == "coordinator" and source.session_id == turn.session_id
                and route is not None and route.subscription_id == thread.id
            )
        else:
            valid = link.role == "slack" and thread.session_id == turn.session_id
        if not valid or receipt.parent_turn_id is not None:
            raise PermissionError("A Slack input requires its original bot thread.")
        inbox = await db.get(SlackInbox, source.inbox_id)
        assert inbox is not None
        body = message_body(
            message, turn.actor_id, source.installation_id, source.installation_generation, self.envelope(inbox).attachments,
        )
        if (
            receipt.request_key != body.request_key or receipt.fingerprint != self.fingerprint(body)
            or self.database.security.unseal(turn.prompt).decode() != body.prompt
        ):
            raise PermissionError("The admitted Slack message cannot be replaced.")

    async def authorize(self, db: AsyncSession, authority: BotExecutionAuthority, actor: User) -> None:
        await self.origin(db, authority)
        source = authority.slack
        assert source is not None
        sender = await self.identities.resolve(db, source.team_id, source.user_id)
        if sender.user_id != actor.id or sender.link != source.sender_link:
            raise PermissionError("The Slack sender's original individual relationship changed.")
        await self.database.bot_slack.policies.authorize(db, authority.bot_id, actor, source.policy)

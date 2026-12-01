"""Explicit bot messages over the existing delivery ledger and identity policy.

Staging is transactional and has no Slack write. The ordinary bot transport owns
dispatch, backoff and uncertain-outcome reconciliation.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import re
from typing import TYPE_CHECKING

from aiohttp import ClientError
from fastapi import HTTPException
from pydantic import TypeAdapter
from slack_sdk.errors import SlackApiError
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from .background_stop import finish
from .bot_execution_models import BotSession
from .bot_models import Bot
from .bot_slack_identity import BotSlackIdentity
from .bot_slack_models import BotSlackApp, BotSlackTurnSource
from .bot_slack_outbound_contracts import (
    DM_ID,
    BotSlackMessageInput,
    BotSlackMessageReceipt,
    BotSlackMessageStatus,
    BotSlackOutboundDestination,
    BotSlackRecipient,
)
from .bot_slack_policy import BotSlackPolicies
from .bot_slack_profiles import BotSlackProfiles
from .contracts import RunScope
from .models import Delivery, Event, Session, Turn, User, new_id
from .slack_messages import pr_cards, thread_message

if TYPE_CHECKING:
    from .database import Database


USER_ID = re.compile(r"^[UW][A-Z0-9]{5,99}$")
CHANNEL_ID = re.compile(r"^[CG][A-Z0-9]{5,99}$")
EVENT_KIND = "bot_slack_outbound"
DESTINATION = TypeAdapter(BotSlackOutboundDestination)


class BotSlackOutbox:
    def __init__(self, database: Database):
        self.database = database
        self.identities = BotSlackIdentity(database)
        self.policies = BotSlackPolicies(database)

    def require_direct_messages(self) -> None:
        if self.database.product_authority_enabled and not self.database._identity().settings.slack_dm_enabled:
            raise HTTPException(403, "Organization Slack direct messages are disabled.")

    async def installation(self, scope: RunScope) -> tuple[BotSlackApp, str]:
        await self.database.authorize_scope(scope)
        if scope.bot is None or scope.bot.conversation_scope != "bot":
            raise PermissionError("Explicit Slack messages require a bot with reviewed shared context.")
        bot_id = scope.bot.bot_id

        async def credentials():
            async with self.database.sessions.begin() as db:
                await self.database.authorize_scope(scope, db=db)
                app = await self.database.bot_slack._app(db, bot_id, lock=True)
                if not app.team_id or not app.bot_user_id:
                    raise HTTPException(409, "Connect this bot's own Slack app before sending.")
                token = await self.database.bot_slack.token(db, app)
                if "chat:write" not in (self.database.bot_slack.installed(app).bot_scopes or []):
                    raise HTTPException(409, "This bot's Slack installation cannot send messages.")
                return app, token
        return await finish(asyncio.create_task(credentials()))

    async def resolve(
        self, scope: RunScope, recipient: str, *, operation_id: str = "", thread_ts: str | None = None,
    ) -> tuple[BotSlackRecipient, BotSlackOutboundDestination]:
        app, token = await self.installation(scope)
        target = recipient.strip()
        requester = target == "me"
        if requester:
            if scope.product_grant is not None:
                target = (await self.database._identity().require_current(scope.product_grant)).email
            else:
                async with self.database.sessions() as db:
                    actor = await db.get(User, scope.actor_id)
                    target = actor.slack_user_id if actor and actor.slack_user_id else ""
            if not target:
                raise HTTPException(409, "The current requester has no verified Slack identity.")
        if "@" in target:
            try:
                result = await self.database.bot_slack.client(token).api_call(
                    "users.lookupByEmail", params={"email": target},
                )
            except (SlackApiError, ClientError, TimeoutError, OSError):
                raise HTTPException(409, "This bot could not resolve that Slack account.") from None
            target = (result.get("user") or {}).get("id", "")
        if not isinstance(target, str) or not (USER_ID.fullmatch(target) or CHANNEL_ID.fullmatch(target)):
            raise HTTPException(422, "Use me, an exact email, a Slack user ID, or a selected channel ID.")
        if USER_ID.fullmatch(target):
            self.require_direct_messages()
            if thread_ts is not None:
                raise HTTPException(422, "Start a bot DM without a thread timestamp.")
            await BotSlackProfiles(self.database).refresh_user(
                app.bot_id, app.id, app.generation, app.team_id or "", target,
            )
        else:
            if target not in json.loads(app.channels):
                raise HTTPException(403, "This channel is not selected for this bot.")
            await self.verify_channel(app, token, target)
        async with self.database.sessions.begin() as db:
            await self.database.authorize_scope(scope, db=db)
            current = await self.database.bot_slack._app(db, app.bot_id)
            if current.id != app.id or current.generation != app.generation or current.installation is None:
                raise PermissionError("The bot's Slack installation changed.")
            policy = await self.policies.current(db, app.bot_id)
            recipient_id, link, grant, name = None, None, None, target
            if USER_ID.fullmatch(target):
                sender = await self.identities.resolve(db, app.team_id or "", target)
                actor = await self.identities.actor(db, sender)
                await self.policies.admit(db, actor, app.bot_id)
                if requester and actor.id != scope.actor_id:
                    raise PermissionError("The requester's Slack identity changed.")
                recipient_id, link, name = actor.id, sender.link, actor.display_name
                grant = sender.principal.grant if sender.principal is not None else None
            elif target not in json.loads(current.channels):
                raise PermissionError("This channel is no longer selected for the bot.")
            destination = BotSlackOutboundDestination(
                bot_id=app.bot_id, installation_id=app.id, generation=app.generation,
                team_id=app.team_id or "", channel=target, thread_ts=thread_ts,
                operation_id=operation_id, recipient_id=recipient_id,
                recipient_link=link, recipient_grant=grant, policy=policy,
            )
            return BotSlackRecipient(
                recipient=target, kind="user" if recipient_id else "channel", name=name,
            ), destination

    async def verify_channel(self, app: BotSlackApp, token: str, channel: str) -> None:
        try:
            result = await self.database.bot_slack.client(token).conversations_info(channel=channel)
        except (SlackApiError, ClientError, TimeoutError, OSError):
            raise HTTPException(503, "The bot could not verify this Slack channel.") from None
        saved = result.get("channel") or {}
        if (
            saved.get("id") != channel or not saved.get("is_member") or saved.get("is_archived")
            or saved.get("is_ext_shared") or saved.get("is_org_shared")
            or saved.get("is_shared")
        ):
            raise PermissionError("Choose a selected, joined channel in this bot's own workspace.")

    async def send(self, scope: RunScope, call_id: str, body: BotSlackMessageInput) -> BotSlackMessageReceipt:
        await self.database.authorize_scope(scope)
        if not call_id or scope.bot is None or scope.bot.conversation_scope != "bot":
            raise PermissionError("A native shared-bot tool call is required.")
        identity = hashlib.sha256(f"{scope.turn_id}:{scope.root_run_id}:{call_id}".encode()).hexdigest()
        key = EVENT_KIND + ":" + identity
        fingerprint = hashlib.sha256(body.model_dump_json().encode()).hexdigest()
        async with self.database.sessions() as db:
            previous = await db.scalar(select(Event).where(Event.identity == key))
            if previous:
                return await self.receipt(db, previous, fingerprint=fingerprint, replayed=True)
        _, destination = await self.resolve(
            scope, body.recipient, operation_id=identity, thread_ts=body.thread_ts,
        )
        async with self.database.sessions.begin() as db:
            if self.database.product_authority_enabled:
                await self.database._identity().admission_gate(db)
            # Same bot lock and SQLite fence as other bot mutations.
            await db.execute(update(Bot).where(Bot.id == scope.bot.bot_id).values(revision=Bot.revision))
            await self.database.authorize_scope(scope, db=db)
            previous = await db.scalar(select(Event).where(Event.identity == key))
            if previous:
                return await self.receipt(db, previous, fingerprint=fingerprint, replayed=True)
            uncertain = await db.scalar(select(Delivery.id).join(
                BotSession, BotSession.session_id == Delivery.session_id,
            ).where(
                BotSession.bot_id == scope.bot.bot_id, Delivery.slack_app == "bot",
                Delivery.identity.startswith("bot-slack:outbound:"), Delivery.status == "sending",
            ).limit(1))
            if uncertain is not None:
                raise PermissionError(
                    "An earlier bot message has an unconfirmed outcome. Check its original receipt; "
                    "a new send cannot resolve it.",
                )
            await self.authorize_target(db, destination)
            content = thread_message(body.text, "", cards=pr_cards(body.text, ""))
            delivery = Delivery(
                id=new_id(), identity=destination.identity(scope.turn_id), slack_app="bot",
                session_id=scope.session_id, turn_id=scope.turn_id,
                destination=destination.model_dump_json(), content=self.database.security.seal(content),
            )
            db.add(delivery)
            event = Event(
                session_id=scope.session_id, turn_id=scope.turn_id, kind=EVENT_KIND, identity=key,
                content=self.database.security.seal({
                    "fingerprint": fingerprint, "delivery_id": delivery.id,
                    "destination": destination.model_dump(mode="json"),
                    "content_digest": hashlib.sha256(json.dumps(content, sort_keys=True).encode()).hexdigest(),
                }),
            )
            db.add(event)
            await db.flush()
            return await self.receipt(db, event)

    async def receipt(
        self, db: AsyncSession, event: Event, *, fingerprint: str | None = None, replayed: bool = False,
    ) -> BotSlackMessageReceipt:
        value = json.loads(self.database.security.unseal(event.content))
        if fingerprint is not None and value["fingerprint"] != fingerprint:
            raise PermissionError("This message operation already has different arguments.")
        delivery = await db.get(Delivery, value["delivery_id"], populate_existing=True)
        if delivery is None or delivery.turn_id != event.turn_id or delivery.session_id != event.session_id:
            raise PermissionError("This message has no matching delivery receipt.")
        target = DESTINATION.validate_python(value["destination"])
        receipt = json.loads(self.database.security.unseal(delivery.receipt)) if delivery.receipt else {}
        states: dict[str, BotSlackMessageStatus] = {
            "pending": "queued", "sending": "uncertain", "sent": "sent",
            "rejected": "rejected", "suppressed": "suppressed",
        }
        return BotSlackMessageReceipt(
            operation_id=target.operation_id, recipient=target.channel,
            status=states[delivery.status], channel=receipt.get("channel"), ts=receipt.get("ts"),
            error=receipt.get("error"), replayed=replayed,
        )

    async def status(self, scope: RunScope, operation_id: str) -> BotSlackMessageReceipt:
        await self.database.authorize_scope(scope)
        if scope.bot is None:
            raise PermissionError("A bot execution is required.")
        async with self.database.sessions() as db:
            event = await db.scalar(select(Event).where(Event.identity == EVENT_KIND + ":" + operation_id))
            if event is None or event.kind != EVENT_KIND:
                raise HTTPException(404, "This bot message was not found.")
            value = json.loads(self.database.security.unseal(event.content))
            if value["destination"]["bot_id"] != scope.bot.bot_id:
                raise HTTPException(404, "This bot message was not found.")
            return await self.receipt(db, event)

    async def authorize_target(self, db: AsyncSession, target: BotSlackOutboundDestination) -> BotSlackApp:
        app = await self.database.bot_slack._app(db, target.bot_id)
        if (
            app.id != target.installation_id or app.generation != target.generation
            or app.team_id != target.team_id or app.installation is None
            or await self.policies.current(db, target.bot_id) != target.policy
        ):
            raise PermissionError("The bot installation or Slack policy changed.")
        if target.recipient_id is not None:
            self.require_direct_messages()
            if not USER_ID.fullmatch(target.channel):
                raise PermissionError("This recipient is not a Slack user.")
            sender = await self.identities.resolve(db, target.team_id, target.channel)
            grant = sender.principal.grant if sender.principal is not None else None
            if (
                sender.user_id != target.recipient_id or sender.link != target.recipient_link
                or grant != target.recipient_grant
            ):
                raise PermissionError("The original Slack recipient identity changed.")
            actor = await self.identities.actor(db, sender)
            await self.policies.admit(db, actor, target.bot_id)
        elif (
            target.recipient_link is not None or target.recipient_grant is not None
            or not CHANNEL_ID.fullmatch(target.channel)
            or target.channel not in json.loads(app.channels)
        ):
            raise PermissionError("This channel is not selected for the bot.")
        return app

    async def authorize(
        self, db: AsyncSession, delivery: Delivery, *, lock: bool = False, reconcile: bool = False,
        check_recipient: bool = True,
    ) -> BotSlackOutboundDestination:
        target = BotSlackOutboundDestination.model_validate_json(delivery.destination)
        turn = await db.get(Turn, delivery.turn_id, populate_existing=True)
        if (
            delivery.slack_app != "bot" or delivery.identity != target.identity(delivery.turn_id)
            or turn is None or turn.session_id != delivery.session_id
            or (reconcile and (delivery.status != "sending" or not delivery.claimed_at))
        ):
            raise PermissionError("This message has no original bot delivery.")
        authority = await self.database.bot_execution.authorize(db, turn, lock=lock)
        session = await db.get(Session, delivery.session_id, populate_existing=True)
        if (
            authority is None or authority[0].bot_id != target.bot_id
            or authority[0].conversation_scope != "bot" or session is None
            or (not reconcile and (
                session.status in {"stopped", "stopping"} or turn.status not in {"running", "waiting", "completed"}
                or (turn.status == "completed" and not turn.result_accepted)
            ))
        ):
            raise PermissionError("The original bot message is no longer authorized.")
        event = await db.scalar(select(Event).where(Event.identity == EVENT_KIND + ":" + target.operation_id))
        if event is None or event.kind != EVENT_KIND or event.turn_id != turn.id or event.session_id != turn.session_id:
            raise PermissionError("This message has no original accepted operation.")
        value = json.loads(self.database.security.unseal(event.content))
        content = json.loads(self.database.security.unseal(delivery.content))
        if (
            value["delivery_id"] != delivery.id or DESTINATION.validate_python(value["destination"]) != target
            or value["content_digest"] != hashlib.sha256(json.dumps(content, sort_keys=True).encode()).hexdigest()
        ):
            raise PermissionError("An accepted message cannot change its content or recipient.")
        if check_recipient:
            await self.authorize_target(db, target)
        return target

    async def refresh(self, delivery: Delivery, *, reconcile: bool = False) -> None:
        async with self.database.sessions() as db:
            source = await db.get(BotSlackTurnSource, delivery.turn_id)
        if source is not None:
            await BotSlackProfiles(self.database).refresh(source.inbox_id)
        async with self.database.sessions.begin() as db:
            target = await self.authorize(db, delivery, reconcile=reconcile, check_recipient=False)
            app = await self.database.bot_slack._app(db, target.bot_id, lock=True)
            if (
                app.id != target.installation_id or app.generation != target.generation
                or app.team_id != target.team_id or await self.policies.current(db, target.bot_id) != target.policy
            ):
                raise PermissionError("The bot installation or Slack policy changed.")
            token = await self.database.bot_slack.token(db, app)
        if target.recipient_id is not None:
            await BotSlackProfiles(self.database).refresh_user(
                app.bot_id, app.id, app.generation, target.team_id, target.channel, force=True,
            )
        else:
            await self.verify_channel(app, token, target.channel)

    async def dm_channel(self, token: str, user_id: str) -> str | None:
        """Read-only recovery after a lost U-id send response; never opens a DM."""
        cursor, matches = None, set()
        client = self.database.bot_slack.client(token)
        for _ in range(10):
            result = await client.conversations_list(types="im", limit=200, cursor=cursor)
            for channel in result.get("channels", []):
                identity = channel.get("id")
                if (
                    channel.get("user") == user_id and channel.get("is_im")
                    and isinstance(identity, str) and DM_ID.fullmatch(identity)
                ):
                    matches.add(identity)
            cursor = (result.get("response_metadata") or {}).get("next_cursor")
            if not cursor:
                return next(iter(matches)) if len(matches) == 1 else None
        return None

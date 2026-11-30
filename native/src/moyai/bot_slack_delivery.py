"""Bot replies over the shared delivery ledger and Slack SDK.

Staging has no provider effects. Sending claims persist before the HTTP request;
an uncertain result stays claimed and can only be reconciled by reading Slack.
The source installation, audience, sender and account grants remain authoritative
through publication. The runtime pump is enabled only with complete input controls.
"""

from __future__ import annotations

import asyncio
import json
import time
from datetime import datetime
from typing import TYPE_CHECKING

from agentchat.channels.slack.rendering import message_request
from agentchat.models import RichReply
from aiohttp import ClientError
from app.slack_format import STAMP, split_reply
from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict
from slack_sdk.errors import SlackApiError
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from .background_stop import finish
from .bot_authority import BotExecutionAuthority
from .bot_execution_models import BotSession
from .bot_slack_models import BotSlackApp
from .models import Delivery, DeliverySchedule, Event, Turn, new_id
from .slack import confirmed_delivery
from .slack_messages import pr_cards, thread_message
from .slack_progress import claim_delivery

if TYPE_CHECKING:
    from .runtime import Runtime


BOT_SLACK_APP = "bot"
PREFIX = "bot-slack:"


class BotSlackDestination(BaseModel):
    model_config = ConfigDict(extra="forbid")
    bot_id: str
    installation_id: str
    generation: int
    thread_id: str
    channel: str
    thread_ts: str
    part: int

    @classmethod
    def for_authority(cls, authority: BotExecutionAuthority, part: int) -> BotSlackDestination:
        source = authority.slack
        if source is None:
            raise PermissionError("This bot turn has no Slack reply destination.")
        return cls(
            bot_id=authority.bot_id, installation_id=source.installation_id,
            generation=source.installation_generation, thread_id=source.thread_id,
            channel=source.channel_id, thread_ts=source.thread_ts, part=part,
        )


def is_bot_delivery(delivery: Delivery) -> bool:
    # Either marker excludes a malformed bot record from ordinary Slack pumps.
    return delivery.slack_app == BOT_SLACK_APP or delivery.identity.startswith(PREFIX)


class BotSlackDelivery:
    def __init__(self, runtime: Runtime):
        self.runtime = runtime
        self.database = runtime.database

    async def stage(self) -> None:
        async with self.database.sessions() as db:
            ids = list(await db.scalars(select(Turn.id).join(
                BotSession, BotSession.session_id == Turn.session_id,
            ).where(
                BotSession.role == "slack", Turn.status.in_(["completed", "failed", "stopped"]),
                ~select(Event.id).where(Event.identity == (PREFIX + Turn.id + ":staged")).exists(),
            ).order_by(Turn.created_at, Turn.id).limit(100)))
        for identity in ids:
            async with self.database.sessions.begin() as db:
                # Serialize competing stagers without a new queue or scheduler.
                turn = await db.get(Turn, identity, with_for_update=True, populate_existing=True)
                if turn is None:
                    continue
                await db.execute(update(Turn).where(Turn.id == identity).values(status=Turn.status))
                marker = PREFIX + identity + ":staged"
                if await db.scalar(select(Event.id).where(Event.identity == marker)):
                    continue
                status = "staged"
                try:
                    authorized = await self.database.bot_execution.authorize(db, turn)
                    if authorized is None or authorized[0].slack is None:
                        raise PermissionError("This turn has no admitted bot Slack source.")
                    authority, _ = authorized
                    if turn.status == "completed":
                        if not turn.result_accepted:
                            raise PermissionError("The bot result was not accepted for publication.")
                        content = self.database.security.unseal(turn.result).decode() if turn.result else ""
                        content = content or "This task completed without a text answer."
                    elif turn.status == "failed":
                        content = "This task could not complete. Send a new message in this thread to try again."
                    elif turn.status == "stopped":
                        content = "This task was stopped."
                    else:
                        continue
                    # No web link: bot sharing does not grant this Slack audience
                    # access to the source conversation in the web application.
                    for part, text in enumerate(split_reply(content, limit=30_000)):
                        rendered = thread_message(text, "", cards=pr_cards(text, ""))
                        db.add(Delivery(
                            id=new_id(), identity=f"{PREFIX}{turn.id}:{part}", slack_app=BOT_SLACK_APP,
                            session_id=turn.session_id, turn_id=turn.id,
                            destination=BotSlackDestination.for_authority(authority, part).model_dump_json(),
                            content=self.database.security.seal(rendered),
                        ))
                except (PermissionError, HTTPException) as error:
                    if isinstance(error, HTTPException) and error.status_code >= 500:
                        raise
                    status = "suppressed"
                db.add(Event(
                    session_id=turn.session_id, turn_id=turn.id, kind="bot_slack_delivery", identity=marker,
                    content=self.database.security.seal({"status": status}),
                ))

    async def authorized(
        self, db: AsyncSession, delivery: Delivery, *, lock: bool = False,
    ) -> BotSlackDestination:
        destination = BotSlackDestination.model_validate_json(delivery.destination)
        if (
            delivery.slack_app != BOT_SLACK_APP or destination.part < 0
            or delivery.identity != f"{PREFIX}{delivery.turn_id}:{destination.part}"
        ):
            raise PermissionError("This delivery is not owned by the bot Slack transport.")
        turn = await db.get(Turn, delivery.turn_id, populate_existing=True)
        if (
            turn is None or turn.session_id != delivery.session_id
            or turn.status not in {"completed", "failed", "stopped"}
            or (turn.status == "completed" and not turn.result_accepted)
        ):
            raise PermissionError("The bot turn is not ready for publication.")
        authorized = await self.database.bot_execution.authorize(db, turn, lock=lock)
        if authorized is None or destination != BotSlackDestination.for_authority(authorized[0], destination.part):
            raise PermissionError("The bot's original reply destination cannot be replaced.")
        source = authorized[0].slack
        assert source is not None
        thread, _ = await self.database.bot_slack_inputs.origin(db, authorized[0])
        if thread.session_id != turn.session_id:
            raise PermissionError("Only the source thread publishes the bot's reply.")
        return destination

    async def credentials(self, delivery: Delivery) -> tuple[BotSlackApp, str]:
        async def rotate():
            async with self.database.sessions.begin() as db:
                destination = await self.authorized(db, delivery, lock=True)
                app = await self.database.bot_slack._app(db, destination.bot_id, lock=True)
                token = await self.database.bot_slack.token(db, app)
                return app, token
        # A rotating refresh token must commit even if its caller is cancelled.
        return await finish(asyncio.create_task(rotate()))

    async def suppress(self, delivery: Delivery) -> None:
        async with self.database.sessions.begin() as db:
            await db.execute(update(Delivery).where(
                Delivery.id == delivery.id, Delivery.status == "pending",
            ).values(status="suppressed"))

    async def deliver(self, delivery: Delivery) -> None:
        destination = BotSlackDestination.model_validate_json(delivery.destination)
        if destination.part:
            async with self.database.sessions() as db:
                predecessor = await db.scalar(select(Delivery).where(
                    Delivery.identity == f"{PREFIX}{delivery.turn_id}:{destination.part - 1}",
                    Delivery.slack_app == BOT_SLACK_APP,
                ))
            if predecessor is None or predecessor.status != "sent":
                if predecessor is not None and predecessor.status in {"rejected", "suppressed"}:
                    await self.suppress(delivery)
                return
        try:
            app, token = await self.credentials(delivery)
        except (PermissionError, HTTPException) as error:
            if isinstance(error, HTTPException) and error.status_code >= 500:
                raise
            await self.suppress(delivery)
            return
        # Drain ownership through the send/receipt boundary during shutdown.
        await finish(asyncio.create_task(self._deliver(delivery, app, token)))

    async def _deliver(self, delivery: Delivery, app: BotSlackApp, token: str) -> None:
        if not await claim_delivery(self.runtime, delivery, product=False):
            return
        async with self.database.sessions.begin() as db:
            current = await db.get(Delivery, delivery.id, with_for_update=True, populate_existing=True)
            if current is None or current.status != "sending":
                return
            try:
                destination = await self.authorized(db, current, lock=True)
            except (PermissionError, HTTPException) as error:
                if isinstance(error, HTTPException) and error.status_code >= 500:
                    # No HTTP request was attempted; a retry is safe.
                    current.status = "pending"
                else:
                    current.status = "suppressed"
                return
            if destination.installation_id != app.id or destination.generation != app.generation:
                current.status = "suppressed"
                return
            content = json.loads(self.database.security.unseal(current.content))
            rendered = RichReply(
                text=content["text"], blocks=tuple(content.get("blocks") or ()),
                attachments=tuple(content.get("attachments") or ()),
            )
            request = message_request(
                rendered, channel_id=destination.channel, thread_ts=destination.thread_ts,
                metadata={"event_type": "moyai_delivery", "event_payload": {"id": current.id}},
                fallback_blocks=False,
            )
            try:
                result = await self.database.bot_slack.client(token).api_call(
                    request["method"], json=request["payload"],
                )
            except SlackApiError as error:
                result = error.response
                if result.status_code == 429 or result.get("error") == "ratelimited":
                    try:
                        delay = min(3600, max(5, float(result.headers.get("Retry-After", "30"))))
                    except (TypeError, ValueError):
                        delay = 30
                    await self.schedule(db, current.id, delay)
                    current.status = "pending"  # Explicit rejection, unlike a lost response.
                    current.receipt = self.database.security.seal({"error": "ratelimited"})
                elif result.status_code < 500 and result.get("ok") is False:
                    current.status = "rejected"
                    current.receipt = self.database.security.seal({"error": result.get("error", "rejected")})
                return
            except (ClientError, TimeoutError, OSError, ValueError):
                return  # Persisted sending claim is evidence of uncertainty.
            stamp = result.get("ts")
            if (
                result.get("ok") is True and result.get("channel") == destination.channel
                and isinstance(stamp, str) and STAMP.fullmatch(stamp)
            ):
                current.status = "sent"
                current.receipt = self.database.security.seal({"ok": True, "channel": destination.channel, "ts": stamp})

    async def reconcile(self, delivery: Delivery) -> None:
        if delivery.status != "sending" or not delivery.claimed_at:
            return
        try:
            app, token = await self.credentials(delivery)
        except (PermissionError, HTTPException) as error:
            if isinstance(error, HTTPException) and error.status_code >= 500:
                raise
            return  # Revocation never makes an uncertain write safe to repeat.
        destination = BotSlackDestination.model_validate_json(delivery.destination)
        client = self.database.bot_slack.client(token)
        oldest = str(datetime.fromisoformat(delivery.claimed_at).timestamp() - 30)
        cursor, matches = None, []
        for _ in range(5):
            result = await client.conversations_replies(
                channel=destination.channel, ts=destination.thread_ts,
                cursor=cursor, limit=100, oldest=oldest, include_all_metadata=True,
            )
            matches.extend(message for message in result.get("messages", []) if (
                message.get("user") == app.bot_user_id and message.get("app_id", app.app_id) == app.app_id
                and message.get("thread_ts") == destination.thread_ts
                and isinstance(message.get("ts"), str) and STAMP.fullmatch(message["ts"])
            ))
            cursor = (result.get("response_metadata") or {}).get("next_cursor")
            if not cursor:
                break
        found = confirmed_delivery(delivery.id, matches)
        if found is None:
            return  # A missing/truncated page cannot authorize a second post.
        async def settle():
            async with self.database.sessions.begin() as db:
                await db.execute(update(Delivery).where(
                    Delivery.id == delivery.id, Delivery.status == "sending",
                ).values(status="sent", receipt=self.database.security.seal({
                    "ok": True, "channel": destination.channel, "ts": found["ts"],
                })))
        await finish(asyncio.create_task(settle()))

    @staticmethod
    async def schedule(db: AsyncSession, identity: str, delay: float) -> None:
        row = await db.get(DeliverySchedule, identity)
        if row is None:
            row = DeliverySchedule(delivery_id=identity)
            db.add(row)
        row.checked_at = time.time()
        row.next_attempt = row.checked_at + delay

    async def pending(self) -> list[Delivery]:
        """Fair scanning over the shared durable retry/reconciliation schedule."""
        async with self.database.sessions() as db:
            return list(await db.scalars(select(Delivery).outerjoin(
                DeliverySchedule, DeliverySchedule.delivery_id == Delivery.id,
            ).where(
                Delivery.slack_app == BOT_SLACK_APP, Delivery.identity.startswith(PREFIX),
                Delivery.status.in_(["pending", "sending"]),
                func.coalesce(DeliverySchedule.next_attempt, 0) <= time.time(),
            ).order_by(func.coalesce(DeliverySchedule.checked_at, 0), Delivery.created_at, Delivery.id).limit(20)))

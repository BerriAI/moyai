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
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Literal

from agentchat.channels.slack.rendering import message_request
from agentchat.models import RichReply
from aiohttp import ClientError
from app.coordinator_handoff import HookInbox
from app.slack_format import STAMP, split_reply
from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict
from slack_sdk.errors import SlackApiError
from sqlalchemy import and_, func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from .background_stop import finish
from .bot_authority import BotExecutionAuthority, BotSlackDestinationAcceptance
from .bot_execution_models import BotSession
from .bot_models import Bot
from .bot_slack_models import BotSlackApp, BotSlackTurnSource
from .bot_slack_outbound_contracts import DM_ID, BotSlackOutboundDestination
from .bot_slack_profiles import BotSlackProfiles
from .models import Delivery, DeliverySchedule, Event, Session, Turn, new_id, now
from .slack import confirmed_delivery
from .slack_messages import bot_secret_card, personal_access_card, pr_cards, thread_message, web_url
from .slack_progress import claim_delivery

if TYPE_CHECKING:
    from .database import Database
    from .runtime import Runtime


BOT_SLACK_APP = "bot"
PREFIX = "bot-slack:"
ReplyKind = Literal["result", "waiting", "control", "notice"]
# Reviewed chat.postMessage validation/authority failures. Unrecognized errors,
# fatal_error and internal_error may follow a partial success; never infer
# known-unsent from ok=false alone. See Slack's chat.postMessage error contract.
REJECTED_POST_ERRORS = frozenset({
    "account_inactive", "app_access_restricted", "as_user_not_supported",
    "attachment_payload_limit_exceeded", "cannot_reply_to_message", "channel_not_found",
    "ekm_access_denied", "enterprise_is_restricted", "invalid_arg_name", "invalid_arguments",
    "invalid_array_arg", "invalid_auth", "invalid_blocks", "invalid_blocks_format", "invalid_charset",
    "invalid_form_data", "invalid_metadata_format", "invalid_metadata_schema", "invalid_post_type",
    "is_archived", "markdown_text_conflict", "missing_scope", "msg_blocks_too_long", "no_permission",
    "no_text", "not_allowed_token_type", "not_authed", "not_in_channel", "posting_to_channel_denied",
    "restricted_action", "restricted_action_non_threadable_channel", "restricted_action_read_only_channel",
    "restricted_action_thread_locked", "restricted_action_thread_only_channel", "send_on_behalf_not_allowed",
    "team_access_not_granted", "token_expired", "token_revoked", "too_many_attachments",
})


class BotSlackDestination(BaseModel):
    model_config = ConfigDict(extra="forbid")
    bot_id: str
    installation_id: str
    generation: int
    thread_id: str
    channel: str
    thread_ts: str
    part: int
    kind: ReplyKind = "result"
    control_id: int | None = None
    destination_acceptance: BotSlackDestinationAcceptance | None = None

    @classmethod
    def for_authority(
        cls, authority: BotExecutionAuthority, part: int, *,
        kind: ReplyKind = "result", control_id: int | None = None,
    ) -> BotSlackDestination:
        source = authority.slack
        if source is None:
            raise PermissionError("This bot turn has no Slack reply destination.")
        return cls(
            bot_id=authority.bot_id, installation_id=source.installation_id,
            generation=source.installation_generation, thread_id=source.thread_id,
            channel=source.channel_id, thread_ts=source.thread_ts, part=part, kind=kind, control_id=control_id,
            destination_acceptance=source.destination_acceptance,
        )

    def identity(self, turn_id: str, *, part: int | None = None) -> str:
        suffix = "" if self.kind == "result" else f"{self.kind}:{self.control_id or ''}:"
        return f"{PREFIX}{turn_id}:{suffix}{self.part if part is None else part}"


Destination = BotSlackDestination | BotSlackOutboundDestination


def parse_destination(value: str) -> Destination:
    content = json.loads(value)
    if content.get("kind") == "outbound":
        return BotSlackOutboundDestination.model_validate(content)
    return BotSlackDestination.model_validate(content)


async def enqueue(
    database: Database, db: AsyncSession, turn: Turn, authority: BotExecutionAuthority,
    content: str, *, kind: ReplyKind = "result", control_id: int | None = None,
    cards: list[dict] | None = None,
) -> None:
    # Each source has its own reply identity while sharing the existing ledger.
    for part, text in enumerate(split_reply(content, limit=30_000)):
        destination = BotSlackDestination.for_authority(authority, part, kind=kind, control_id=control_id)
        db.add(Delivery(
            id=new_id(), identity=destination.identity(turn.id), slack_app=BOT_SLACK_APP,
            session_id=turn.session_id, turn_id=turn.id,
            destination=destination.model_dump_json(),
            content=database.security.seal(thread_message(
                text, "", cards=[*((cards or []) if part == 0 else []), *pr_cards(text, "")],
            )),
        ))


def is_bot_delivery(delivery: Delivery) -> bool:
    # Either marker excludes a malformed bot record from ordinary Slack pumps.
    return delivery.slack_app == BOT_SLACK_APP or delivery.identity.startswith(PREFIX)


class BotSlackDelivery:
    def __init__(self, runtime: Runtime):
        self.runtime = runtime
        self.database = runtime.database

    async def refresh_source(self, turn_id: str) -> None:
        async with self.database.sessions() as db:
            source = await db.get(BotSlackTurnSource, turn_id)
            if source is None:
                raise PermissionError("The bot turn has no retained Slack maintenance source.")
        await BotSlackProfiles(self.database).refresh(source.inbox_id)

    async def stage(self, *, stop: asyncio.Event | None = None) -> None:
        from .bot_slack_controls import waiting_text

        async with self.database.sessions() as db:
            ids = list((await db.execute(select(Turn.id, Turn.session_id, BotSession.bot_id).join(
                BotSession, BotSession.session_id == Turn.session_id,
            ).join(BotSlackTurnSource, BotSlackTurnSource.turn_id == Turn.id).where(
                BotSlackTurnSource.stage_next_attempt <= now(),
                or_(
                    BotSession.role.in_(["slack", "coordinator"]),
                    and_(BotSession.role == "child", Turn.status == "waiting"),
                ),
                Turn.status.in_(["completed", "failed", "stopped", "waiting"]),
                ~select(Event.id).where(
                    Event.identity == (PREFIX + Turn.id + ":" + Turn.status + ":staged"),
                ).exists(),
            ).order_by(BotSlackTurnSource.stage_checked_at, Turn.created_at, Turn.id).limit(100))).all())
        for identity, session_id, bot_id in ids:
            if stop is not None and stop.is_set():
                break
            async with self.database.sessions.begin() as db:
                checked = datetime.now(UTC)
                await db.execute(update(BotSlackTurnSource).where(
                    BotSlackTurnSource.turn_id == identity,
                ).values(
                    stage_checked_at=checked.isoformat(), stage_next_attempt=(checked + timedelta(seconds=30)).isoformat(),
                ))
            try:
                await self.refresh_source(identity)
            except (PermissionError, HTTPException) as error:
                if isinstance(error, HTTPException) and error.status_code >= 500:
                    async with self.database.sessions.begin() as db:
                        await db.execute(update(BotSlackTurnSource).where(
                            BotSlackTurnSource.turn_id == identity,
                        ).values(stage_next_attempt=(
                            datetime.now(UTC) + timedelta(seconds=HookInbox.retry_delay(error))
                        ).isoformat()))
                    continue  # An unavailable observation is not a revocation.
                # Recheck persisted source authority below before suppression.
            except (ClientError, TimeoutError, OSError):
                continue
            async with self.database.sessions.begin() as db:
                # Match admission/controls: canonical gate, bot, session, turn.
                if self.database.product_authority_enabled:
                    await self.database._identity().admission_gate(db)
                await db.execute(update(Bot).where(Bot.id == bot_id).values(revision=Bot.revision))
                await db.execute(update(Session).where(Session.id == session_id).values(revision=Session.revision + 1))
                turn = await db.get(Turn, identity, with_for_update=True, populate_existing=True)
                if turn is None:
                    continue
                await db.execute(update(Turn).where(Turn.id == identity).values(status=Turn.status))
                if turn.status not in {"completed", "failed", "stopped", "waiting"}:
                    continue
                marker = PREFIX + identity + ":" + turn.status + ":staged"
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
                    elif turn.status == "waiting":
                        content = waiting_text(self.database, turn)
                    else:
                        continue
                    cards = []
                    if turn.status == "completed":
                        request_id = await self.database.bot_connection_decisions.pending_review(db, turn, authority)
                        url = web_url(self.database.settings.public_url, f"bots/connection-decisions?request={request_id}")
                        if request_id is not None and url and authority.slack is not None:
                            cards.append(personal_access_card(url, authority.slack.user_id))
                    if turn.status == "completed" and self.database.bot_secret_grants is not None:
                        request_id = await self.database.bot_secret_grants.requests.pending_review(db, turn, authority)
                        url = web_url(self.database.settings.public_url, f"bots/personal-access?request={request_id}")
                        if request_id is not None and url and authority.slack is not None:
                            cards.append(personal_access_card(url, authority.slack.user_id))
                    if turn.status == "completed" and self.database.bot_secrets is not None:
                        request_id = await self.database.bot_secrets.changes.pending_review(db, turn, authority)
                        url = web_url(self.database.settings.public_url, f"bots/secret-changes?request={request_id}")
                        if request_id is not None and url:
                            cards.append(bot_secret_card(url))
                    # Review links require the original requester at the web
                    # destination. No link grants this audience access to chat.
                    await enqueue(
                        self.database, db, turn, authority, content,
                        kind="waiting" if turn.status == "waiting" else "result",
                        cards=cards,
                    )
                except (PermissionError, HTTPException) as error:
                    if isinstance(error, HTTPException) and error.status_code >= 500:
                        continue
                    status = "suppressed"
                db.add(Event(
                    session_id=turn.session_id, turn_id=turn.id, kind="bot_slack_delivery", identity=marker,
                    content=self.database.security.seal({"status": status}),
                ))

    async def authorized(
        self, db: AsyncSession, delivery: Delivery, *, lock: bool = False, reconcile: bool = False,
    ) -> Destination:
        destination = parse_destination(delivery.destination)
        if isinstance(destination, BotSlackOutboundDestination):
            from .bot_slack_outbox import BotSlackOutbox
            return await BotSlackOutbox(self.database).authorize(db, delivery, lock=lock, reconcile=reconcile)
        if (
            delivery.slack_app != BOT_SLACK_APP or destination.part < 0
            or delivery.identity != destination.identity(delivery.turn_id)
            or (destination.kind in {"control", "notice"}) != (destination.control_id is not None)
        ):
            raise PermissionError("This delivery is not owned by the bot Slack transport.")
        turn = await db.get(Turn, delivery.turn_id, populate_existing=True)
        if turn is None or turn.session_id != delivery.session_id:
            raise PermissionError("The bot turn is not ready for publication.")
        if reconcile and (delivery.status != "sending" or not delivery.claimed_at):
            raise PermissionError("Only an uncertain send can be reconciled.")
        stopped_root_control = False
        if destination.kind == "result":
            if not reconcile and (turn.status not in {"completed", "failed", "stopped"} or (
                turn.status == "completed" and not turn.result_accepted
            )):
                raise PermissionError("The bot result is not ready for publication.")
        elif destination.kind == "waiting":
            if not reconcile and turn.status != "waiting":
                raise PermissionError("This task is no longer waiting for a reply.")
        else:
            from .bot_slack_controls import BotSlackControls
            from .models import User
            receipt = await db.get(Event, destination.control_id)
            actor = await db.get(User, turn.actor_id)
            receipt_kind = "bot_slack_rejected" if destination.kind == "notice" else "bot_slack_control"
            if (
                receipt is None or receipt.kind != receipt_kind or receipt.turn_id != turn.id
                or receipt.session_id != turn.session_id or actor is None
            ):
                raise PermissionError("The bot control reply has no accepted command receipt.")
            value = json.loads(self.database.security.unseal(receipt.content))
            _, _, _, message = await BotSlackControls(self.database).authorize(db, actor, value["inbox_id"], turn.id)
            stopped_root_control = (
                destination.kind == "control" and message.command is not None
                and message.command.name in {"status", "stop"} and message.command.argument == turn.id
            )
        authorized = await self.database.bot_execution.authorize(db, turn, lock=lock)
        if authorized is None or destination != BotSlackDestination.for_authority(
            authorized[0], destination.part, kind=destination.kind, control_id=destination.control_id,
        ):
            raise PermissionError("The bot's original reply destination cannot be replaced.")
        source = authorized[0].slack
        assert source is not None
        root_id = await self.database.bot_slack_inputs.root_session_id(db, authorized[0])
        if root_id != turn.session_id:
            from .bot_coordinator_events import BotCoordinatorEvents

            root = await db.get(Session, root_id, populate_existing=True)
            child = await db.get(BotSession, turn.session_id)
            if (
                child is not None and child.role == "coordinator"
                and await BotCoordinatorEvents(self.database).result_route(db, turn)
            ):
                # authorize() already verified current coordinator ownership,
                # captured source/thread/reader consent, and the child event.
                return destination
            if (
                destination.kind == "result" or child is None or child.role != "child"
                or child.audience != authorized[0].session_audience
                or root is None or root.deleted or root.archived
                or (root.status == "stopped" and not (
                    reconcile or stopped_root_control
                    or await self.database.bot_execution.recycled_coordinator(db, root, authorized[0].bot_id)
                ))
            ):
                raise PermissionError("Only source-thread results and inherited child decisions can be published.")
            await self.database.bot_execution.require_child(db, child)
        return destination

    async def credentials(self, delivery: Delivery, *, reconcile: bool = False) -> tuple[BotSlackApp, str]:
        if isinstance(parse_destination(delivery.destination), BotSlackOutboundDestination):
            from .bot_slack_outbox import BotSlackOutbox
            await BotSlackOutbox(self.database).refresh(delivery, reconcile=reconcile)
        else:
            await self.refresh_source(delivery.turn_id)

        async def rotate():
            async with self.database.sessions.begin() as db:
                destination = await self.authorized(db, delivery, lock=True, reconcile=reconcile)
                app = await self.database.bot_slack._app(db, destination.bot_id, lock=True)
                token = await self.database.bot_slack.token(db, app)
                return app, token
        # A rotating refresh token must commit even if its caller is cancelled.
        app, token = await finish(asyncio.create_task(rotate()))
        destination = parse_destination(delivery.destination)
        if isinstance(destination, BotSlackDestination) and destination.channel.startswith(("C", "G")):
            await self.database.bot_slack.destinations.verify_channel(token, destination.channel)
        return app, token

    async def suppress(self, delivery: Delivery) -> None:
        async with self.database.sessions.begin() as db:
            await db.execute(update(Delivery).where(
                Delivery.id == delivery.id, Delivery.status == "pending",
            ).values(status="suppressed"))

    async def deliver(self, delivery: Delivery) -> None:
        destination = parse_destination(delivery.destination)
        if destination.part:
            async with self.database.sessions() as db:
                predecessor = await db.scalar(select(Delivery).where(
                    Delivery.identity == destination.identity(delivery.turn_id, part=destination.part - 1),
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
            metadata = {"event_type": "moyai_delivery", "event_payload": {"id": current.id}}
            if isinstance(destination, BotSlackOutboundDestination) and destination.recipient_id is not None:
                # AgentChat's channel renderer intentionally accepts only C/G/D
                # destinations. Slack also supports a verified U/W recipient;
                # use that documented SDK request without inventing a DM id.
                request = {"method": "chat.postMessage", "payload": {
                    "channel": destination.channel, "text": rendered.text,
                    "blocks": list(rendered.blocks), "attachments": list(rendered.attachments),
                    "metadata": metadata, "unfurl_links": False, "unfurl_media": False,
                }}
            else:
                request = message_request(
                    rendered, channel_id=destination.channel, thread_ts=destination.thread_ts,
                    metadata=metadata, fallback_blocks=False,
                )
        # The dispatch claim and current authority are committed before network
        # I/O. A later revocation fences new work, not this in-flight receipt.
        try:
            result = await self.database.bot_slack.client(token).api_call(
                request["method"], json=request["payload"],
            )
        except SlackApiError as error:
            result = error.response
            async with self.database.sessions.begin() as db:
                current = await db.get(Delivery, delivery.id, with_for_update=True, populate_existing=True)
                if current is None or current.status != "sending":
                    return
                code = result.get("error", "unknown")
                definitive = result.status_code < 500 and result.status_code != 408
                if definitive and (result.status_code == 429 or code in {"ratelimited", "rate_limited"}):
                    try:
                        delay = min(3600, max(5, float(result.headers.get("Retry-After", "30"))))
                    except (TypeError, ValueError):
                        delay = 30
                    await self.schedule(db, current.id, delay)
                    current.status = "pending"  # Explicit rejection, unlike a lost response.
                    current.receipt = self.database.security.seal({"error": "ratelimited"})
                elif definitive and result.get("ok") is False and code in REJECTED_POST_ERRORS:
                    current.status = "rejected"
                    current.receipt = self.database.security.seal({"error": code})
                else:
                    current.receipt = self.database.security.seal({
                        "error": code, "http_status": result.status_code, "outcome": "unknown",
                    })
            return
        except (ClientError, TimeoutError, OSError, ValueError):
            return  # Persisted sending claim is evidence of uncertainty.
        stamp = result.get("ts")
        channel = result.get("channel")
        expected_channel = channel == destination.channel
        if isinstance(destination, BotSlackOutboundDestination) and destination.recipient_id is not None:
            # Slack accepts a U-id and returns the newly opened bot DM id.
            expected_channel = isinstance(channel, str) and DM_ID.fullmatch(channel) is not None
        if (
            result.get("ok") is True and expected_channel
            and isinstance(stamp, str) and STAMP.fullmatch(stamp)
        ):
            async with self.database.sessions.begin() as db:
                await db.execute(update(Delivery).where(
                    Delivery.id == delivery.id, Delivery.status == "sending",
                ).values(status="sent", receipt=self.database.security.seal({
                    "ok": True, "channel": channel, "ts": stamp,
                })))

    async def reconcile(self, delivery: Delivery) -> None:
        if delivery.status != "sending" or not delivery.claimed_at:
            return
        try:
            app, token = await self.credentials(delivery, reconcile=True)
        except (PermissionError, HTTPException) as error:
            if isinstance(error, HTTPException) and error.status_code >= 500:
                raise
            return  # Revocation never makes an uncertain write safe to repeat.
        destination = parse_destination(delivery.destination)
        client = self.database.bot_slack.client(token)
        channel = destination.channel
        if isinstance(destination, BotSlackOutboundDestination) and destination.recipient_id is not None:
            from .bot_slack_outbox import BotSlackOutbox
            resolved = await BotSlackOutbox(self.database).dm_channel(token, destination.channel)
            if resolved is None:
                return
            channel = resolved
        oldest = str(datetime.fromisoformat(delivery.claimed_at).timestamp() - 30)
        cursor, matches = None, []
        for _ in range(5):
            if destination.thread_ts is None:
                result = await client.conversations_history(
                    channel=channel, cursor=cursor, limit=100, oldest=oldest, include_all_metadata=True,
                )
            else:
                result = await client.conversations_replies(
                    channel=channel, ts=destination.thread_ts,
                    cursor=cursor, limit=100, oldest=oldest, include_all_metadata=True,
                )
            matches.extend(message for message in result.get("messages", []) if (
                message.get("user") == app.bot_user_id and message.get("app_id", app.app_id) == app.app_id
                and (
                    message.get("thread_ts") == destination.thread_ts
                    or (destination.thread_ts is None and message.get("thread_ts") == message.get("ts"))
                )
                and isinstance(message.get("ts"), str) and STAMP.fullmatch(message["ts"])
            ))
            cursor = (result.get("response_metadata") or {}).get("next_cursor")
            if not cursor:
                break
        if cursor and isinstance(destination, BotSlackOutboundDestination):
            return
        found = confirmed_delivery(delivery.id, matches)
        if found is None:
            return  # A missing/truncated page cannot authorize a second post.
        async def settle():
            async with self.database.sessions.begin() as db:
                await db.execute(update(Delivery).where(
                    Delivery.id == delivery.id, Delivery.status == "sending",
                ).values(status="sent", receipt=self.database.security.seal({
                    "ok": True, "channel": channel, "ts": found["ts"],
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

"""Slack's signed bot surface and durable delivery records around the native agent.

Personal Slack agent tools stay in Harness's Slack capability. Bot messages use
Slack's ordinary API and never inherit a personal account's credential.
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import logging
import time
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING
from urllib.parse import parse_qs

import httpx
from app.slack_format import STAMP
from fastapi import APIRouter, HTTPException, Request
from sqlalchemy import func, select, update
from sqlalchemy.exc import IntegrityError

from .contracts import NewMessage
from .failure_report import FailureReport
from .models import Delivery, Session, SlackInbox, SlackThread, Turn, User, new_id, now
from .slack_file_delivery import SlackFileDelivery
from .slack_messages import navigation_action, pr_cards, saved_message, session_url, thread_message

if TYPE_CHECKING:
    from .runtime import Runtime

logger = logging.getLogger(__name__)


def verify_signature(runtime: Runtime, raw: bytes, headers) -> None:
    secret = runtime.settings.slack_signing_secret.get_secret_value()
    if not secret or not runtime.settings.slack_team_id:
        raise HTTPException(503, "Slack bot ingress is not configured.")
    stamp = headers.get("x-slack-request-timestamp", "")
    try:
        recent = abs(time.time() - int(stamp)) <= 300
    except ValueError:
        recent = False
    expected = "v0=" + hmac.new(
        secret.encode(), b"v0:" + stamp.encode() + b":" + raw, hashlib.sha256
    ).hexdigest()
    if not recent or not hmac.compare_digest(expected, headers.get("x-slack-signature", "")):
        raise HTTPException(401, "Invalid Slack signature.")


def routes(runtime: Runtime) -> APIRouter:
    product = getattr(runtime, "product_slack", None)
    if product is not None:
        return product.routes()
    router = APIRouter()

    @router.post("/hooks/slack")
    async def receive(request: Request):
        raw = await request.body()
        if len(raw) > 256 * 1024:
            raise HTTPException(413, "Event is too large.")
        verify_signature(runtime, raw, request.headers)
        body = json.loads(raw)
        if body.get("type") == "url_verification":
            return {"challenge": body.get("challenge", "")}
        if body.get("team_id") != runtime.settings.slack_team_id:
            raise HTTPException(403, "This Slack workspace is not connected.")
        if not isinstance(body.get("event_id"), str):
            raise HTTPException(422, "Missing event identity.")
        identity = hashlib.sha256(f"{body['team_id']}:{body['event_id']}".encode()).hexdigest()
        try:
            async with runtime.database.sessions.begin() as db:
                db.add(SlackInbox(id=identity, payload=runtime.security.seal(body)))
        except IntegrityError:
            pass  # Slack delivery retries acknowledge the same persisted event.
        return {"accepted": True}

    @router.post("/hooks/slack/interactions")
    async def interact(request: Request):
        raw = await request.body()
        if len(raw) > 65536:
            raise HTTPException(413, "Interaction is too large.")
        verify_signature(runtime, raw, request.headers)
        try:
            values = parse_qs(raw.decode(), strict_parsing=True)
            if len(values["payload"]) != 1:
                raise ValueError()
            payload = json.loads(values["payload"][0])
            if not isinstance(payload, dict) or not isinstance(payload.get("team"), dict):
                raise TypeError()
        except (ValueError, TypeError, KeyError, UnicodeDecodeError):
            raise HTTPException(400, "Invalid Slack interaction.") from None
        if payload["team"].get("id") != runtime.settings.slack_team_id:
            raise HTTPException(403, "This Slack workspace is not connected.")
        if not navigation_action(payload):
            raise HTTPException(409, "This Slack action requires the Moyai session.")
        return {"ok": True}

    return router


async def admit_one(runtime: Runtime, inbox: SlackInbox) -> None:
    body = json.loads(runtime.security.unseal(inbox.payload))
    event = body.get("event", {})
    if (
        event.get("type") not in ("app_mention", "message")
        or event.get("bot_id") or event.get("subtype")
        or not event.get("text") or not event.get("channel") or not event.get("ts")
    ):
        await mark_inbox(runtime, inbox.id, "ignored")
        return
    team, channel = body["team_id"], event["channel"]
    thread_ts = event.get("thread_ts") or event["ts"]
    async with runtime.database.sessions() as db:
        actor = await db.scalar(select(User).where(
            User.slack_user_id == event.get("user", ""), User.enabled.is_(True)
        ))
        thread = await db.scalar(select(SlackThread).where(
            SlackThread.team_id == team, SlackThread.channel_id == channel,
            SlackThread.thread_ts == thread_ts,
        ))
    if actor is None:
        await mark_inbox(runtime, inbox.id, "unlinked_user")
        return
    if thread is None:
        if event["type"] != "app_mention" and event.get("channel_type") != "im":
            await mark_inbox(runtime, inbox.id, "ignored")
            return
        try:
            async with runtime.database.sessions.begin() as db:
                session = Session(
                    id=new_id(), owner_id=actor.id, title=event["text"][:100],
                    model=runtime.settings.default_model,
                    # Channel membership is not the application's global sharing
                    # policy. Keep the linked requester as the web-access owner.
                    visibility="private", surface="slack",
                )
                db.add(session)
                await db.flush()
                thread = SlackThread(
                    id=new_id(), team_id=team, channel_id=channel,
                    thread_ts=thread_ts, session_id=session.id,
                )
                db.add(thread)
        except IntegrityError:
            async with runtime.database.sessions() as db:
                thread = await db.scalar(select(SlackThread).where(
                    SlackThread.team_id == team, SlackThread.channel_id == channel,
                    SlackThread.thread_ts == thread_ts,
                ))
            if thread is None:
                raise
    try:
        # app_mention and message envelopes can describe the same Slack message.
        # Channel + message timestamp identifies that message independently of event_id.
        message_key = hashlib.sha256(json.dumps([team, channel, event["ts"]]).encode()).hexdigest()
        from .inbound_events import InboundEvent
        body = NewMessage.from_event(InboundEvent(
            source="slack", sender_id=actor.id, deduplication_key=message_key, text=event["text"],
            provenance={"team_id": team, "channel_id": channel, "thread_ts": thread_ts,
                        "message_ts": event["ts"], "user_id": event["user"]},
        ))
        await runtime.admission.submit(actor, thread.session_id, body)
    except HTTPException as error:
        if error.status_code not in (401, 403, 404):
            raise
        await mark_inbox(runtime, inbox.id, "access_denied")
        return
    await mark_inbox(runtime, inbox.id, "accepted")


async def mark_inbox(runtime: Runtime, identity: str, status: str) -> None:
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(SlackInbox).where(
            SlackInbox.id == identity, SlackInbox.status == "pending"
        ).values(status=status))


async def stage_deliveries(runtime: Runtime) -> None:
    from .slack_mentions import format_reply

    async with runtime.database.sessions() as db:
        pairs = (await db.execute(select(Turn, SlackThread).join(
            SlackThread, SlackThread.session_id == Turn.session_id
        ).where(
            Turn.status.in_(["completed", "waiting", "saving", "failed"]),
            ~select(Delivery.id).where(
                Delivery.identity == ("slack-answer:" + Turn.id)
            ).exists(),
        ).order_by(
            Turn.created_at, Turn.id
        ).limit(100))).all()
    for turn, thread in pairs:
        identity = f"slack-answer:{turn.id}"
        async with runtime.database.sessions() as db:
            if await db.scalar(select(Delivery.id).where(Delivery.identity == identity)):
                continue
        failure_report = (
            await FailureReport.for_turn(runtime, turn) if turn.status == "failed" else None
        )
        text = runtime.security.unseal(turn.result).decode() if turn.result else ""
        if turn.status == "waiting":
            text = "Moyai needs your response before continuing."
        elif turn.status == "failed":
            text = failure_report.text if failure_report is not None else ""
        if not text:
            text = "This task completed without a text answer."
        link = session_url(runtime.settings.public_url, turn.session_id)
        # Standalone publishes the answer before its checkpoint finishes saving.
        cards = pr_cards(text, link) if turn.status in {"saving", "completed"} else []
        content = thread_message(await format_reply(runtime, thread, text), link, cards=cards)
        try:
            async with runtime.database.sessions.begin() as db:
                from .slack_progress import latest_segment
                segment = await latest_segment(db, turn)
                destination = json.dumps({
                    "channel": thread.channel_id, "thread_ts": thread.thread_ts, "rich_reply": True,
                    "segment_id": segment.id,
                })
                db.add(Delivery(
                    id=new_id(), identity=identity, session_id=turn.session_id, turn_id=turn.id,
                    destination=destination,
                    content=runtime.security.seal(content),
                ))
                if failure_report is not None:
                    db.add(Delivery(
                        id=new_id(), identity=f"slack-answer:{turn.id}:debug",
                        session_id=turn.session_id, turn_id=turn.id,
                        destination=destination,
                        content=runtime.security.seal(SlackFileDelivery.content(
                            failure_report.debug_log,
                            after=identity,
                        )),
                    ))
        except IntegrityError:
            pass


async def _settle_delivery(
    runtime: Runtime, delivery: Delivery, status: str, receipt: dict[str, object],
) -> None:
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(Delivery).where(
            Delivery.id == delivery.id, Delivery.status == "sending",
        ).values(status=status, receipt=runtime.security.seal(receipt)))


async def deliver_one(runtime: Runtime, client: httpx.AsyncClient, delivery: Delivery) -> None:
    from .bot_slack_delivery import is_bot_delivery
    if is_bot_delivery(delivery):
        return
    from .slack_progress import claim_delivery, reply_target, skip_obsolete
    if await skip_obsolete(runtime, delivery, product=False):
        return
    destination = json.loads(delivery.destination)
    content = saved_message(runtime.security.unseal(delivery.content), destination)
    is_upload = SlackFileDelivery.is_content(content)
    if is_upload and not await SlackFileDelivery.ready(runtime, content):
        return
    ready, reply_ts = await reply_target(runtime, delivery, product=False)
    if not ready:
        return
    async with runtime.database.sessions.begin() as db:
        turn = await db.get(Turn, delivery.turn_id)
        actor = await db.get(User, turn.actor_id) if turn else None
        session = await db.get(Session, delivery.session_id)
        if actor is None or not actor.enabled or session is None or session.deleted:
            await db.execute(update(Delivery).where(Delivery.id == delivery.id).values(status="suppressed"))
            return
    if not await claim_delivery(runtime, delivery, product=False):
        return
    if is_upload:
        async def before_send():
            async with runtime.database.sessions() as db:
                turn = await db.get(Turn, delivery.turn_id)
                actor = await db.get(User, turn.actor_id) if turn else None
                session = await db.get(Session, delivery.session_id)
            if actor is None or not actor.enabled or session is None or session.deleted:
                raise PermissionError("Slack file delivery is no longer authorized.")

        try:
            receipt = await SlackFileDelivery.send(
                client, content, destination, objects=runtime.objects, headers=None, before_send=before_send,
            )
        except asyncio.CancelledError as exc:
            await _settle_delivery(runtime, delivery, "rejected", {"error": str(exc)})
            raise
        except Exception as exc:  # noqa: BLE001  # [BLE001] Failed uploads must settle rejected.
            await _settle_delivery(runtime, delivery, "rejected", {"error": str(exc)})
            return
        await _settle_delivery(runtime, delivery, "sent", receipt)
        return

    try:
        response = await client.post("chat.update" if reply_ts else "chat.postMessage", json={
            "channel": destination["channel"],
            **({"ts": reply_ts} if reply_ts else {
                "thread_ts": destination["thread_ts"], "unfurl_links": False, "unfurl_media": False,
            }),
            **content,
            "metadata": {"event_type": "moyai_delivery", "event_payload": {"id": delivery.id}},
        })
        response.raise_for_status()
        result = response.json()
    except (httpx.HTTPError, ValueError):
        # The persistent sending claim survives cancellation, lost ack and process
        # death. It is reconciled by reading Slack, never by posting it again.
        return
    # Receipt persistence is deliberately outside the ambiguous-send handler.
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(Delivery).where(
            Delivery.id == delivery.id, Delivery.status == "sending"
        ).values(
            status="sent" if result.get("ok") else "rejected",
            receipt=runtime.security.seal(result),
        ))


def confirmed_delivery(
    delivery_id: str, messages: list[dict], *, bot_user: str | None = None, root_ts: str | None = None,
) -> dict | None:
    """An ambiguous provider response never authorizes another post."""
    matches = [message for message in messages if (
        message.get("metadata") == {"event_type": "moyai_delivery", "event_payload": {"id": delivery_id}}
        and (bot_user is None or (
            message.get("user") == bot_user
            and isinstance(message.get("ts"), str) and STAMP.fullmatch(message["ts"])
            and message.get("thread_ts", message["ts"]) == message["ts"]
            and (root_ts is None or message["ts"] == root_ts)
        ))
    )]
    return matches[0] if len(matches) == 1 else None


async def reconcile_one(
    runtime: Runtime, client: httpx.AsyncClient, delivery: Delivery, *,
    headers: dict[str, str] | None = None, root_ts: str | None = None,
) -> None:
    from .bot_slack_delivery import is_bot_delivery
    if is_bot_delivery(delivery):
        return
    from .dot_notifications import allowed, is_dot_delivery
    dot = is_dot_delivery(delivery)
    product = getattr(runtime, "product_slack", None)
    ingress = product.for_app(delivery.slack_app) if product else None
    expected_bot = None
    if dot or (ingress is not None and ingress.app == "dot"):
        if ingress is None:
            return
        from app.db import database as source_database

        expected_bot = (await source_database(ingress.installation))["user_id"]
    async with runtime.database.sessions.begin() as db:
        # Product Dot reconciliation is throttled by DeliverySchedule. Keep its
        # original send claim: early-root admission uses it as dispatch evidence.
        # Standalone delivery retains its existing timestamp-based read throttle.
        cutoff = (datetime.now(UTC) - timedelta(seconds=30)).isoformat()
        query = update(Delivery).where(Delivery.id == delivery.id, Delivery.status == "sending")
        if root_ts is None:
            query = query.where(Delivery.claimed_at < cutoff)
        claimed = await db.scalar(query.values(
            claimed_at=Delivery.claimed_at if dot else now(),
        ).returning(Delivery.id))
    if claimed is None:
        return
    destination = json.loads(delivery.destination)
    thread = destination.get("thread_ts")
    response = await client.get("conversations.replies" if thread else "conversations.history", headers=headers, params={
        "channel": destination["channel"], **({"ts": thread} if thread else {}),
        **({"oldest": root_ts, "latest": root_ts, "inclusive": "true"} if root_ts else {}),
        "limit": 100, "include_all_metadata": "true",
    })
    response.raise_for_status()
    body = response.json()
    if not body.get("ok"):
        return
    messages = body.get("messages", [])
    if expected_bot is not None and not dot:
        messages = [message for message in messages if message.get("user") == expected_bot
                    and (message.get("thread_ts") == thread or message.get("ts") == thread)]
    found = confirmed_delivery(delivery.id, messages, bot_user=expected_bot if dot else None, root_ts=root_ts)
    if found:
        if dot:
            assert ingress is not None
            if await allowed(ingress, delivery, reconcile=True):
                await ingress._settle(delivery.id, "sent", {**found, "channel": destination["channel"]})
            return
        async with runtime.database.sessions.begin() as db:
            await db.execute(update(Delivery).where(
                Delivery.id == delivery.id, Delivery.status == "sending"
            ).values(status="sent", receipt=runtime.security.seal(found)))
    # Absence (including a truncated thread page) is not proof that posting failed.


async def pump(runtime: Runtime) -> None:
    product = getattr(runtime, "product_slack", None)
    if product is not None:
        await product.pump()
        return
    if not runtime.settings.slack_bot_token.get_secret_value():
        return
    async with runtime.database.sessions() as db:
        inbox = list((await db.scalars(select(SlackInbox).where(
            SlackInbox.status == "pending"
        ).order_by(SlackInbox.created_at).limit(10))).all())
    for item in inbox:
        await admit_one(runtime, item)
    from .slack_progress import stage_progress
    await stage_progress(runtime)
    await stage_deliveries(runtime)
    async with runtime.database.sessions() as db:
        deliveries = list((await db.scalars(select(Delivery).where(
            Delivery.status.in_(["pending", "sending"]),
            func.coalesce(Delivery.slack_app, "dev") != "bot",
            ~Delivery.identity.startswith("bot-slack:"),
        ).order_by(Delivery.created_at).limit(10))).all())
    async with httpx.AsyncClient(
        base_url="https://slack.com/api/", timeout=20,
        headers={"Authorization": f"Bearer {runtime.settings.slack_bot_token.get_secret_value()}"},
    ) as client:
        for delivery in deliveries:
            try:
                if delivery.status == "pending":
                    await deliver_one(runtime, client, delivery)
                else:
                    await reconcile_one(runtime, client, delivery)
            except httpx.HTTPError:
                logger.warning("Slack read reconciliation is unavailable; the delivery remains claimed.")


async def dispatcher(runtime: Runtime) -> None:
    while True:
        try:
            await pump(runtime)
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("Slack admission or delivery is unavailable; saved ownership is retained.")
        await asyncio.sleep(3)

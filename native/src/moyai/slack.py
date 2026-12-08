"""Slack's signed bot surface and durable delivery records around the native agent.

Personal Slack agent tools stay in Harness's Slack capability. Bot messages use
Slack's ordinary API and never inherit a personal account's credential.
"""

from __future__ import annotations

import json
import logging
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING

import httpx
from app.slack_format import STAMP
from sqlalchemy import update

from .models import Delivery, now

if TYPE_CHECKING:
    from .runtime import Runtime

logger = logging.getLogger(__name__)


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

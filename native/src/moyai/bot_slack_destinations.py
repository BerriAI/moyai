"""Versioned channel disclosure acceptance in the existing bot configuration audit.

Sender eligibility and account grants are checked by their owning modules.
This contract only controls whether shared bot context may reach a destination's
current and future readers. It never looks up channel membership as consent.
"""

from __future__ import annotations

import json
from typing import TYPE_CHECKING

from aiohttp import ClientError
from fastapi import HTTPException
from slack_sdk.errors import SlackApiError
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from .bot_authority import BotSlackDestinationAcceptance
from .bot_models import BotChange, BotSharedCoordinator, BotSharedMemory
from .bot_slack_models import BotSlackApp

if TYPE_CHECKING:
    from .database import Database

DISCLOSURE_POLICY = "shared-context-v1"


class BotSlackDestinations:
    def __init__(self, database: Database):
        self.database = database

    async def required(self, db: AsyncSession, bot_id: str) -> bool:
        return (
            await db.get(BotSharedMemory, bot_id) is not None
            or await db.get(BotSharedCoordinator, bot_id) is not None
        )

    @staticmethod
    def configuration(app: BotSlackApp, channels: list[str], *, accepted: bool) -> dict:
        """Call only from the existing authorized, versioned configuration write."""
        return {
            "channels": channels,
            "destination_acceptance": {
                "policy": DISCLOSURE_POLICY, "installation_id": app.id,
                "generation": app.generation, "channels": channels,
            } if accepted else None,
        }

    async def current(
        self, db: AsyncSession, app: BotSlackApp, channel: str,
    ) -> BotSlackDestinationAcceptance | None:
        if channel.startswith(("D", "U", "W")):
            # DM identity/sender eligibility still belongs to the existing
            # ingress/outbox adapters; this is not authorization to send a DM.
            return None
        if not channel.startswith(("C", "G")) or channel not in json.loads(app.channels):
            raise PermissionError("This Slack channel is not enabled for the bot.")
        if not await self.required(db, app.bot_id):
            return None
        change = await db.scalar(select(BotChange).where(
            BotChange.bot_id == app.bot_id, BotChange.action == "slack_channels",
        ).order_by(BotChange.revision.desc()).limit(1))
        detail = json.loads(self.database.security.unseal(change.detail)) if change is not None else None
        accepted = detail.get("destination_acceptance") if isinstance(detail, dict) else None
        if (
            change is None or not isinstance(accepted, dict)
            or accepted.get("policy") != DISCLOSURE_POLICY
            or accepted.get("installation_id") != app.id or accepted.get("generation") != app.generation
            or not isinstance(accepted.get("channels"), list) or channel not in accepted["channels"]
        ):
            raise PermissionError(
                "Shared bot context has not been accepted for this Slack channel's readers. "
                "Review its destination access in the bot's Slack settings.",
            )
        return BotSlackDestinationAcceptance(revision=change.revision)

    async def authorize(
        self, db: AsyncSession, app: BotSlackApp, channel: str,
        accepted: BotSlackDestinationAcceptance | None,
    ) -> None:
        if accepted != await self.current(db, app, channel):
            raise PermissionError(
                "The Slack destination acceptance changed. Earlier queued output cannot use a new acceptance.",
            )

    async def verify_channel(self, token: str, channel: str) -> None:
        """Read current provider state outside the local authority transaction."""
        try:
            result = await self.database.bot_slack.client(token).conversations_info(channel=channel)
        except (SlackApiError, ClientError, TimeoutError, OSError):
            raise HTTPException(503, "The bot could not verify this Slack channel.") from None
        saved = result.get("channel") or {}
        if (
            saved.get("id") != channel or not saved.get("is_member") or saved.get("is_archived")
            or any(saved.get(key) for key in ("is_shared", "is_ext_shared", "is_org_shared", "is_pending_ext_shared"))
        ):
            raise PermissionError("Choose a selected, joined channel in this bot's own workspace.")

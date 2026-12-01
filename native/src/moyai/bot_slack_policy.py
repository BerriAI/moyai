"""Source-only Slack access. Web ACLs and account grants remain independent."""

from __future__ import annotations

from typing import TYPE_CHECKING

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from .bot_authority import BotSlackPolicyAuthority
from .bot_models import Bot
from .bot_slack_contracts import BotSlackPolicySelection
from .bot_slack_models import BotSlackPolicy
from .models import User, now

if TYPE_CHECKING:
    from .database import Database


class BotSlackPolicies:
    def __init__(self, database: Database):
        self.database = database

    @property
    def organization_enabled(self) -> bool:
        # Reuse the organization identity and DM controls. Standalone mappings
        # are not evidence of organization membership.
        return (
            self.database.product_authority_enabled
            and self.database._identity().settings.slack_dm_enabled
            and self.database._identity().settings.slack_identity_linking_enabled
        )

    async def current(self, db: AsyncSession, bot_id: str) -> BotSlackPolicyAuthority:
        row = await db.get(BotSlackPolicy, bot_id, populate_existing=True)
        if row is None:
            return BotSlackPolicyAuthority()
        if row.sender_policy not in {"people_with_access", "organization_members"} or row.revision < 1:
            raise PermissionError("The bot's Slack sender policy is unavailable.")
        return BotSlackPolicyAuthority(
            "organization_members" if row.sender_policy == "organization_members" else "people_with_access",
            row.revision,
        )

    async def admit(
        self, db: AsyncSession, actor: User, bot_id: str, *, lock: bool = False,
    ) -> tuple[Bot, BotSlackPolicyAuthority]:
        # The caller has verified the Slack profile and projected its existing
        # individual. Preserve the canonical admission gate and lock order.
        await self.database.bots._actor(db, actor, lock=lock)
        query = select(Bot).where(Bot.id == bot_id).execution_options(populate_existing=True)
        bot = await db.scalar(query.with_for_update() if lock else query)
        if bot is None or bot.state in {"deleting", "deleted"}:
            raise HTTPException(404, "Bot not found.")
        policy = await self.current(db, bot_id)
        if policy.sender_policy == "people_with_access":
            await self.database.bots.require(db, actor, bot_id, "use", lock=lock)
        elif not self.organization_enabled:
            raise HTTPException(403, "Organization Slack direct messages and identity linking must be enabled.")
        return bot, policy

    async def authorize(
        self, db: AsyncSession, bot_id: str, actor: User, expected: BotSlackPolicyAuthority,
    ) -> None:
        if await self.current(db, bot_id) != expected:
            raise PermissionError("The bot's Slack sender policy changed.")
        if expected.sender_policy == "organization_members":
            if not self.organization_enabled:
                raise PermissionError("Organization Slack direct messages or identity linking were disabled.")
        else:
            bot = await db.get(Bot, bot_id, populate_existing=True)
            if bot is None or not (await self.database.bots.permissions(db, bot, actor)).can_use:
                raise PermissionError("The original sender can no longer use this bot.")

    async def select(
        self, db: AsyncSession, actor: User, bot: Bot, body: BotSlackPolicySelection,
    ) -> None:
        # The settings caller holds the bot's configure permission and row lock.
        if body.sender_policy == "organization_members":
            if not self.organization_enabled:
                raise HTTPException(409, "Organization Slack direct messages and identity linking must be enabled.")
            if not body.acknowledge_shared_context:
                raise HTTPException(422, "Confirm that allowed senders can ask about this bot's shared context.")
        await self.database.bots._advance(db, bot, body.revision, authority=True)
        row = await db.get(BotSlackPolicy, bot.id, populate_existing=True)
        if row is None:
            row = BotSlackPolicy(bot_id=bot.id, revision=1)
            db.add(row)
        else:
            row.revision += 1
        row.sender_policy, row.updated_at = body.sender_policy, now()
        self.database.bots._change(db, actor, bot, "slack_sender_policy", body.model_dump_json())
        await db.flush()

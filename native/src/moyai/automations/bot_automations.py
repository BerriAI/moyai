"""Bot ownership and execution within the canonical automation system.

Definitions, revisions, schedules, operation receipts and occurrence limits stay
in ProductAutomationService. This module resolves the separate editor, bot and
payer identities and admits work through BotExecution, never personal accounts.
"""

from __future__ import annotations

from datetime import datetime
from typing import TYPE_CHECKING, Any, Literal, cast

from app.automation_definitions import Definition
from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from ..bot_contracts import BotPermission
from ..bot_execution_models import BotInputReceipt, BotRuntimeState, BotSession, BotTurnAuthority
from ..bot_models import Bot, BotAutomationPolicy, BotChange
from ..contracts import NewMessage, RunScope
from ..models import Session, Turn, User
from ..product_identity import ProductGrant, ProductPrincipal

if TYPE_CHECKING:
    from ..database import Database


class BotAutomations:
    def __init__(self, database: Database):
        self.database = database

    async def require(
        self, db: AsyncSession, principal: ProductPrincipal, bot_id: str,
        permission: BotPermission, *, lock: bool = False,
    ) -> Bot:
        actor = await db.get(User, principal.id, populate_existing=True)
        if actor is None:
            raise HTTPException(404, "Bot not found.")
        # This is the caller's already verified grant, never a fresh owner grant.
        cast(Any, actor).product_grant = principal.grant
        return await self.database.bots.require(db, actor, bot_id, permission, lock=lock)

    async def tool_source(
        self, db: AsyncSession, scope: RunScope, principal: ProductPrincipal,
    ) -> Literal["human", "scheduled"]:
        """Resolve a direct configurer or a policy-enabled scheduled coordinator."""
        if scope.bot is None or scope.bot.peer is not None:
            raise HTTPException(403, "Bot schedules require a direct human request.")
        if scope.bot.slack is not None:
            root_id = await self.database.bot_slack_inputs.root_session_id(db, scope.bot)
            if root_id != scope.session_id:
                raise HTTPException(403, "Managed children cannot change bot schedules.")
            roles = {"coordinator", "slack"}
        elif scope.bot.audience == "web":
            roles = {"coordinator"}
        else:
            raise HTTPException(403, "Bot schedules require web or verified Slack source authority.")
        link = await db.get(BotSession, scope.session_id, populate_existing=True)
        if (
            link is None or link.bot_id != scope.bot.bot_id or link.role not in roles
            or link.audience != scope.bot.session_audience
        ):
            raise HTTPException(403, "Bot schedule changes require the original human request.")
        await self.require(db, principal, scope.bot.bot_id, "configure", lock=True)
        if await self.database.human_origin(db, scope) is not None:
            return "human"
        if scope.bot.slack is not None or not await self.auto_approve(db, scope.bot.bot_id):
            raise HTTPException(403, "Scheduled bot management requires auto-approve automations.")
        # The service verifies the canonical scheduled occurrence separately;
        # an automation-looking prompt or request key cannot establish it.
        return "scheduled"

    async def auto_approve(self, db: AsyncSession, bot_id: str) -> bool:
        row = await db.get(BotAutomationPolicy, bot_id, populate_existing=True)
        return bool(row and row.auto_approve)

    async def approved_turn(self, scope: RunScope, requested_turn: str) -> bool:
        """Accept an SDK-approved call only from this input's persisted resume chain."""
        async with self.database.sessions() as db:
            current = await db.get(Turn, scope.turn_id)
            seen: set[str] = set()
            for _ in range(32):
                if current is None or current.id in seen or (
                    current.session_id != scope.session_id or current.actor_id != scope.actor_id
                ):
                    return False
                if current.id == requested_turn:
                    return True
                seen.add(current.id)
                binding = await db.get(BotTurnAuthority, current.id)
                receipt = await db.get(BotInputReceipt, binding.input_id) if binding else None
                if (
                    receipt is None or receipt.source != "approval" or not receipt.parent_turn_id
                    or not current.deferred_results
                ):
                    return False
                current = await db.get(Turn, receipt.parent_turn_id)
            return False

    async def payer(self, db: AsyncSession, bot_id: str, owner_id: str) -> ProductGrant:
        bot = await db.get(Bot, bot_id, populate_existing=True)
        state = await db.get(BotRuntimeState, bot_id, populate_existing=True)
        if bot is None or state is None or bot.owner_id != owner_id or state.payer_id != owner_id:
            raise HTTPException(409, "The bot's original ownership is unavailable.")
        try:
            grant = await self.database.bot_execution.payer(db, state)
        except PermissionError:
            raise HTTPException(409, "The bot's original billing authority changed.") from None
        if grant is None:
            raise HTTPException(409, "Bot schedules require product billing authority.")
        return grant

    async def available(
        self, db: AsyncSession, bot_id: str, owner_id: str, *, scheduled_at: datetime | None = None,
    ) -> None:
        # Same bot lock as configuration and input admission. A concurrent
        # pause/archive either wins before admission or fences the admitted turn.
        bot = await db.scalar(select(Bot).where(Bot.id == bot_id).with_for_update())
        if bot is None or bot.owner_id != owner_id:
            raise HTTPException(409, "The bot's original ownership is unavailable.")
        if bot.state != "active":
            raise HTTPException(409, "The bot is paused or archived.")
        if scheduled_at is not None:
            resumed = await db.scalar(select(BotChange.created_at).where(
                BotChange.bot_id == bot_id, BotChange.action == "resume",
            ).order_by(BotChange.revision.desc()).limit(1))
            if resumed is not None and scheduled_at < datetime.fromisoformat(resumed):
                raise HTTPException(409, "This occurrence predates the bot's latest resume.")
        await self.payer(db, bot_id, owner_id)

    async def admit(
        self, db: AsyncSession, definition: Definition, grant: ProductGrant, request_key: str,
    ) -> tuple[Session, Turn]:
        assert definition.bot_id is not None
        await self.available(db, definition.bot_id, grant.user_id)
        if await self.payer(db, definition.bot_id, grant.user_id) != grant:
            raise HTTPException(409, "The schedule's original bot billing authority changed.")
        actor = await db.get(User, grant.user_id, populate_existing=True)
        assert actor is not None
        cast(Any, actor).product_grant = grant
        body = NewMessage(prompt=definition.prompt, request_key=request_key)
        admitted = await self.database.bot_execution.admit(
            db, actor, definition.bot_id, body, automation_generated=True,
        )
        if isinstance(admitted, Turn):
            return cast(Session, await db.get(Session, admitted.session_id)), admitted
        turn = await self.database.admission.submit(
            actor, admitted.session_id, body, db=db, bot_input=admitted, automation_generated=True,
        )
        return cast(Session, await db.get(Session, admitted.session_id)), turn

"""Shared provenance and admission bounds for the two secret intent domains.

Personal giver consent and bot-owned configuration stay in their own modules.
This module only validates the original human input and its source lifetime.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from fastapi import HTTPException
from sqlalchemy import func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from .bot_configuration_proposals import source_fence
from .bot_contracts import BotOutput
from .bot_execution import AUTHORITY
from .bot_execution import authority_digest as digest
from .bot_execution_models import BotTurnAuthority
from .bot_models import Bot
from .bot_private_audience import private_bots
from .bot_resource_models import BotSecretRequestIndex
from .contracts import RunScope
from .models import Event, Turn, User
from .product_identity import ProductGrant, ProductPrincipal

if TYPE_CHECKING:
    from .bot_authority import BotExecutionAuthority
    from .product_credential_execution import ProductCredentialExecution

MAX_PER_INPUT = 8
MAX_PENDING = 50


class BotSecretIntent(BotOutput):
    requester_grant: ProductGrant
    bot_id: str
    root_turn_id: str
    parent_authority_digest: str


def eligible(scope: RunScope, run_id: str | None) -> bool:
    return bool(
        scope.bot_clarifications and scope.bot_coordinator_events and scope.bot
        and scope.bot.conversation_scope == "bot" and scope.bot.peer is None and scope.bot.promise is None
        and not scope.delegation_depth and not scope.delegation_generated
        and scope.swarm_id is None and scope.goal_generation is None and run_id == scope.root_run_id
    )


async def available(execution: ProductCredentialExecution, scope: RunScope, run_id: str | None) -> bool:
    if not eligible(scope, run_id):
        return False
    try:
        async with execution.database.sessions.begin() as db:
            await execution.identity.admission_gate(db)
            await execution.authorize(db, scope, run_id, direct=True)
            if scope.product_grant is None or await execution.database.human_origin(db, scope) is None:
                return False
            await execution.identity.individual_for_admission(db, scope.product_grant)
            return True
    except (PermissionError, HTTPException) as error:
        if isinstance(error, HTTPException) and error.status_code >= 500:
            raise
        return False


async def requester(
    execution: ProductCredentialExecution, db: AsyncSession, scope: RunScope, run_id: str | None,
) -> ProductPrincipal:
    """Order the canonical writer and original actor fences before bot locks."""
    await execution.writer(db)
    await execution.authorize(db, scope, run_id, direct=True)
    if scope.product_grant is None or await execution.database.human_origin(db, scope) is None:
        raise HTTPException(403, "Secret requests require an attributed human input.")
    principal = await execution.identity.individual_for_admission(db, scope.product_grant)
    # locked_scope and admission also update this actor; acquire it before Bot.
    await db.execute(update(User).where(User.id == scope.actor_id).values(auth_version=User.auth_version))
    return principal


async def source(
    execution: ProductCredentialExecution, db: AsyncSession, event: Event, value: BotSecretIntent, *,
    private: bool, admitting: bool = False,
) -> tuple[Turn, Bot, BotExecutionAuthority]:
    turn = await db.get(Turn, event.turn_id)
    binding = await db.get(BotTurnAuthority, turn.id) if turn else None
    if (
        turn is None or binding is None or binding.bot_id != value.bot_id or turn.session_id != event.session_id
        or digest(execution.database.security.unseal(binding.authority)) != value.parent_authority_digest
        or (turn.connector_budget_root or turn.id) != value.root_turn_id
    ):
        raise PermissionError("The access request lost its original input authority.")
    raw = await execution.database._saved_product_grant(db, turn)
    await execution.database._check_product_turn(db, turn, raw)
    principal = await execution.identity.authorize_admission(db, value.requester_grant)
    if not principal.individual:
        raise PermissionError("The original requester is no longer an eligible individual.")
    if turn.actor_id != principal.id and (
        raw is None or await execution.identity.personal_memory_owner(db, turn.actor_id) != principal.id
    ):
        raise PermissionError("The original requester's verified relationship changed.")
    if admitting:
        # Native admission also updates this row; avoid upgrading after Bot/Session.
        await db.execute(update(User).where(User.id == turn.actor_id).values(auth_version=User.auth_version))
    else:
        await db.scalar(select(User).where(User.id == turn.actor_id).with_for_update(read=True))
    if private:
        bot = (await private_bots(db, principal.id, {value.bot_id}))[value.bot_id]
    else:
        bot = await db.scalar(select(Bot).where(Bot.id == value.bot_id).with_for_update())
        if bot is None:
            raise PermissionError("The requested bot is unavailable.")
    await source_fence(execution.database, db, turn)
    authority = AUTHORITY.validate_json(execution.database.security.unseal(binding.authority))
    if authority.peer is not None or authority.promise is not None or authority.conversation_scope != "bot":
        raise PermissionError("The access request is not an original human coordinator input.")
    return turn, bot, authority


async def require_capacity(db: AsyncSession, bot_id: str, root: str) -> None:
    """Caller holds the bot fence; both secret domains consume the same limits."""
    count = await db.scalar(select(func.count()).select_from(BotSecretRequestIndex).join(
        Event, Event.id == BotSecretRequestIndex.event_id,
    ).join(Turn, Turn.id == Event.turn_id).where(
        or_(Turn.id == root, Turn.connector_budget_root == root),
    ))
    pending = await db.scalar(select(func.count()).select_from(BotSecretRequestIndex).where(
        BotSecretRequestIndex.bot_id == bot_id, BotSecretRequestIndex.active.is_(True),
    ))
    if (count or 0) >= MAX_PER_INPUT or (pending or 0) >= MAX_PENDING:
        raise HTTPException(409, "This bot reached its secret request limit. Review existing requests.")

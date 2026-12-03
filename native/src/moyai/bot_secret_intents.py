"""Shared provenance and admission bounds for the two secret intent domains.

Personal giver consent and bot-owned configuration stay in their own modules.
This module only validates the original human input and its source lifetime.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from fastapi import HTTPException
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from .bot_configuration_proposals import (
    BotConfigurationIntent,
    eligible,
    require_capacity,
    source_binding,
    source_fence,
)
from .bot_execution import AUTHORITY
from .bot_models import Bot
from .bot_private_audience import private_bots
from .contracts import RunScope
from .models import Event, Turn, User
from .product_identity import ProductGrant, ProductPrincipal

if TYPE_CHECKING:
    from .bot_authority import BotExecutionAuthority
    from .product_credential_execution import ProductCredentialExecution

__all__ = ["BotSecretIntent", "available", "eligible", "requester", "require_capacity", "source"]


class BotSecretIntent(BotConfigurationIntent):
    requester_grant: ProductGrant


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
    turn, binding = await source_binding(execution.database, db, event, value)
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

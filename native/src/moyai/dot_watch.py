"""Shared authority boundary for provider watches owned by Dot attention."""

from __future__ import annotations

from typing import TYPE_CHECKING

from .automations.product_automation_models import ProductAutomationBinding
from .dot_models import DotAttentionTurn
from .models import Turn

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

    from .contracts import RunScope
    from .database import Database


async def authorize(database: Database, db: AsyncSession, scope: RunScope) -> DotAttentionTurn:
    await database.authorize_scope(scope, db=db)
    turn = await db.get(Turn, scope.turn_id)
    if turn is None or not scope.discovery:
        raise PermissionError("Provider watches require an admitted attention check.")
    record = await database.dots.authorize(db, turn, scope=scope, publication=True)
    assert record is not None
    binding = await db.get(ProductAutomationBinding, record.automation_id, populate_existing=True)
    if binding is None or binding.state != "active":
        raise PermissionError("Provider attention is paused.")
    return record

"""Resolve persisted bot inputs without inventing authority from conversation text."""

from sqlalchemy.ext.asyncio import AsyncSession

from .bot_execution_models import BotInputReceipt, BotTurnAuthority
from .models import Turn


async def input_for_turn(
    db: AsyncSession, turn_id: str | None, *, bot_id: str, sender_id: str,
) -> tuple[Turn, BotInputReceipt]:
    turn = await db.get(Turn, turn_id, populate_existing=True) if turn_id else None
    binding = await db.get(BotTurnAuthority, turn_id, populate_existing=True) if turn_id else None
    receipt = await db.get(BotInputReceipt, binding.input_id, populate_existing=True) if binding else None
    if (
        turn is None or binding is None or receipt is None
        or binding.bot_id != bot_id or receipt.bot_id != bot_id
        or receipt.turn_id != turn.id or turn.actor_id != sender_id or receipt.sender_id != sender_id
    ):
        raise PermissionError("The bot input lost its original admitted ancestry.")
    return turn, receipt

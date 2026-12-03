"""Prove the human audience of creator-owned bots, including incoming peers.

The lock set is discovered before taking any bot lock, then acquired in global
ID order. A second graph read rejects newly arrived ancestors rather than
acquiring additional locks out of order.
"""

from dataclasses import dataclass

from fastapi import HTTPException
from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from .bot_models import Bot, BotMembership
from .bot_peer_models import BotPeerGrant
from .bot_slack_models import BotSlackApp, BotSlackPolicy

MAX_AUDIENCE_BOTS = 100
UNAVAILABLE = "Automatic connection requires private bots with the same creator. Review access in Sharing."


@dataclass(frozen=True)
class PrivateBotPair:
    owner_id: str
    source: Bot
    target: Bot


async def ancestors(db: AsyncSession, roots: set[str]) -> set[str]:
    graph = select(Bot.id).where(Bot.id.in_(roots)).cte("private_bot_audience", recursive=True)
    graph = graph.union(select(BotPeerGrant.source_bot_id).join(
        graph, graph.c.id == BotPeerGrant.target_bot_id,
    ).where(BotPeerGrant.revoked.is_(False)))
    identities = set(await db.scalars(select(graph.c.id).limit(MAX_AUDIENCE_BOTS + 1)))
    if not roots.issubset(identities) or len(identities) > MAX_AUDIENCE_BOTS:
        raise HTTPException(409, UNAVAILABLE)
    return identities


async def require_private(db: AsyncSession, owner_id: str, identities: set[str]) -> None:
    invalid_bot = await db.scalar(select(Bot.id).where(
        Bot.id.in_(identities), or_(Bot.owner_id != owner_id, Bot.state.not_in(("active", "paused"))),
    ).limit(1))
    other_user = await db.scalar(select(BotMembership.bot_id).where(
        BotMembership.bot_id.in_(identities), BotMembership.user_id != owner_id,
        BotMembership.can_use.is_(True),
    ).limit(1))
    # Restricting senders does not restrict readers of an enabled Slack channel.
    # Owner-only DMs under People with access do not widen the human audience.
    slack_audience = await db.scalar(select(BotSlackApp.bot_id).outerjoin(
        BotSlackPolicy, BotSlackPolicy.bot_id == BotSlackApp.bot_id,
    ).where(
        BotSlackApp.bot_id.in_(identities), BotSlackApp.installation.is_not(None),
        or_(
            BotSlackApp.channels != "[]",
            (BotSlackPolicy.sender_policy.is_not(None)) & (BotSlackPolicy.sender_policy != "people_with_access"),
        ),
    ).limit(1))
    if invalid_bot is not None or other_user is not None or slack_audience is not None:
        raise HTTPException(409, UNAVAILABLE)


async def private_pair(db: AsyncSession, owner_id: str, source_id: str, target_id: str) -> PrivateBotPair:
    if source_id == target_id:
        raise HTTPException(422, "Choose another bot.")
    rows = await private_bots(db, owner_id, {source_id, target_id})
    return PrivateBotPair(owner_id, rows[source_id], rows[target_id])


async def private_bots(db: AsyncSession, owner_id: str, roots: set[str]) -> dict[str, Bot]:
    """Lock the complete incoming audience once before any source-bot lock."""
    identities = await ancestors(db, roots)
    rows = {bot.id: bot for bot in await db.scalars(select(Bot).where(
        Bot.id.in_(identities),
    ).order_by(Bot.id).with_for_update().execution_options(populate_existing=True))}
    current = await ancestors(db, roots)
    if not current.issubset(identities) or len(rows) != len(identities):
        raise HTTPException(409, "The bots' audience changed. Start a fresh connection request.")
    await require_private(db, owner_id, current)
    return rows

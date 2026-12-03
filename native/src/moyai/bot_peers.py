"""One directional grant reused by administration and execution.

Granting A access to B does not grant A's human members direct access to B.
Runtime consumers must validate the original source turn and this exact grant
before reading or admitting a target input.
"""

from __future__ import annotations

import json
from typing import TYPE_CHECKING

from fastapi import HTTPException
from sqlalchemy import func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from .bot_authority import BotPeerAuthority
from .bot_models import Bot
from .bot_peer_contracts import BotPeer, BotPeerAdd, BotPeerChoice, BotPeerRemoved, BotPeersView
from .bot_peer_models import BotPeerGrant, BotPeerRequest
from .models import User, now

if TYPE_CHECKING:
    from .bot_private_audience import PrivateBotPair
    from .database import Database


PEER_LIMIT = 50


class BotPeers:
    def __init__(self, database: Database):
        self.database = database
        from .bot_private_peers import BotPrivatePeers
        self.private = BotPrivatePeers(database)

    async def capture(self, db: AsyncSession, bot_id: str, *, audience: str) -> list[BotPeerAuthority]:
        # A web grant does not export a target's existing web history to Slack.
        if audience != "web":
            return []
        rows = list(await db.scalars(select(BotPeerGrant).join(
            Bot, Bot.id == BotPeerGrant.target_bot_id,
        ).where(
            BotPeerGrant.source_bot_id == bot_id, BotPeerGrant.revoked.is_(False),
            Bot.state.in_(["active", "paused"]),
        ).order_by(BotPeerGrant.id).limit(PEER_LIMIT + 1)))
        if len(rows) > PEER_LIMIT:
            raise PermissionError("This bot has too many peer grants.")
        return [BotPeerAuthority(row.id, row.revision) for row in rows]

    async def resolve(
        self, db: AsyncSession, bot_id: str, references: list[BotPeerAuthority], *, audience: str,
    ) -> list[BotPeerGrant]:
        if references and audience != "web":
            raise PermissionError("Peer access is not granted to this audience.")
        if len(references) > PEER_LIMIT or len({item.id for item in references}) != len(references):
            raise PermissionError("Duplicate or excessive peer authority.")
        if not references:
            return []
        rows = {row.id: row for row in await db.scalars(select(BotPeerGrant).join(
            Bot, Bot.id == BotPeerGrant.target_bot_id,
        ).where(
            BotPeerGrant.id.in_([item.id for item in references]),
            BotPeerGrant.source_bot_id == bot_id, BotPeerGrant.revoked.is_(False),
            Bot.state.in_(["active", "paused"]),
        ).execution_options(populate_existing=True))}
        for reference in references:
            row = rows.get(reference.id)
            if row is None or row.revision != reference.revision:
                raise PermissionError("Peer access was revoked or replaced.")
        return [rows[item.id] for item in references]

    async def _pair(self, db: AsyncSession, source_id: str, target_id: str) -> tuple[Bot, Bot]:
        if source_id == target_id:
            raise HTTPException(422, "Choose another bot.")
        # Stable lock ordering also serializes opposite-direction grant edits.
        rows = {bot.id: bot for bot in await db.scalars(select(Bot).where(
            Bot.id.in_([source_id, target_id]),
        ).order_by(Bot.id).with_for_update().execution_options(populate_existing=True))}
        if len(rows) != 2 or any(bot.state in {"deleting", "deleted"} for bot in rows.values()):
            raise HTTPException(404, "Bot access is unavailable.")
        return rows[source_id], rows[target_id]

    async def _view(self, db: AsyncSession, row: BotPeerGrant, actor: User) -> BotPeer:
        source, target = await db.get(Bot, row.source_bot_id), await db.get(Bot, row.target_bot_id)
        if source is None or target is None:
            raise HTTPException(404, "Bot access is unavailable.")
        source_rights = await self.database.bots.permissions(db, source, actor)
        target_rights = await self.database.bots.permissions(db, target, actor)
        return self._project(row, source, target, source_rights.can_configure or target_rights.can_share)

    @staticmethod
    def _project(row: BotPeerGrant, source: Bot, target: Bot, can_revoke: bool) -> BotPeer:
        return BotPeer(
            id=row.id, source_bot_id=source.id, source_name=source.name,
            target_bot_id=target.id, target_name=target.name, revision=row.revision,
            state="revoked" if row.revoked else "available" if source.state == target.state == "active" else "paused",
            can_revoke=not row.revoked and can_revoke,
        )

    async def listing(self, actor: User, bot_id: str, *, query: str = "") -> BotPeersView:
        async with self.database.sessions.begin() as db:
            bot = await self.database.bots.require(db, actor, bot_id)
            permissions = await self.database.bots.permissions(db, bot, actor)
            source, target = aliased(Bot), aliased(Bot)
            rows = (await db.execute(select(BotPeerGrant, source, target).join(
                source, source.id == BotPeerGrant.source_bot_id,
            ).join(target, target.id == BotPeerGrant.target_bot_id).where(
                or_(BotPeerGrant.source_bot_id == bot.id, BotPeerGrant.target_bot_id == bot.id),
                BotPeerGrant.revoked.is_(False),
            ).order_by(BotPeerGrant.created_at, BotPeerGrant.id).limit(PEER_LIMIT * 2 + 1))).all()
            if len(rows) > PEER_LIMIT * 2:
                raise HTTPException(409, "This bot exceeds its peer access limit.")
            # Incoming grant identities are administration data, not chat access.
            outgoing = [self._project(row, source, target, permissions.can_configure)
                        for row, source, target in rows if row.source_bot_id == bot.id]
            incoming = [self._project(row, source, target, permissions.can_share) for row, source, target in rows
                        if row.target_bot_id == bot.id and permissions.can_share]
            choices = []
            if actor.id == bot.owner_id and bot.state in {"active", "paused"}:
                granted = {row.target_bot_id for row, _, _ in rows if row.source_bot_id == bot.id}
                others = await db.scalars(select(Bot).where(
                    Bot.owner_id == actor.id, Bot.id != bot.id,
                    Bot.state.in_(["active", "paused"]), Bot.id.not_in(granted),
                    Bot.name.icontains(query.strip(), autoescape=True),
                ).order_by(Bot.name, Bot.id).limit(PEER_LIMIT + 1))
                choices = [BotPeerChoice(id=other.id, name=other.name, avatar=other.avatar, revision=other.revision)
                           for other in others]
            return BotPeersView(
                bot_id=bot.id, revision=bot.revision, outgoing=outgoing, incoming=incoming, choices=choices[:PEER_LIMIT],
                choices_truncated=len(choices) > PEER_LIMIT,
                can_add=actor.id == bot.owner_id and bot.state in {"active", "paused"} and len(outgoing) < PEER_LIMIT,
            )

    async def add(self, actor: User, bot_id: str, body: BotPeerAdd) -> BotPeer:
        async with self.database.sessions.begin() as db:
            await self.database.bots._actor(db, actor, lock=True)
            source, target = await self._pair(db, bot_id, str(body.target_bot_id))
            # Your Bots is deliberately the creator's own-bot picker. Requests
            # for someone else's bot use a separate target-sharer review.
            if source.owner_id != actor.id or target.owner_id != actor.id:
                raise HTTPException(404, "Choose another bot you created.")
            return await self._grant(db, actor, source, target, body)

    async def _grant(
        self, db: AsyncSession, actor: User, source: Bot, target: Bot, body: BotPeerAdd,
        *, request_id: str | None = None, private_pair: PrivateBotPair | None = None,
    ) -> BotPeer:
        if source.state not in {"active", "paused"} or target.state not in {"active", "paused"}:
            raise HTTPException(409, "Unarchive both bots before granting access.")
        if private_pair is not None and (
            private_pair.source is not source or private_pair.target is not target
            or private_pair.owner_id != actor.id or source.owner_id != actor.id or target.owner_id != actor.id
        ):
            raise PermissionError("The private grant lost its verified creator and audience.")
        if not body.acknowledge_audience and private_pair is None:
            raise HTTPException(409, "Review who can reach the target bot through this bot.")
        if source.revision != body.revision or target.revision != body.target_revision:
            raise HTTPException(409, "A bot changed. Refresh and review its current audience.")
        row = await db.scalar(select(BotPeerGrant).where(
            BotPeerGrant.source_bot_id == source.id, BotPeerGrant.target_bot_id == target.id,
        ).execution_options(populate_existing=True))
        if row is not None and not row.revoked:
            raise HTTPException(409, "This bot already has access.")
        for column, identity in ((BotPeerGrant.source_bot_id, source.id), (BotPeerGrant.target_bot_id, target.id)):
            count = await db.scalar(select(func.count()).select_from(BotPeerGrant).where(
                column == identity, BotPeerGrant.revoked.is_(False),
            ))
            if count is not None and count >= PEER_LIMIT:
                raise HTTPException(409, f"Each bot can grant and receive access from up to {PEER_LIMIT} bots.")
        await self.database.bots._advance(db, source, source.revision, authority=True)
        await self.database.bots._advance(db, target, target.revision, authority=True)
        if row is None:
            row = BotPeerGrant(source_bot_id=source.id, target_bot_id=target.id, granted_by=actor.id)
            db.add(row)
        else:
            row.revoked, row.revision, row.granted_by, row.updated_at = False, row.revision + 1, actor.id, now()
        await db.flush()
        audit = body.model_dump(mode="json")
        if request_id:
            audit["request_id"] = request_id
        if private_pair is not None:
            # An automatic private grant must not claim a human checked a box.
            audit["audience_policy"] = "private-creator-v1"
        detail = json.dumps(audit) if request_id or private_pair is not None else body.model_dump_json()
        self.database.bots._change(db, actor, source, "grant_peer_access", detail)
        self.database.bots._change(db, actor, target, "grant_peer_audience", detail)
        return await self._view(db, row, actor)

    async def revoke(self, actor: User, bot_id: str, grant_id: str, revision: int) -> BotPeerRemoved:
        async with self.database.sessions.begin() as db:
            await self.database.bots._actor(db, actor, lock=True)
            row = await db.get(BotPeerGrant, grant_id)
            if row is None or bot_id not in {row.source_bot_id, row.target_bot_id}:
                raise HTTPException(404, "Bot access is unavailable.")
            source, target = await self._pair(db, row.source_bot_id, row.target_bot_id)
            await db.refresh(row)
            source_rights = await self.database.bots.permissions(db, source, actor)
            target_rights = await self.database.bots.permissions(db, target, actor)
            if not (source_rights.can_configure or target_rights.can_share):
                raise HTTPException(404, "Bot access is unavailable.")
            if row.revoked or row.revision != revision:
                raise HTTPException(409, "This access changed. Refresh before removing it.")
            await self.database.bots._advance(db, source, source.revision, authority=True)
            await self.database.bots._advance(db, target, target.revision, authority=True)
            row.revoked, row.revision, row.updated_at = True, row.revision + 1, now()
            self.database.bots._change(db, actor, source, "revoke_peer_access", row.id)
            self.database.bots._change(db, actor, target, "revoke_peer_audience", row.id)
            return BotPeerRemoved(id=row.id, revision=row.revision, revoked=True)

    async def revoke_all(self, db: AsyncSession, bot_id: str) -> None:
        """Archive/deletion never leaves grants that can revive on unarchive."""
        await db.execute(update(BotPeerGrant).where(
            or_(BotPeerGrant.source_bot_id == bot_id, BotPeerGrant.target_bot_id == bot_id),
            BotPeerGrant.revoked.is_(False),
        ).values(revoked=True, revision=BotPeerGrant.revision + 1, updated_at=now()))
        await db.execute(update(BotPeerRequest).where(
            or_(BotPeerRequest.source_bot_id == bot_id, BotPeerRequest.target_bot_id == bot_id),
        ).values(
            state="cancelled", reason=self.database.security.seal(""), fingerprint="",
            revision=BotPeerRequest.revision + 1, updated_at=now(),
        ))

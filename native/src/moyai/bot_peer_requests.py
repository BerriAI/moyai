"""Two-party peer requests over the existing directional grant.

A source configurator consents to the target seeing the bot and its audience.
A target sharer reviews the current source and target revisions. Neither side
receives the other bot's conversation or human membership through a request.
"""

from __future__ import annotations

from typing import TYPE_CHECKING
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import and_, exists, func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from .bot_models import Bot, BotMembership
from .bot_peer_contracts import BotPeerAdd
from .bot_peer_models import BotPeerGrant, BotPeerRequest
from .bot_peer_request_contracts import (
    BotPeerRequestDecided,
    BotPeerRequestDecision,
    BotPeerRequestEdit,
    BotPeerRequestReview,
    BotPeerRequestReviews,
    BotPeerRequestsSent,
    BotPeerRequestStatus,
)
from .models import User, now

if TYPE_CHECKING:
    from .database import Database


class BotPeerRequests:
    def __init__(self, database: Database):
        self.database, self.bots, self.peers = database, database.bots, database.bot_peers
        from .bot_peer_proposals import BotPeerProposals
        self.proposals = BotPeerProposals(database)

    async def _status(self, db: AsyncSession, source_id: str, target_id: str) -> BotPeerRequestStatus:
        row = await db.scalar(select(BotPeerRequest).where(
            BotPeerRequest.source_bot_id == source_id, BotPeerRequest.target_bot_id == target_id,
        ).execution_options(populate_existing=True))
        granted = await db.scalar(select(BotPeerGrant.id).join(
            Bot, Bot.id == BotPeerGrant.target_bot_id,
        ).where(
            BotPeerGrant.source_bot_id == source_id, BotPeerGrant.target_bot_id == target_id,
            BotPeerGrant.revoked.is_(False), Bot.state.in_(["active", "paused"]),
        ))
        return BotPeerRequestStatus.model_validate({
            "target_bot_id": target_id, "revision": row.revision if row else 0,
            "state": "granted" if granted else row.state if row and row.state != "approved" else "not_requested",
        })

    async def status(self, actor: User, source_id: str, target_id: str) -> BotPeerRequestStatus:
        async with self.database.sessions.begin() as db:
            await self.bots.require(db, actor, source_id, "configure")
            return await self._status(db, source_id, target_id)

    async def edit(
        self, actor: User, source_id: str, target_id: str, body: BotPeerRequestEdit,
    ) -> BotPeerRequestStatus:
        async with self.database.sessions.begin() as db:
            return await self.edit_in(db, actor, source_id, target_id, body)

    async def edit_in(
        self, db: AsyncSession, actor: User, source_id: str, target_id: str, body: BotPeerRequestEdit,
    ) -> BotPeerRequestStatus:
        """Commit with the caller's source authorization; never commit independently."""
        fingerprint = self.database.security.object_id(body.model_dump_json().encode())
        source = await self.bots.require(db, actor, source_id, "configure", lock=True)
        if source.id == target_id:
            raise HTTPException(422, "Choose another bot.")
        if source.state not in {"active", "paused"}:
            raise HTTPException(409, "Unarchive this bot before requesting access.")
        # The source lock serializes a pair's first request and the pending
        # limit; the no-op write supplies the same fence on SQLite.
        await db.execute(update(Bot).where(Bot.id == source.id).values(revision=Bot.revision))
        row = await db.scalar(select(BotPeerRequest).where(
            BotPeerRequest.source_bot_id == source.id, BotPeerRequest.target_bot_id == target_id,
        ).with_for_update().execution_options(populate_existing=True))
        if row is not None and row.requested_by == actor.id and row.fingerprint == fingerprint:
            return await self._status(db, source.id, target_id)
        if body.revision != (row.revision if row else 0):
            raise HTTPException(409, "This request changed. Refresh before continuing.")
        current = await self._status(db, source.id, target_id)
        if current.state == "granted":
            return current
        if body.action == "cancel":
            if row is None or row.state != "pending":
                raise HTTPException(409, "There is no pending request to cancel.")
            state, reason = "cancelled", ""
        else:
            if not body.acknowledge_audience:
                raise HTTPException(409, "Review who can reach the target and who can read this request.")
            if row is not None and row.state == "pending":
                return current
            pending = await db.scalar(select(func.count()).select_from(BotPeerRequest).where(
                BotPeerRequest.source_bot_id == source.id, BotPeerRequest.state == "pending",
            ))
            if pending is not None and pending >= 50:
                raise HTTPException(429, "Cancel an existing bot access request before sending another.")
            state, reason = "pending", body.reason
        if row is None:
            row = BotPeerRequest(
                source_bot_id=source.id, target_bot_id=target_id, requested_by=actor.id,
                state=state, reason=self.database.security.seal(reason), fingerprint=fingerprint,
            )
            db.add(row)
        else:
            row.state, row.reason = state, self.database.security.seal(reason)
            row.requested_by, row.revision, row.updated_at = actor.id, row.revision + 1, now()
            row.fingerprint = fingerprint
        await db.flush()
        await self.bots._advance(db, source, source.revision)
        self.bots._change(db, actor, source, "peer_request_" + body.action, row.id)
        return await self._status(db, source.id, target_id)

    async def sent(
        self, actor: User, source_id: str, *, before: str | None = None, limit: int = 50,
    ) -> BotPeerRequestsSent:
        if not 1 <= limit <= 100:
            raise HTTPException(422, "Choose a page size between 1 and 100.")
        async with self.database.sessions.begin() as db:
            await self.bots.require(db, actor, source_id, "configure")
            query = select(BotPeerRequest).where(BotPeerRequest.source_bot_id == source_id)
            if before is not None:
                cursor = await db.get(BotPeerRequest, before)
                if cursor is None or cursor.source_bot_id != source_id:
                    raise HTTPException(404, "This request cursor is unavailable. Return to the newest requests.")
                query = query.where(or_(
                    BotPeerRequest.created_at < cursor.created_at,
                    and_(BotPeerRequest.created_at == cursor.created_at, BotPeerRequest.id < cursor.id),
                ))
            rows = list(await db.scalars(query.order_by(
                BotPeerRequest.created_at.desc(), BotPeerRequest.id.desc(),
            ).limit(limit + 1)))
            # Fetch current grants in one query, without leaking target metadata.
            grants = set(await db.scalars(select(BotPeerGrant.target_bot_id).where(
                BotPeerGrant.source_bot_id == source_id, BotPeerGrant.revoked.is_(False),
                BotPeerGrant.target_bot_id.in_([row.target_bot_id for row in rows[:limit]]),
            )))
            return BotPeerRequestsSent(
                items=[BotPeerRequestStatus.model_validate({
                    "target_bot_id": row.target_bot_id, "revision": row.revision,
                    "state": "granted" if row.target_bot_id in grants else (
                        "not_requested" if row.state == "approved" else row.state
                    ),
                }) for row in rows[:limit]],
                next_cursor=rows[limit - 1].id if len(rows) > limit else None,
            )

    async def reviews(
        self, actor: User, *, target_id: str | None = None, before: str | None = None, limit: int = 50,
    ) -> BotPeerRequestReviews:
        if not 1 <= limit <= 100:
            raise HTTPException(422, "Choose a page size between 1 and 100.")
        async with self.database.sessions.begin() as db:
            await self.bots._actor(db, actor)
            if target_id is not None:
                await self.bots.require(db, actor, target_id, "share")
            source, target = aliased(Bot), aliased(Bot)
            base = select(BotPeerRequest, source, target, User).join(
                source, source.id == BotPeerRequest.source_bot_id,
            ).join(target, target.id == BotPeerRequest.target_bot_id).join(
                User, User.id == BotPeerRequest.requested_by,
            ).where(
                source.state.in_(["active", "paused"]), target.state.in_(["active", "paused"]),
                target.id == target_id if target_id is not None else target.owner_id == actor.id,
            )
            pending = base.where(
                BotPeerRequest.state == "pending",
                ~exists(select(BotPeerGrant.id).where(
                    BotPeerGrant.source_bot_id == source.id, BotPeerGrant.target_bot_id == target.id,
                    BotPeerGrant.revoked.is_(False),
                )),
            )
            total = await db.scalar(select(func.count()).select_from(pending.subquery()))
            if before is not None:
                cursor = (await db.execute(base.where(BotPeerRequest.id == before))).first()
                if cursor is None:
                    raise HTTPException(404, "This request cursor is unavailable. Return to the newest requests.")
                pending = pending.where(or_(
                    BotPeerRequest.created_at < cursor[0].created_at,
                    and_(BotPeerRequest.created_at == cursor[0].created_at, BotPeerRequest.id < before),
                ))
            rows = list(await db.execute(pending.order_by(
                BotPeerRequest.created_at.desc(), BotPeerRequest.id.desc(),
            ).limit(limit + 1)))
            source_ids = [source.id for _, source, _, _ in rows[:limit]]
            counts = dict((await db.execute(select(BotMembership.bot_id, func.count()).where(
                BotMembership.bot_id.in_(source_ids), BotMembership.can_use.is_(True),
            ).group_by(BotMembership.bot_id))).all())
            peer_counts = dict((await db.execute(select(BotPeerGrant.target_bot_id, func.count()).where(
                BotPeerGrant.target_bot_id.in_(source_ids), BotPeerGrant.revoked.is_(False),
            ).group_by(BotPeerGrant.target_bot_id))).all())
            identity = self.database._identity() if self.database.product_authority_enabled else None
            profiles = await identity.account_profiles(db, [user.id for _, _, _, user in rows[:limit]]) if identity else {}
            items = []
            for row, source, target, user in rows[:limit]:
                profile = profiles.get(user.id)
                items.append(BotPeerRequestReview(
                    id=row.id, source_bot_id=source.id, source_name=source.name, source_revision=source.revision,
                    target_bot_id=target.id, target_name=target.name, target_revision=target.revision,
                    requester_id=user.id,
                    requester_name=profile.name if profile else "Former member" if identity else user.display_name,
                    requester_username=profile.email if profile else "" if identity else user.username,
                    source_user_count=1 + counts.get(source.id, 0), source_bot_count=peer_counts.get(source.id, 0),
                    reason=self.database.security.unseal(row.reason).decode(),
                    revision=row.revision, created_at=row.created_at,
                ))
            return BotPeerRequestReviews(
                items=items, next_cursor=items[-1].id if len(rows) > limit else None, total=total or 0,
            )

    async def decide(
        self, actor: User, target_id: str, request_id: str, body: BotPeerRequestDecision,
    ) -> BotPeerRequestDecided:
        async with self.database.sessions.begin() as db:
            await self.bots._actor(db, actor, lock=True)
            row = await db.get(BotPeerRequest, request_id)
            if row is None or row.target_bot_id != target_id:
                raise HTTPException(404, "Bot access request not found.")
            source, target = await self.peers._pair(db, row.source_bot_id, row.target_bot_id)
            await self.bots.require(db, actor, target.id, "share")
            await db.refresh(row)
            if row.requested_by == actor.id:
                raise HTTPException(403, "Another person with Can share must review this request.")
            if (
                row.state != "pending" or row.revision != body.revision
                or source.revision != body.source_revision or target.revision != body.target_revision
                or source.state not in {"active", "paused"} or target.state not in {"active", "paused"}
            ):
                raise HTTPException(409, "This request or bot changed. Refresh before deciding.")
            if body.action == "approve":
                if self.database.product_authority_enabled:
                    identity = self.database._identity()
                    principal = await identity.individual_recipient(db, user_id=row.requested_by)
                    requester = await identity.read_native_user(db, principal) if principal else None
                else:
                    requester = await db.get(User, row.requested_by, populate_existing=True)
                if (
                    requester is None or not requester.enabled
                    or not (await self.bots.permissions(db, source, requester)).can_configure
                ):
                    raise HTTPException(409, "The person who requested this connection can no longer configure the source bot.")
                await self.peers._grant(db, actor, source, target, BotPeerAdd(
                    target_bot_id=UUID(target.id), revision=source.revision, target_revision=target.revision,
                    acknowledge_audience=body.acknowledge_audience,
                ), request_id=row.id)
            else:
                await self.bots._advance(db, target, target.revision)
                await self.bots._advance(db, source, source.revision)
                self.bots._change(db, actor, target, "peer_request_declined", row.id)
                self.bots._change(db, actor, source, "peer_request_declined", row.id)
            state = "approved" if body.action == "approve" else "declined"
            row.state, row.revision, row.updated_at = state, row.revision + 1, now()
            return BotPeerRequestDecided(id=row.id, revision=row.revision, state=state)

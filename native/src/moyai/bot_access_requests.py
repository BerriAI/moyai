"""Durable access requests over the existing bot membership authority.

Requester receipts disclose only the requester's own actions or an explicit
decision. Creator notifications are a bounded administrative projection, never
messages inserted into a bot conversation.
"""

from __future__ import annotations

import json
from typing import TYPE_CHECKING

from fastapi import HTTPException
from sqlalchemy import and_, exists, func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from .bot_access_contracts import (
    BotAccessDecided,
    BotAccessDecision,
    BotAccessEdit,
    BotAccessRequests,
    BotAccessReview,
    BotAccessStatus,
)
from .bot_models import Bot, BotAccessRequest, BotMembership
from .models import User, now

if TYPE_CHECKING:
    from .database import Database


class BotAccessRequestsService:
    def __init__(self, database: Database):
        self.database, self.bots = database, database.bots

    async def _status(self, db: AsyncSession, actor: User, bot_id: str) -> BotAccessStatus:
        row = await db.scalar(select(BotAccessRequest).where(
            BotAccessRequest.bot_id == bot_id, BotAccessRequest.requester_id == actor.id,
        ).execution_options(populate_existing=True))
        bot = await db.get(Bot, bot_id, populate_existing=True)
        granted = bot is not None and (await self.bots.permissions(db, bot, actor)).can_use
        state = "granted" if granted else row.state if row and row.state != "approved" else "not_requested"
        return BotAccessStatus(state=state, revision=row.revision if row else 0)

    async def status(self, actor: User, bot_id: str) -> BotAccessStatus:
        async with self.database.sessions.begin() as db:
            await self.bots._actor(db, actor)
            return await self._status(db, actor, bot_id)

    async def edit(self, actor: User, bot_id: str, body: BotAccessEdit) -> BotAccessStatus:
        async with self.database.sessions.begin() as db:
            await self.bots._actor(db, actor, lock=True)
            # Serialize first creation on SQLite too, as bot creation does.
            await db.execute(update(User).where(User.id == actor.id).values(auth_version=User.auth_version))
            row = await db.scalar(select(BotAccessRequest).where(
                BotAccessRequest.bot_id == bot_id, BotAccessRequest.requester_id == actor.id,
            ).with_for_update().execution_options(populate_existing=True))
            if body.revision != (row.revision if row else 0):
                raise HTTPException(409, "This request changed. Refresh before continuing.")
            current = await self._status(db, actor, bot_id)
            if current.state == "granted":
                return current
            if body.action == "cancel":
                if row is None or row.state != "pending":
                    raise HTTPException(409, "There is no pending request to cancel.")
                state, reason = "cancelled", ""
            else:
                if row is not None and row.state == "pending":
                    return current  # duplicate submission cannot create another notification
                pending = await db.scalar(select(func.count()).select_from(BotAccessRequest).where(
                    BotAccessRequest.requester_id == actor.id, BotAccessRequest.state == "pending",
                ))
                if pending is not None and pending >= 50:
                    raise HTTPException(429, "Cancel an existing access request before sending another.")
                state, reason = "pending", body.reason
            if row is None:
                db.add(BotAccessRequest(
                    bot_id=bot_id, requester_id=actor.id, state=state, reason=self.database.security.seal(reason),
                ))
            else:
                changed = await db.scalar(update(BotAccessRequest).where(
                    BotAccessRequest.id == row.id, BotAccessRequest.revision == body.revision,
                ).values(
                    state=state, reason=self.database.security.seal(reason),
                    revision=BotAccessRequest.revision + 1, updated_at=now(),
                ).returning(BotAccessRequest.id).execution_options(synchronize_session=False))
                if changed is None:
                    raise HTTPException(409, "This request changed. Refresh before continuing.")
            await db.flush()
            return await self._status(db, actor, bot_id)

    async def listing(
        self, actor: User, *, bot_id: str | None, before: str | None = None, limit: int = 50,
    ) -> BotAccessRequests:
        if not 1 <= limit <= 100:
            raise HTTPException(422, "Choose a page size between 1 and 100.")
        async with self.database.sessions.begin() as db:
            await self.bots._actor(db, actor)
            if bot_id is not None:
                await self.bots.require(db, actor, bot_id, "share")
            scope = [
                Bot.state.in_(["active", "paused"]),
                Bot.id == bot_id if bot_id is not None else Bot.owner_id == actor.id,
            ]
            base = select(BotAccessRequest, Bot, User).join(
                Bot, Bot.id == BotAccessRequest.bot_id,
            ).join(User, User.id == BotAccessRequest.requester_id).where(*scope)
            pending = base.where(
                BotAccessRequest.state == "pending",
                BotAccessRequest.requester_id != Bot.owner_id,
                ~exists(select(BotMembership.user_id).where(
                    BotMembership.bot_id == Bot.id, BotMembership.user_id == BotAccessRequest.requester_id,
                    BotMembership.can_use.is_(True),
                )),
            )
            total = await db.scalar(select(func.count()).select_from(pending.subquery()))
            if before is not None:
                cursor = (await db.execute(base.where(BotAccessRequest.id == before))).first()
                if cursor is None:
                    raise HTTPException(404, "This request cursor is unavailable. Return to the newest requests.")
                pending = pending.where(or_(
                    BotAccessRequest.created_at < cursor[0].created_at,
                    and_(BotAccessRequest.created_at == cursor[0].created_at, BotAccessRequest.id < before),
                ))
            rows = list(await db.execute(pending.order_by(
                BotAccessRequest.created_at.desc(), BotAccessRequest.id.desc(),
            ).limit(limit + 1)))
            identity = self.database._identity() if self.database.product_authority_enabled else None
            profiles = await identity.account_profiles(db, [user.id for _, _, user in rows[:limit]]) if identity else {}
            items = []
            for row, bot, user in rows[:limit]:
                profile = profiles.get(user.id)
                items.append(BotAccessReview(
                    id=row.id, bot_id=bot.id, bot_name=bot.name, bot_revision=bot.revision,
                    requester_id=user.id,
                    requester_name=profile.name if profile else "Former member" if identity else user.display_name,
                    requester_username=profile.email if profile else "" if identity else user.username,
                    reason=self.database.security.unseal(row.reason).decode(),
                    revision=row.revision, created_at=row.created_at,
                ))
            return BotAccessRequests(
                items=items, next_cursor=items[-1].id if len(rows) > limit else None, total=total or 0,
            )

    async def decide(
        self, actor: User, bot_id: str, request_id: str, body: BotAccessDecision,
    ) -> BotAccessDecided:
        async with self.database.sessions.begin() as db:
            bot = await self.bots.require(db, actor, bot_id, "share", lock=True)
            if bot.state not in {"active", "paused"}:
                raise HTTPException(409, "Unarchive this bot before reviewing access requests.")
            row = await db.scalar(select(BotAccessRequest).where(
                BotAccessRequest.id == request_id, BotAccessRequest.bot_id == bot_id,
            ).with_for_update().execution_options(populate_existing=True))
            if row is None:
                raise HTTPException(404, "Access request not found.")
            if row.requester_id == actor.id:
                raise HTTPException(403, "Another person with Can share must review your request.")
            if row.state != "pending" or row.revision != body.revision or bot.revision != body.bot_revision:
                raise HTTPException(409, "This request or bot changed. Refresh before deciding.")
            detail = json.dumps({"request_id": row.id, "requester_id": row.requester_id})
            state = "approved" if body.action == "approve" else "declined"
            if body.action == "approve":
                target = await self.bots._recipient(db, actor, bot, user_id=row.requester_id)
                permissions = await self.bots.permissions(db, bot, target)
                await self.bots._set_member_in(
                    db, actor, bot, target, permissions.model_copy(update={"can_use": True}),
                    revision=body.bot_revision, acknowledge_history=body.acknowledge_history,
                    action="access_approved", detail=detail,
                )
            else:
                await self.bots._advance(db, bot, body.bot_revision)
                self.bots._change(db, actor, bot, "access_declined", detail)
            changed = await db.scalar(update(BotAccessRequest).where(
                BotAccessRequest.id == row.id, BotAccessRequest.revision == body.revision,
                BotAccessRequest.state == "pending",
            ).values(
                state=state, revision=BotAccessRequest.revision + 1, updated_at=now(),
            ).returning(BotAccessRequest.id).execution_options(synchronize_session=False))
            if changed is None:
                raise HTTPException(409, "This request changed. Refresh before deciding.")
            return BotAccessDecided(id=row.id, revision=body.revision + 1, state=state)

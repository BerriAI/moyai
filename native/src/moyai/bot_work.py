"""Bounded bot work inventory projected from native session and queue state.

This is a read model, not a second task queue. Opening a row uses the existing
conversation's read, question, approval and requester checks. Source-specific
Slack sessions remain outside the web audience, including their metadata.
"""

from fastapi import HTTPException
from sqlalchemy import and_, case, or_, select

from .bot_contracts import BotWorkFilter, BotWorkItem, BotWorkList
from .bot_execution_models import BotRuntimeState, BotSession
from .database import Database
from .models import Session, Turn, User


async def list_work(
    database: Database, actor: User, bot_id: str, *, view: BotWorkFilter, before: str | None, limit: int,
) -> BotWorkList:
    async with database.sessions.begin() as db:
        await database.bots.require(db, actor, bot_id, "use")
        # An input can be queued before the dispatcher updates its session.
        # Do not hide waiting questions behind the queued follow-up.
        queued = select(Turn.id).where(
            Turn.session_id == Session.id, Turn.status.in_(("queued", "starting")),
        ).exists()
        status = case(
            (and_(Session.status != "waiting", Session.active_turn.is_(None), queued), "queued"),
            else_=Session.status,
        )
        current = select(BotRuntimeState.session_id).where(BotRuntimeState.bot_id == bot_id).scalar_subquery()
        scope = (
            BotSession.bot_id == bot_id, BotSession.audience == "web",
            Session.surface == "bot", Session.deleted.is_(False),
            or_(BotSession.role == "child", and_(BotSession.role == "coordinator", Session.id == current)),
        )
        query = select(
            Session.id.label("session_id"), Session.title, BotSession.role,
            status.label("status"), Session.created_at, Session.updated_at,
        ).join(BotSession, BotSession.session_id == Session.id).where(*scope)
        if before is not None:
            # Resolve against the bot audience, independent of mutable filters.
            cursor = (await db.execute(select(Session.id, Session.created_at).join(
                BotSession, BotSession.session_id == Session.id,
            ).where(*scope, Session.id == before))).first()
            if cursor is None:
                raise HTTPException(404, "Bot work cursor not found. Return to the newest sessions.")
            query = query.where(or_(
                Session.created_at < cursor.created_at,
                and_(Session.created_at == cursor.created_at, Session.id < cursor.id),
            ))
        if view == "waiting":
            query = query.where(status == "waiting")
        elif view == "active":
            query = query.where(status.in_(("queued", "starting", "running", "saving", "stopping")))
        elif view == "inactive":
            query = query.where(status.in_(("idle", "failed", "stopped")))
        rows = (await db.execute(query.order_by(
            Session.created_at.desc(), Session.id.desc(),
        ).limit(limit + 1))).mappings().all()
        return BotWorkList(
            items=[BotWorkItem.model_validate(row) for row in rows[:limit]],
            next_cursor=rows[limit - 1]["session_id"] if len(rows) > limit else None,
        )

"""Bounded bot work inventory projected from native session and queue state.

This is a read model, not a second task queue. Opening a row uses the existing
conversation's read, question, approval and requester checks. Source-specific
Slack sessions remain outside the web audience, including their metadata.
"""

from fastapi import HTTPException
from sqlalchemy import ColumnElement, and_, case, func, or_, select, true
from sqlalchemy.ext.asyncio import AsyncSession

from .bot_clarifications import PENDING
from .bot_contracts import BotOverview, BotOverviewItem, BotWorkFilter, BotWorkItem, BotWorkList, BotWorkScope
from .bot_execution_models import BotRuntimeState, BotSession
from .bot_models import Bot, BotMembership
from .database import Database
from .models import Event, Session, Turn, User


def pending_question_count():
    return select(func.count()).select_from(Event).join(Turn, Turn.id == Event.turn_id).where(
        Event.session_id == Session.id, Event.kind == PENDING, Turn.status == "waiting",
    ).correlate(Session).scalar_subquery()


def work_status() -> ColumnElement[str]:
    # An input can be queued before the dispatcher updates its session.
    # Do not hide waiting questions behind the queued follow-up.
    queued = select(Turn.id).where(
        Turn.session_id == Session.id, Turn.status.in_(("queued", "starting")),
    ).exists()
    return case(
        (and_(Session.status != "waiting", Session.active_turn.is_(None), queued), "queued"),
        else_=Session.status,
    )


def visible_work() -> tuple[ColumnElement[bool], ...]:
    current = select(BotRuntimeState.session_id).where(
        BotRuntimeState.bot_id == BotSession.bot_id,
    ).correlate(BotSession).scalar_subquery()
    return (
        BotSession.audience == "web", Session.surface == "bot", Session.deleted.is_(False),
        or_(BotSession.role == "child", and_(BotSession.role == "coordinator", Session.id == current)),
    )


def status_filter(status: ColumnElement[str], view: BotWorkFilter) -> ColumnElement[bool]:
    if view == "waiting":
        return or_(status == "waiting", pending_question_count() > 0)
    if view == "active":
        return status.in_(("queued", "starting", "running", "saving", "stopping"))
    if view == "inactive":
        return status.in_(("idle", "failed", "stopped"))
    return true()


async def list_work(
    database: Database, actor: User, bot_id: str, *, view: BotWorkFilter, before: str | None, limit: int,
) -> BotWorkList:
    async with database.sessions.begin() as db:
        await database.bots.require(db, actor, bot_id, "use")
        return await work_in(db, bot_id, view=view, before=before, limit=limit)


async def work_in(
    db: AsyncSession, bot_id: str, *, view: BotWorkFilter, before: str | None, limit: int,
) -> BotWorkList:
    """Project web work after the caller authorizes a human or admitted peer."""
    if not 1 <= limit <= 100:
        raise ValueError("Choose a work page size from 1 to 100.")
    status = work_status()
    scope = (BotSession.bot_id == bot_id, *visible_work())
    query = select(
        Session.id.label("session_id"), Session.title, BotSession.role,
        status.label("status"), Session.created_at, Session.updated_at,
        pending_question_count().label("pending_questions"),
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
    query = query.where(status_filter(status, view))
    rows = (await db.execute(query.order_by(
        Session.created_at.desc(), Session.id.desc(),
    ).limit(limit + 1))).mappings().all()
    return BotWorkList(
        items=[BotWorkItem.model_validate(row) for row in rows[:limit]],
        next_cursor=rows[limit - 1]["session_id"] if len(rows) > limit else None,
    )


async def list_overview(
    database: Database, actor: User, *, scope: BotWorkScope, view: BotWorkFilter,
    search: str, before: str | None, limit: int,
) -> BotOverview:
    """One bounded metadata query over currently usable bots; never load histories."""
    async with database.sessions.begin() as db:
        await database.bots._actor(db, actor)
        usable = select(BotMembership.bot_id).where(
            BotMembership.user_id == actor.id, BotMembership.can_use.is_(True),
        )
        access = (
            Bot.state.in_(("active", "paused")),
            or_(Bot.owner_id == actor.id, Bot.id.in_(usable)),
            *visible_work(),
        )
        status = work_status()
        query = select(
            Session.id.label("session_id"), Session.title, BotSession.role,
            status.label("status"), Session.created_at, Session.updated_at,
            pending_question_count().label("pending_questions"),
            Bot.id.label("bot_id"), Bot.name.label("bot_name"), Bot.avatar.label("bot_avatar"),
        ).select_from(Session).join(
            BotSession, BotSession.session_id == Session.id,
        ).join(Bot, Bot.id == BotSession.bot_id).where(*access)
        if before is not None:
            # Validate the cursor against current access, not mutable search/status.
            cursor = (await db.execute(select(Session.id, Session.created_at).join(
                BotSession, BotSession.session_id == Session.id,
            ).join(Bot, Bot.id == BotSession.bot_id).where(*access, Session.id == before))).first()
            if cursor is None:
                raise HTTPException(404, "Bot work cursor is no longer available. Return to the newest sessions.")
            query = query.where(or_(
                Session.created_at < cursor.created_at,
                and_(Session.created_at == cursor.created_at, Session.id < cursor.id),
            ))
        if scope == "mine":
            query = query.where(Bot.owner_id == actor.id)
        elif scope == "shared":
            query = query.where(Bot.owner_id != actor.id)
        if search.strip():
            query = query.where(or_(
                Bot.name.icontains(search.strip(), autoescape=True),
                Session.title.icontains(search.strip(), autoescape=True),
            ))
        rows = (await db.execute(query.where(status_filter(status, view)).order_by(
            Session.created_at.desc(), Session.id.desc(),
        ).limit(limit + 1))).mappings().all()
        return BotOverview(
            items=[BotOverviewItem.model_validate(row) for row in rows[:limit]],
            next_cursor=rows[limit - 1]["session_id"] if len(rows) > limit else None,
        )

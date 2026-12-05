"""Bounded inbox over canonical requests/links, plus explicit SDK-authored notices.

Only selected, requester-authorized waiting turns load their deferred requests.
Neither ordinary work histories nor model checkpoints of other people are read.
Presentation state is per person and cannot settle a source request.
"""

from __future__ import annotations

import hashlib
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING

from fastapi import HTTPException
from pydantic_ai_harness.ask_user import AskUserRequest
from sqlalchemy import String, and_, case, cast, func, literal, null, or_, select, union_all, update
from sqlalchemy.orm import load_only

from .api_views import PendingRequests
from .bot_execution_models import BotSession
from .bot_inbox_contracts import (
    BotInbox,
    BotInboxChanged,
    BotInboxEdit,
    BotInboxItem,
    BotNoticeCreated,
    BotNoticeInput,
    InboxKind,
    InboxView,
)
from .bot_models import Bot, BotInboxNotice, BotInboxPreference, BotMembership
from .bot_questions import parked_question, requester_questions
from .bot_work import visible_work
from .contracts import RunScope
from .models import Session, SessionLink, Turn, User, now
from .product_requester import can_answer
from .questions import pending_questions

if TYPE_CHECKING:
    from .database import Database
    from .runtime import Runtime


def source_rows(actor: User):
    requests = select(
        (literal("request:") + Turn.id).label("item_key"), Turn.session_id,
        Turn.id.label("turn_id"), Turn.created_at, literal("request").label("source"), Turn.id.label("source_id"),
    ).join(Session, Session.id == Turn.session_id).where(
        Turn.status == "waiting", Turn.actor_id == actor.id,
        or_(and_(Session.active_turn == Turn.id, Session.status == "waiting"), parked_question()),
    )
    links = select(
        (literal("link:") + SessionLink.id).label("item_key"), SessionLink.session_id,
        cast(null(), String(36)).label("turn_id"), SessionLink.created_at,
        literal("link").label("source"), SessionLink.id.label("source_id"),
    ).where(
        SessionLink.kind == "pull_request",
        ~select(BotInboxNotice.id).where(BotInboxNotice.link_id == SessionLink.id).exists(),
    )
    notices = select(
        (literal("notice:") + BotInboxNotice.id).label("item_key"), BotInboxNotice.session_id,
        BotInboxNotice.turn_id, BotInboxNotice.created_at,
        literal("notice").label("source"), BotInboxNotice.id.label("source_id"),
    ).where(or_(
        BotInboxNotice.link_id.is_(None),
        select(SessionLink.id).where(
            SessionLink.id == BotInboxNotice.link_id, SessionLink.session_id == BotInboxNotice.session_id,
        ).exists(),
    ))
    return union_all(requests, links, notices).subquery()


def inbox_query(actor: User, bot_id: str | None):
    sources = source_rows(actor)
    pref = BotInboxPreference
    state = case(
        (pref.state == "dismissed", "dismissed"),
        (and_(pref.state == "snoozed", pref.snoozed_until > now()), "snoozed"),
        else_="open",
    )
    usable = select(BotMembership.bot_id).where(
        BotMembership.user_id == actor.id, BotMembership.can_use.is_(True),
    )
    query = select(
        sources, Session.title.label("session_title"), Bot.id.label("bot_id"),
        Bot.name.label("bot_name"), state.label("state"),
        func.coalesce(pref.revision, 0).label("revision"), pref.snoozed_until,
    ).select_from(sources).join(Session, Session.id == sources.c.session_id).join(
        BotSession, BotSession.session_id == Session.id,
    ).join(Bot, Bot.id == BotSession.bot_id).outerjoin(pref, and_(
        pref.user_id == actor.id, pref.item_key == sources.c.item_key, pref.bot_id == Bot.id,
    )).where(
        Bot.state.in_(("active", "paused")),
        or_(Bot.owner_id == actor.id, Bot.id.in_(usable)), *visible_work(),
    )
    if bot_id is not None:
        query = query.where(Bot.id == bot_id)
    return query, sources, state


class BotInboxService:
    def __init__(self, runtime: Runtime):
        self.runtime, self.database = runtime, runtime.database

    async def listing(
        self, actor: User, *, bot_id: str | None, view: InboxView, before: str | None, limit: int,
    ) -> BotInbox:
        database = self.database
        async with database.sessions.begin() as db:
            if bot_id is None:
                await database.bots._actor(db, actor)
            else:
                await database.bots.require(db, actor, bot_id, "use")
            query, sources, state = inbox_query(actor, bot_id)
            if before is not None:
                cursor = (await db.execute(query.where(sources.c.item_key == before))).mappings().first()
                if cursor is None:
                    raise HTTPException(404, "This inbox cursor is no longer available. Return to the newest items.")
                query = query.where(or_(
                    sources.c.created_at < cursor["created_at"],
                    and_(sources.c.created_at == cursor["created_at"], sources.c.item_key < before),
                ))
            if view != "all":
                query = query.where(state == view)
            selected = (await db.execute(query.order_by(
                sources.c.created_at.desc(), sources.c.item_key.desc(),
            ).limit(limit + 1))).mappings().all()
            page = selected[:limit]
            request_ids = [row["source_id"] for row in page if row["source"] == "request"]
            turns = {turn.id: turn for turn in await db.scalars(select(Turn).join(
                Session, Session.active_turn == Turn.id,
            ).options(load_only(
                Turn.id, Turn.session_id, Turn.actor_id,
            )).where(Turn.id.in_(request_ids)))}
            links = {link.id: link for link in await db.scalars(select(SessionLink).where(
                SessionLink.id.in_([row["source_id"] for row in page if row["source"] == "link"]),
            ))}
            notices = {notice.id: notice for notice in await db.scalars(select(BotInboxNotice).where(
                BotInboxNotice.id.in_([row["source_id"] for row in page if row["source"] == "notice"]),
            ))}
        # Original-requester checks may use a separate product transaction.
        # Release the read connection first, including on one-slot pools.
        authorized = {key for key, turn in turns.items() if await can_answer(self.runtime, actor, turn)}
        saved, requests = {}, {}
        if request_ids:
            async with database.sessions() as db:
                saved_ids = set(request_ids) - turns.keys()
                if saved_ids:
                    saved, _ = await requester_questions(database, db, actor, Turn.id.in_(saved_ids))
                    requests.update(saved)
                if authorized:
                    active = await db.scalars(select(Turn).join(Session, Session.active_turn == Turn.id).options(load_only(
                        Turn.id, Turn.session_id, Turn.actor_id, Turn.conversation,
                    )).where(Turn.id.in_(authorized), Turn.status == "waiting", Session.status == "waiting"))
                    requests.update((turn.id, pending_questions(database, turn)) for turn in active)
        items: list[BotInboxItem] = []
        for row in page:
            identity = row["source_id"]
            url = None
            kind: InboxKind
            if row["source"] == "request":
                pending = requests.get(identity)
                if pending is None:
                    continue
                questions = [
                    question for call in pending.calls if call.tool_name == "ask_user_question"
                    for question in AskUserRequest.from_tool_call(call).questions
                ]
                permission = bool(pending.approvals or any(
                    call.tool_name != "ask_user_question" for call in pending.calls
                ))
                kind = "permission" if permission else "decision"
                title = "Permission requested" if permission else "Decision needed"
                summary = (
                    "Review the exact requested actions in the conversation."
                    if permission else "\n\n".join(question.question for question in questions)[:2000]
                )
            elif row["source"] == "link":
                link = links[identity]
                kind, title, url = "review_pr", link.title, link.url
                summary = "Review this attached pull request. Check its current status and checks at the provider."
            else:
                notice = BotNoticeInput.model_validate_json(database.security.unseal(notices[identity].content))
                kind, title, summary, url = notice.kind, notice.title, notice.summary, notice.url
            items.append(BotInboxItem(
                id=row["item_key"], kind=kind, bot_id=row["bot_id"], bot_name=row["bot_name"],
                session_id=row["session_id"], session_title=row["session_title"], turn_id=row["turn_id"],
                title=title, summary=summary, url=url, created_at=row["created_at"],
                state=row["state"], revision=row["revision"],
                snoozed_until=row["snoozed_until"] if row["state"] == "snoozed" else None,
                pending_question=PendingRequests.model_validate(saved[identity], from_attributes=True)
                if row["source"] == "request" and identity in saved else None,
            ))
        # A revoked membership, retired coordinator or answered request wins.
        async with database.sessions.begin() as db:
            if bot_id is None:
                await database.bots._actor(db, actor)
            else:
                await database.bots.require(db, actor, bot_id, "use")
            current, sources, state = inbox_query(actor, bot_id)
            if view != "all":
                current = current.where(state == view)
            visible = {row["item_key"]: row for row in (await db.execute(current.where(
                sources.c.item_key.in_([item.id for item in items]),
            ))).mappings()}
        return BotInbox(
            items=[item.model_copy(update={
                "state": visible[item.id]["state"], "revision": visible[item.id]["revision"],
                "snoozed_until": visible[item.id]["snoozed_until"] if visible[item.id]["state"] == "snoozed" else None,
            }) for item in items if item.id in visible],
            next_cursor=page[-1]["item_key"] if len(selected) > limit else None,
        )

    async def edit(self, actor: User, bot_id: str, item_key: str, body: BotInboxEdit) -> BotInboxChanged:
        until = body.snoozed_until.astimezone(UTC) if body.snoozed_until else None
        if until and not datetime.now(UTC) < until <= datetime.now(UTC) + timedelta(days=365):
            raise HTTPException(422, "Choose a future snooze time within the next year.")
        async with self.database.sessions.begin() as db:
            await self.database.bots.require(db, actor, bot_id, "use", lock=True)
            # Same bot fence as deletion and notice writers, including SQLite.
            await db.execute(update(Bot).where(Bot.id == bot_id).values(revision=Bot.revision))
            query, sources, _ = inbox_query(actor, bot_id)
            row = (await db.execute(query.where(sources.c.item_key == item_key))).mappings().first()
            if row is None:
                raise HTTPException(404, "This inbox item is no longer available.")
            preference = await db.get(BotInboxPreference, (actor.id, item_key), populate_existing=True)
            if (preference.revision if preference else 0) != body.revision:
                raise HTTPException(409, "This inbox item changed. Refresh before updating it.")
            if preference is None:
                preference = BotInboxPreference(user_id=actor.id, item_key=item_key, bot_id=bot_id)
                db.add(preference)
            preference.state, preference.snoozed_until = body.state, until.isoformat() if until else None
            preference.revision, preference.updated_at = body.revision + 1, now()
            return BotInboxChanged(
                id=item_key, state=body.state, revision=preference.revision,
                snoozed_until=preference.snoozed_until,
            )


async def create_notice(
    database: Database, scope: RunScope, run_id: str | None, call_id: str, body: BotNoticeInput,
) -> BotNoticeCreated:
    if not notice_scope(scope, run_id) or not call_id:
        raise PermissionError("Inbox notices require the bot's admitted web conversation or managed session.")
    assert scope.bot is not None
    identity = hashlib.sha256(f"bot-inbox:{scope.turn_id}:{run_id}:{call_id}".encode()).hexdigest()
    content = body.model_dump_json()
    fingerprint = hashlib.sha256(content.encode()).hexdigest()
    async with database.sessions.begin() as db:
        if database.product_identity is not None:
            await database.product_identity.admission_gate(db)
        await db.execute(update(Bot).where(Bot.id == scope.bot.bot_id).values(revision=Bot.revision))
        await database.authorize_scope(scope, db=db)
        previous = await db.get(BotInboxNotice, identity)
        if previous is not None:
            if previous.fingerprint != fingerprint:
                raise ValueError("An inbox tool-call identity cannot change its notice.")
            return BotNoticeCreated(id="notice:" + identity, bot_id=previous.bot_id, session_id=previous.session_id)
        link_id = None
        if body.url is not None:
            link_id = await db.scalar(select(SessionLink.id).where(
                SessionLink.session_id == scope.session_id, SessionLink.kind == "pull_request",
                SessionLink.url == body.url,
            ))
            if link_id is None:
                raise ValueError("Attach the actual pull request to this session before requesting review or merge.")
        db.add(BotInboxNotice(
            id=identity, bot_id=scope.bot.bot_id, session_id=scope.session_id, turn_id=scope.turn_id,
            actor_id=scope.actor_id, link_id=link_id, fingerprint=fingerprint,
            content=database.security.seal(content),
        ))
        return BotNoticeCreated(id="notice:" + identity, bot_id=scope.bot.bot_id, session_id=scope.session_id)


def notice_scope(scope: RunScope, run_id: str | None) -> bool:
    return bool(scope.bot is not None and scope.bot.audience == "web" and run_id and run_id == scope.root_run_id)

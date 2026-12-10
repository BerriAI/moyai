"""Named membership for normal web conversations. Older readers see an owner-private row."""
from __future__ import annotations

from typing import TYPE_CHECKING, Literal

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import and_, column, select, table, update
from sqlalchemy.ext.asyncio import AsyncSession

from .models import ChatMembership, ChatTurnMembership, Session, Turn, User, now

if TYPE_CHECKING:
    from .runtime import Runtime

Role = Literal["owner", "contributor", "viewer"]
SURFACE = "restricted_web"


def membership_filter(account_id, session=Session):
    return select(ChatMembership.session_id).where(
        ChatMembership.session_id == session.id, ChatMembership.user_id == account_id,
        ChatMembership.role.in_(("contributor", "viewer")),
    ).correlate(session).exists()


async def require(db: AsyncSession, chat: Session, actor_id: str, access: Role, *, turn: Turn | None = None) -> ChatMembership | None:
    if chat.owner_id == actor_id:
        return None
    member = await db.get(ChatMembership, (chat.id, actor_id), populate_existing=True)
    if member is None or member.role not in ("viewer", "contributor"):
        raise HTTPException(404, "Conversation not found.")
    if access == "owner" or (access == "contributor" and member.role != "contributor"):
        raise HTTPException(403, "Your permission in this chat does not allow this action.")
    if turn is not None:
        receipt = await db.get(ChatTurnMembership, turn.id)
        if turn.actor_id != actor_id or receipt is None or receipt.revision != member.revision:
            raise HTTPException(403, "Chat permission changed after this work was submitted.")
    return member


async def requester_lost_access(db: AsyncSession, chat: Session, turn: Turn) -> bool:
    """Whether a running turn's requester may no longer act in an owner-private or restricted chat."""
    if chat.surface != SURFACE:
        return chat.visibility == "private" and chat.owner_id != turn.actor_id
    try:
        await require(db, chat, turn.actor_id, "contributor", turn=turn)
    except HTTPException:
        return True
    return False


class ChatPerson(BaseModel):
    id: str
    name: str
    username: str


class ChatCandidate(ChatPerson):
    revision: int


class ChatMember(ChatCandidate):
    role: Role


class ChatSharing(BaseModel):
    members: list[ChatMember]
    role: Role


class ChatMemberEdit(BaseModel):
    model_config = ConfigDict(extra="forbid")
    user_id: str = Field(min_length=1, max_length=512)
    role: Literal["contributor", "viewer"] | None
    revision: int = Field(ge=0)


def person(user: User) -> dict[str, str]:
    return {"id": user.id, "name": user.display_name, "username": user.username}


async def sharing(runtime: Runtime, db: AsyncSession, chat: Session, actor: User) -> ChatSharing:
    own = await db.get(User, chat.owner_id)
    assert own is not None
    members = [ChatMember(**person(own), role="owner", revision=0)]
    rows = (await db.execute(select(User, ChatMembership).join(ChatMembership, ChatMembership.user_id == User.id)
                             .where(ChatMembership.session_id == chat.id, ChatMembership.role != "removed")
                             .order_by(User.display_name, User.id))).all()
    for user, member in rows:
        members.append(ChatMember.model_validate({**person(user), "role": member.role, "revision": member.revision}))
    identity = runtime.product_identity
    profiles = await identity.account_profiles(db, [m.id for m in members])
    for member in members:
        profile = profiles.get(member.id)
        # Under a name goes what the search below finds that person by: their locator, else their account ID, which
        # it takes too except where only gateway accounts are found. Anyone else has nothing to be found by.
        by_id = "" if identity.settings.gateway_only() else member.id
        member.name, member.username = (profile.name, profile.locator or by_id) if profile else (member.name, "")
    return ChatSharing(members=members, role=next(m.role for m in members if m.id == actor.id))


def routes(runtime: Runtime, actor) -> APIRouter:
    router = APIRouter()

    async def chat_for(db: AsyncSession, session_id: str, user: User, access: Role) -> Session:
        chat = await runtime.database.allowed_session(db, session_id, user, access=access)
        if chat.surface != SURFACE:
            raise HTTPException(409, "Start a new restricted chat to invite people.")
        return chat

    @router.get("/api/sessions/{session_id}/sharing", operation_id="getChatSharing")
    async def get_sharing(session_id: str, user: User = Depends(actor)) -> ChatSharing:
        async with runtime.database.sessions() as db:
            return await sharing(runtime, db, await chat_for(db, session_id, user, "viewer"), user)

    @router.get("/api/sessions/{session_id}/sharing/people", operation_id="findChatPeople")
    async def people(session_id: str, q: str = Query(min_length=1, max_length=200), user: User = Depends(actor)) -> list[ChatCandidate]:
        async with runtime.database.sessions() as db:
            await chat_for(db, session_id, user, "owner")
            query = q.strip()
            if not query:
                return []
            identity = runtime.product_identity
            match = User.id == query
            recipient = await identity.individual_recipient(db, email=query)
            if recipient is not None:
                match |= User.id == recipient.id
            if "@" not in query:
                directory = table("users", column("id"), column("name"), schema=identity.schema)
                match |= User.id.in_(select(directory.c.id).where(directory.c.name.icontains(query, autoescape=True)))
            only = [User.id.startswith("litellm:")] if identity.settings.gateway_only() else []
            rows = (await db.execute(select(User, ChatMembership.revision).outerjoin(
                ChatMembership, and_(ChatMembership.session_id == session_id, ChatMembership.user_id == User.id),
            ).where(User.enabled.is_(True), User.id != user.id, ~User.id.startswith("slack:"),
                    ~User.id.startswith("shared:"), match, *only).order_by(User.display_name, User.id).limit(25))).all()
            profiles = await identity.account_profiles(db, [row.id for row, _ in rows]) if identity else {}
            result = []
            for candidate, revision in rows:
                profile = profiles.get(candidate.id)
                if profile is None:
                    continue
                result.append(ChatCandidate(id=candidate.id, name=profile.name if profile else candidate.display_name,
                    username=(profile.locator or candidate.id) if profile else candidate.username, revision=revision or 0))
            return result

    @router.put("/api/sessions/{session_id}/sharing", operation_id="setChatMember")
    async def edit(session_id: str, body: ChatMemberEdit, user: User = Depends(actor)) -> ChatSharing:
        async with runtime.database.sessions.begin() as db:
            await runtime.database._actor_product_grant(db, user)
            chat = await chat_for(db, session_id, user, "owner")
            await db.execute(update(Session).where(Session.id == chat.id, Session.deleted.is_(False))
                             .values(revision=Session.revision + 1))
            await db.refresh(chat)
            if chat.deleted:
                raise HTTPException(404, "Conversation not found.")
            if body.user_id == chat.owner_id:
                raise HTTPException(422, "The chat owner always manages this chat.")
            member = await db.get(ChatMembership, (chat.id, body.user_id), populate_existing=True)
            if body.revision != (member.revision if member else 0):
                raise HTTPException(409, "Membership changed. Refresh and try again.")
            if body.role is not None:
                target = await db.get(User, body.user_id)
                if (target is None or not target.enabled or target.id.startswith(("shared:", "slack:"))
                        or (not await
                            runtime.database._identity().individual_recipient(db, user_id=body.user_id))):
                    raise HTTPException(422, "Choose an active individual account.")
            role = body.role or "removed"
            if member is None and body.role:
                db.add(ChatMembership(session_id=chat.id, user_id=body.user_id, role=role, revision=1))
            elif member is not None and member.role != role:
                member.role, member.revision = role, member.revision + 1
                if role != "contributor":
                    stopped = await db.scalars(update(Turn).where(
                        Turn.session_id == chat.id, Turn.actor_id == body.user_id,
                        Turn.status.in_(("queued", "starting", "running", "waiting", "steering", "signal_sent", "accepted")),
                    ).values(status="stopped", finished_at=now(), error="Chat permission changed.").returning(Turn.id))
                    if chat.active_turn in set(stopped):
                        # The dispatcher cancels only this active turn. Other requesters keep their queue.
                        chat.status = "stopped"
            await db.flush()
            return await sharing(runtime, db, chat, user)

    return router

"""Verified human reply identity; the resumed task keeps its original grant."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, cast

from fastapi import HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from .models import Turn, User

if TYPE_CHECKING:
    from .database import Database


async def original_requester(database: Database, db: AsyncSession, user: User, turn: Turn) -> User:
    """Resolve the original grant after the calling surface verifies its read authority."""
    if not database.product_authority_enabled:
        if user.id != turn.actor_id:
            raise HTTPException(403, "Only the original requester may answer this request.")
        return user
    identity = database._identity()
    caller = await identity.authorize_admission(db, getattr(user, "product_grant", None))
    own = caller.id == turn.actor_id
    if not own and caller.kind == "slack":
        own = await identity.personal_memory_owner(db, caller.id) == turn.actor_id
    if not own and turn.actor_id.startswith("slack:") and caller.individual:
        own = await identity.personal_memory_owner(db, turn.actor_id) == caller.id
    if not own:
        raise HTTPException(403, "Only the original requester or their currently verified linked sign-in may answer.")
    return await bound_requester(database, db, turn)


async def bound_requester(database: Database, db: AsyncSession, turn: Turn) -> User:
    """Recover the admitted principal after the caller authorizes the review."""
    if not database.product_authority_enabled:
        actor = await db.get(User, turn.actor_id)
        if actor is None or not actor.enabled:
            raise HTTPException(403, "The original requester is unavailable.")
        return actor
    identity = database._identity()
    original = await identity.authorize_admission(db, await database._saved_product_grant(db, turn))
    actor = await db.get(User, turn.actor_id)
    if actor is None or not actor.enabled or actor.auth_version != original.native_auth_version:
        raise HTTPException(403, "The original task authority changed.")
    cast(Any, actor).product_grant = original.grant
    return actor


async def answer_actor(runtime: Any, user: User, turn: Turn) -> User:
    if runtime.product is None or not runtime.database.product_authority_enabled:
        if user.id != turn.actor_id:
            raise HTTPException(403, "Only the original requester may answer this request.")
        return user
    await runtime.database.prefetch_session_audiences(user, [turn.session_id])
    async with runtime.database.sessions.begin() as db:
        saved = await db.get(Turn, turn.id)
        if saved is None or saved.session_id != turn.session_id:
            raise HTTPException(404, "The requesting task is unavailable.")
        await runtime.database.allowed_session(db, saved.session_id, user, access="contributor")
        return await original_requester(runtime.database, db, user, saved)


async def can_answer(runtime: Any, user: User, turn: Turn) -> bool:
    try:
        await answer_actor(runtime, user, turn)
        return True
    except HTTPException as error:
        if error.status_code not in {401, 403, 404}:
            raise
        return False

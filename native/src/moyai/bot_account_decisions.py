"""Decide a saved web request and admit its continuation in one transaction."""

from __future__ import annotations

import hashlib
from typing import TYPE_CHECKING

from fastapi import HTTPException
from pydantic import TypeAdapter
from sqlalchemy import select, update

from .bot_account_contracts import BotAccountDecision, BotAccountResolution, account_request
from .bot_authority import BotConnectionAuthority
from .bot_contracts import BotInput
from .bot_execution_models import BotSession
from .bot_questions import REQUESTS, eligible, parked_question_event
from .contracts import NewMessage, PreparedTurn
from .models import Event, Message, Turn, User, new_id
from .questions import pending_questions

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

    from .bot_execution_models import BotInputReceipt
    from .database import Database


class SavedDecision(BotInput):
    fingerprint: str
    result: BotAccountResolution
    grant: BotConnectionAuthority | None


async def _decision(database: Database, db: AsyncSession, previous: Turn) -> SavedDecision | None:
    content = await db.scalar(select(Event.content).where(
        Event.identity == f"bot-account:{previous.id}", Event.kind == "bot_account_decided",
        Event.session_id == previous.session_id, Event.turn_id == previous.id,
    ))
    return SavedDecision.model_validate_json(database.security.unseal(content)) if content else None


async def saved_grant(database: Database, db: AsyncSession, turn: Turn, parent: Turn,
                      receipt: BotInputReceipt) -> BotConnectionAuthority:
    decision = await _decision(database, db, parent)
    if (decision is None or decision.grant is None or decision.result.status != "granted"
            or decision.result.turn_id != turn.id or decision.fingerprint != receipt.fingerprint):
        raise PermissionError("This continuation has no matching personal account decision.")
    return decision.grant


async def decide(database: Database, actor: User, bot_id: str, session_id: str,
                 turn_id: str, body: BotAccountDecision) -> BotAccountResolution:
    fingerprint = hashlib.sha256(body.model_dump_json().encode()).hexdigest()
    async with database.sessions.begin() as db:
        product = await database._actor_product_grant(db, actor)
        # Use admission's write fence so identical concurrent submissions serialize on SQLite too.
        locked = await db.scalar(update(User).where(User.id == actor.id, User.enabled.is_(True),
                                                     User.auth_version == actor.auth_version).values(
            auth_version=User.auth_version).returning(User.id))
        if locked is None:
            raise HTTPException(401, "Your access changed. Sign in again.")
        bot = await database.bots.require(db, actor, bot_id, "use", lock=True)
        session = await database.allowed_session(db, session_id, actor, access="contributor")
        owner = await db.get(BotSession, session_id)
        previous = await db.get(Turn, turn_id, with_for_update=True, populate_existing=True)
        if (owner is None or owner.bot_id != bot_id or owner.role != "coordinator" or owner.audience != "web"
                or previous is None or previous.actor_id != actor.id or previous.session_id != session_id):
            raise HTTPException(404, "Account request not found.")
        existing = await _decision(database, db, previous)
        if existing:
            if existing.fingerprint != fingerprint:
                raise HTTPException(409, "This account request already has a different decision.")
            return existing.result
        parked = await db.scalar(select(Event.content).join(Turn, parked_question_event()).where(Turn.id == turn_id))
        if (not parked or not previous.preparation or previous.status != "waiting" or session.active_turn == turn_id
                or session.deleted or session.archived or session.status == "stopped"):
            raise HTTPException(409, "This account request is no longer waiting.")
        pending = REQUESTS.validate_json(database.security.unseal(parked))
        request = account_request(pending)
        prepared = TypeAdapter(PreparedTurn).validate_json(database.security.unseal(previous.preparation))
        if (request is None or pending.calls[0].tool_call_id != body.tool_call_id
                or pending != pending_questions(database, previous) or not await eligible(db, prepared.scope, pending)):
            raise HTTPException(409, "The original account request changed.")
        await database._check_product_turn(db, previous, product)
        await database.bot_execution.authorize(db, previous, scope=prepared.scope)
        claimed = await db.scalar(update(Turn).where(Turn.id == turn_id, Turn.status == "waiting").values(
            status="resumed" if body.action == "grant" else "stopped").returning(Turn.id))
        if not claimed:
            raise HTTPException(409, "This account request was already decided.")
        ref = None
        result = BotAccountResolution(status="declined", turn_id=None)
        if body.action == "grant":
            grant = await database.bot_resources.give_personal_in(db, actor, bot, body)
            if grant.kind != request.provider or (request.connection_id and grant.connection_id != request.connection_id):
                raise HTTPException(422, "Choose the account requested for this task.")
            ref = BotConnectionAuthority(grant.id, grant.revision)
            key = f"bot-account:{new_id()}"
            admitted = await database.bot_execution.continuation(
                db, previous, session, source="account_consent", approved_resource=ref,
                request_key=key, fingerprint=fingerprint,
            )
            if admitted is None:
                raise PermissionError("Account consent requires its original bot authority.")
            prompt = ("The original requester granted read access to the requested account. Continue their original "
                      "task using current shared history and the authorized tools. Original request:\n"
                      + database.security.unseal(previous.prompt).decode())
            turn = await database.admission.submit(actor, session_id, NewMessage(prompt=prompt, request_key=key),
                                                   db=db, bot_input=admitted)
            turn.request_fingerprint = fingerprint
            message = await db.scalar(select(Message).where(Message.identity == f"user:{turn.id}"))
            assert message is not None
            message.content = database.security.seal(f"Granted read access to the requested {request.provider} account.")
            result = BotAccountResolution(status="granted", turn_id=turn.id)
        record = SavedDecision(fingerprint=fingerprint, result=result, grant=ref)
        db.add(Event(session_id=session_id, turn_id=turn_id, identity=f"bot-account:{turn_id}",
                     kind="bot_account_decided", content=database.security.seal(record.model_dump_json())))
        return result

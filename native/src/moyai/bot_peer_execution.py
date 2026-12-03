"""Peer commands admit native turns under captured directional authority.

The originating human remains attributable but is not a member of the target.
The target retains its own payer, resources, model, instructions and history.
"""

from __future__ import annotations

import hashlib
from typing import TYPE_CHECKING, Any, cast

from fastapi import HTTPException
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from .bot_authority import BotExecutionAuthority, BotPeerAuthority, BotPeerSource
from .bot_contracts import BotWorkList
from .bot_execution import AUTHORITY
from .bot_execution_models import BotInputReceipt, BotSession, BotTurnAuthority
from .bot_input_ancestry import input_for_turn
from .bot_models import Bot
from .bot_peer_contracts import (
    BotPeerAvailable,
    BotPeerInput,
    BotPeerMessage,
    BotPeerMessages,
    BotPeerResult,
    BotPeerSubmitted,
)
from .bot_peer_models import BotPeerGrant
from .bot_peer_request_contracts import BotPeerRequestCommand, BotPeerRequestStatus
from .contracts import NewMessage, RunScope
from .message_sources import public_messages
from .models import Message, MessageSource, Session, Turn, User

if TYPE_CHECKING:
    from .database import Database


async def validate_source(
    database: Database, db: AsyncSession, turn: Turn, saved: BotExecutionAuthority,
    receipt: BotInputReceipt, link: BotSession,
) -> None:
    peer = saved.peer
    parent = await db.get(Turn, peer.source_turn_id) if peer else None
    binding = await db.get(BotTurnAuthority, parent.id) if parent else None
    if (
        peer is None or parent is None or binding is None or parent.actor_id != turn.actor_id
        or receipt.parent_turn_id != parent.id or link.role != "coordinator"
        or link.audience != "web" or saved.slack is not None
    ):
        raise PermissionError("A peer input requires its original source task.")
    previous = AUTHORITY.validate_json(database.security.unseal(binding.authority))
    path = previous.peer.path if previous.peer else [previous.bot_id]
    if (
        peer.source_bot_id != previous.bot_id or peer.grant not in previous.peers
        or saved.bot_id in path or peer.path != [*path, saved.bot_id]
        or len(peer.path) > 8 or len(set(peer.path)) != len(peer.path)
    ):
        raise PermissionError("Peer input cannot replace or repeat its original call path.")


async def authorize_source(
    database: Database, db: AsyncSession, actor_id: str, saved: BotExecutionAuthority, ancestors: frozenset[str],
) -> None:
    peer = saved.peer
    parent = await db.get(Turn, peer.source_turn_id, populate_existing=True) if peer else None
    if peer is None or parent is None or parent.actor_id != actor_id or parent.status in {
        "failed", "stopped", "cancelled",
    }:
        raise PermissionError("The originating bot task is no longer authorized.")
    authorized = await database.bot_execution.authorize(db, parent, peer_ancestors=ancestors)
    if authorized is None or authorized[0].bot_id != peer.source_bot_id:
        raise PermissionError("The original source bot authority is unavailable.")
    rows = await database.bot_peers.resolve(db, peer.source_bot_id, [peer.grant], audience="web")
    if rows[0].target_bot_id != saved.bot_id:
        raise PermissionError("Peer access does not name this target bot.")


class BotPeerExecution:
    def __init__(self, database: Database):
        self.database = database

    async def _source(self, db: AsyncSession, scope: RunScope) -> tuple[Bot, User]:
        if scope.bot is None or scope.bot.audience != "web" or scope.bot.slack is not None:
            raise PermissionError("Peer tools require an admitted web bot task.")
        await self.database.authorize_scope(scope, db=db)
        bot, actor = await db.get(Bot, scope.bot.bot_id), await db.get(User, scope.actor_id)
        if bot is None or actor is None:
            raise PermissionError("The source bot or original requester is unavailable.")
        # SQLAlchemy's weak identity map may release the instance checked by
        # authorize_scope. Carry its verified, immutable admission into commands.
        cast(Any, actor).product_grant = scope.product_grant
        return bot, actor

    async def _target(self, db: AsyncSession, scope: RunScope, target_id: str) -> tuple[Bot, BotPeerGrant]:
        assert scope.bot is not None
        rows = await self.database.bot_peers.resolve(
            db, scope.bot.bot_id, scope.bot.peers, audience=scope.bot.audience,
        )
        row = next((row for row in rows if row.target_bot_id == target_id), None)
        target = await db.get(Bot, target_id, populate_existing=True) if row else None
        if row is None or target is None:
            raise PermissionError("This task has no admitted access to that bot.")
        return target, row

    async def available(self, scope: RunScope) -> list[BotPeerAvailable]:
        async with self.database.sessions.begin() as db:
            await self._source(db, scope)
            assert scope.bot is not None
            grants = await self.database.bot_peers.resolve(db, scope.bot.bot_id, scope.bot.peers, audience="web")
            rows = await db.scalars(select(Bot).where(
                Bot.id.in_([grant.target_bot_id for grant in grants]),
            ).order_by(Bot.name, Bot.id))
            return [BotPeerAvailable.model_validate({
                "id": bot.id, "name": bot.name, "description": bot.description, "state": bot.state,
            }) for bot in rows]

    async def request_status(self, scope: RunScope, target_id: str) -> BotPeerRequestStatus:
        async with self.database.sessions.begin() as db:
            source, actor = await self._source(db, scope)
            await self.database.bots.require(db, actor, source.id, "configure")
            return await self.database.bot_peer_requests._status(db, source.id, target_id)

    async def request_edit(self, scope: RunScope, body: BotPeerRequestCommand) -> BotPeerRequestStatus:
        async with self.database.sessions.begin() as db:
            source, actor = await self._source(db, scope)
            result = await self.database.bot_peer_requests.edit_in(db, actor, source.id, str(body.target_bot_id), body)
            # Recheck under the source lock before committing. Request changes
            # advance its administration revision, never execution authority.
            await self._source(db, scope)
            return result

    async def sessions(
        self, scope: RunScope, target_id: str, *, before: str | None = None, limit: int = 30,
    ) -> BotWorkList:
        from .bot_work import work_in

        async with self.database.sessions.begin() as db:
            await self._source(db, scope)
            target, _ = await self._target(db, scope, target_id)
            return await work_in(db, target.id, view="all", before=before, limit=limit)

    async def send(self, scope: RunScope, call_id: str, body: BotPeerInput) -> BotPeerSubmitted:
        if not call_id:
            raise ValueError("A peer message requires its SDK tool-call identity.")
        async with self.database._admission_session(None) as db:
            source, actor = await self._source(db, scope)
            # Admission also updates this actor. Take that fence before Bot,
            # as private-peer/secret continuations do, rather than upgrading a
            # shared actor lock while another same-actor reader waits for Bot.
            await db.execute(update(User).where(User.id == actor.id).values(auth_version=User.auth_version))
            await self.database.bots._actor(db, actor, lock=True)
            source, target = await self.database.bot_peers._pair(db, source.id, str(body.target_bot_id))
            # Recheck after acquiring the administration locks.
            await self._source(db, scope)
            target, row = await self._target(db, scope, target.id)
            assert scope.bot is not None
            path = scope.bot.peer.path if scope.bot.peer else [source.id]
            if target.id in path or len(path) >= 8:
                raise HTTPException(409, "This bot call would repeat or exceed its original call path.")
            if target.state != "active":
                raise HTTPException(409, "Resume the target bot before sending it a message.")
            key = "peer:" + hashlib.sha256(f"{scope.turn_id}:{call_id}".encode()).hexdigest()
            fingerprint = self.database.security.object_id(body.model_dump_json().encode())
            previous = await db.scalar(select(BotInputReceipt).where(
                BotInputReceipt.source == "peer", BotInputReceipt.request_key == key,
                BotInputReceipt.sender_id == actor.id,
            ))
            if previous is not None:
                if (
                    previous.bot_id != target.id or previous.fingerprint != fingerprint
                    or previous.parent_turn_id != scope.turn_id
                ):
                    raise HTTPException(409, "This peer message identity already names a different input.")
                turn = await db.get(Turn, previous.turn_id) if previous.turn_id else None
                if turn is None:
                    raise PermissionError("The original peer message receipt is unavailable.")
                return BotPeerSubmitted(bot_id=target.id, session_id=turn.session_id, turn_id=turn.id, status=turn.status)
            session = await self.database.bot_execution.coordinator(db, actor, target)
            message = NewMessage(
                prompt=f'Message from bot "{source.name}", requested by {actor.display_name}:\n\n{body.message}',
                request_key=key,
            )
            admitted = await self.database.bot_execution.capture(
                db, actor, target, session, message, source="peer", fingerprint=fingerprint,
                peer=BotPeerSource(source.id, scope.turn_id, BotPeerAuthority(row.id, row.revision), [*path, target.id]),
            )
            turn = await self.database.admission.submit(actor, session.id, message, db=db, bot_input=admitted)
            # The existing message projection owns display provenance.
            saved = await db.get(MessageSource, f"user:{turn.id}")
            assert saved is not None
            saved.kind, saved.mirror = "bot", False
            saved.data = self.database.security.seal({
                "kind": "bot", "bot_id": source.id, "bot_name": source.name,
                "source_turn_id": scope.turn_id, "requester_id": actor.id,
            })
            return BotPeerSubmitted(bot_id=target.id, session_id=session.id, turn_id=turn.id, status=turn.status)

    async def result(self, scope: RunScope, target_id: str, turn_id: str) -> BotPeerResult:
        """Read only this source task's admitted input, never a later human turn."""
        async with self.database.sessions.begin() as db:
            source, _ = await self._source(db, scope)
            target, _ = await self._target(db, scope, target_id)
            receipt = await db.scalar(select(BotInputReceipt).where(
                BotInputReceipt.bot_id == target.id, BotInputReceipt.turn_id == turn_id,
                BotInputReceipt.source == "peer", BotInputReceipt.parent_turn_id == scope.turn_id,
                BotInputReceipt.sender_id == scope.actor_id,
            ))
            turn = await db.get(Turn, turn_id) if receipt else None
            if turn is None:
                raise HTTPException(404, "No peer message belongs to this source task.")
            # Follow attributed decisions only. Validate every intermediate
            # answer's committed receipt, not just the last turn's authority.
            seen: set[str] = set()
            for _ in range(100):
                if turn.id in seen:
                    raise PermissionError("The peer message's decision ancestry repeats.")
                seen.add(turn.id)
                turn, _ = await input_for_turn(db, turn.id, bot_id=target.id, sender_id=scope.actor_id)
                checked = await self.database.bot_execution.authorize(db, turn)
                if (
                    checked is None or checked[0].bot_id != target.id or checked[0].peer is None
                    or checked[0].peer.source_bot_id != source.id
                    or checked[0].peer.source_turn_id != scope.turn_id
                ):
                    raise PermissionError("The peer result lost its original source authority.")
                if turn.status != "resumed":
                    break
                following = await db.scalar(select(Turn).join(
                    BotInputReceipt, BotInputReceipt.turn_id == Turn.id,
                ).where(
                    BotInputReceipt.source.in_(("approval", "answer")), BotInputReceipt.parent_turn_id == turn.id,
                    BotInputReceipt.bot_id == target.id, BotInputReceipt.sender_id == scope.actor_id,
                    Turn.actor_id == scope.actor_id,
                    Turn.session_id == turn.session_id,
                ))
                if following is None:
                    raise PermissionError("The peer message's original continuation is unavailable.")
                turn = following
            else:
                raise HTTPException(409, "This peer task has too many continuations. Inspect its conversation.")
            if turn.status in {"queued", "starting"}:
                status = "queued"
            elif turn.status in {"running", "saving"}:
                status = "running"
            elif turn.status == "waiting":
                status = "waiting"
            elif turn.status == "completed":
                status = "completed"
            elif turn.status == "failed":
                status = "failed"
            else:
                status = "stopped"
            # Unaccepted outcomes remain private evidence, as in native handoffs.
            output = self.database.security.unseal(turn.result).decode() if (
                status == "completed" and turn.result and turn.result_accepted
            ) else ""
            return BotPeerResult.model_validate({
                "bot_id": target.id, "session_id": turn.session_id, "turn_id": turn_id,
                "status": status, "output": output[:48000], "truncated": len(output) > 48000,
            })

    async def read(
        self, scope: RunScope, target_id: str, session_id: str, *, after: int = 0, limit: int = 30,
    ) -> BotPeerMessages:
        if not 1 <= limit <= 100 or after < 0:
            raise ValueError("Choose a page size from 1 to 100 and a nonnegative message cursor.")
        async with self.database.sessions.begin() as db:
            await self._source(db, scope)
            target, _ = await self._target(db, scope, target_id)
            session = await db.get(Session, session_id)
            link = await db.get(BotSession, session_id)
            if (
                session is None or link is None or link.bot_id != target.id
                or link.audience != "web" or link.role not in {"coordinator", "child"}
                or session.surface != "bot" or session.deleted
            ):
                raise HTTPException(404, "This bot conversation is unavailable.")
            rows = list(await db.scalars(select(Message).where(
                Message.session_id == session_id, Message.id > after,
            ).order_by(Message.id).limit(limit + 1)))
            projected = await public_messages(self.database, db, rows[:limit])
            remaining, items = 48000, []
            for row in rows[:limit]:
                content = projected[row.id][0]
                text = content[:min(12000, remaining)]
                items.append(BotPeerMessage(
                    id=row.id, role=row.role, content=text, truncated=text != content, created_at=row.created_at,
                ))
                remaining -= len(text)
                if remaining == 0:
                    break
            return BotPeerMessages(
                bot_id=target.id, session_id=session_id, messages=items,
                next_after=items[-1].id if items and len(rows) > len(items) else None,
            )

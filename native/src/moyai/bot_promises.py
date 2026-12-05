"""Bot commitments: one transactional lifecycle for tools, UI and due wakes.

Promise content is board data. Its saved source is execution authority, and is
never inferred from the outcome or owed-to text.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, cast

from fastapi import HTTPException
from pydantic import TypeAdapter
from sqlalchemy import and_, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from .bot_authority import BotExecutionAuthority
from .bot_promise_contracts import (
    BotPromiseClose,
    BotPromiseCreate,
    BotPromiseList,
    BotPromiseRedate,
    BotPromiseView,
    PromiseState,
    PromiseWakeStatus,
)
from .bot_promise_models import BotPromise, BotPromiseChange, BotPromiseWake
from .bot_task_models import BotTask
from .contracts import RunScope
from .models import User, new_id, now
from .product_identity import ProductGrant

if TYPE_CHECKING:
    from .database import Database


@dataclass(frozen=True)
class PromiseAuthority:
    actor_id: str
    auth_version: int
    product_grant: ProductGrant | None
    bot: BotExecutionAuthority


AUTHORITY = TypeAdapter(PromiseAuthority)
DAY = timedelta(days=1)
EXPIRY = timedelta(days=7)
MAX_DUE = timedelta(days=365)


def due_time(value: datetime | None, at: datetime) -> datetime:
    result = value.astimezone(UTC) if value else at + timedelta(minutes=30)
    if result <= at or result > at + MAX_DUE:
        raise HTTPException(422, "Choose a future due time within one year.")
    return result


class BotPromises:
    def __init__(self, database: Database):
        self.database = database
        from .bot_promise_execution import BotPromiseExecution
        self.wakes = BotPromiseExecution(database, self)

    def authority(self, row: BotPromise) -> PromiseAuthority:
        return AUTHORITY.validate_json(self.database.security.unseal(row.authority))

    async def views(self, db: AsyncSession, actor: User, rows: list[BotPromise]) -> list[BotPromiseView]:
        from .bot_models import Bot
        tasks = {task.id: task for task in await db.scalars(select(BotTask).where(
            BotTask.id.in_([row.task_id for row in rows]),
        ))}
        access: dict[str, bool] = {}
        for bot in await db.scalars(select(Bot).where(Bot.id.in_({row.bot_id for row in rows}))):
            access[bot.id] = (await self.database.bots.permissions(db, bot, actor)).can_use
        return [BotPromiseView(
            id=row.id, bot_id=row.bot_id, task_id=row.task_id, task_key=f"TASK-{tasks[row.task_id].number}",
            task_deleted=tasks[row.task_id].deleted,
            outcome=self.database.security.unseal(row.outcome).decode(),
            owed_to=self.database.security.unseal(row.owed_to).decode(), due_at=row.due_at,
            state=cast(PromiseState, row.state), note=self.database.security.unseal(row.note).decode(),
            redates=row.redates, version=row.version,
            last_wake_status=cast(PromiseWakeStatus | None, row.last_wake_status),
            can_manage=access.get(row.bot_id, False), created_at=row.created_at, updated_at=row.updated_at,
        ) for row in rows]

    async def listing(
        self, actor: User | None, bot_id: str, *, state: PromiseState | None = "open",
        task_id: str | None = None, before: str | None = None, limit: int = 50,
        scope: RunScope | None = None,
    ) -> BotPromiseList:
        if not 1 <= limit <= 100:
            raise HTTPException(422, "Choose a bounded promise page.")
        async with self.database.sessions.begin() as db:
            actor, _, _ = await self.database.bot_tasks._access(db, actor, bot_id, scope=scope)
            query = select(BotPromise).where(BotPromise.bot_id == bot_id)
            if scope and scope.delegation_depth:
                query = query.where(BotPromise.task_id.in_(select(BotTask.id).where(
                    BotTask.claimed_session_id == scope.session_id,
                )))
            if task_id is not None:
                await self.database.bot_tasks._task(db, bot_id, task_id, scope, include_deleted=True)
                query = query.where(BotPromise.task_id == task_id)
            if before is not None:
                cursor = await db.get(BotPromise, before)
                if cursor is None or cursor.bot_id != bot_id:
                    raise HTTPException(404, "Promise cursor not found.")
                if scope and scope.delegation_depth:
                    await self.database.bot_tasks._task(db, bot_id, cursor.task_id, scope, include_deleted=True)
                query = query.where(or_(
                    BotPromise.created_at < cursor.created_at,
                    and_(BotPromise.created_at == cursor.created_at, BotPromise.id < cursor.id),
                ))
            if state is not None:
                query = query.where(BotPromise.state == state)
            rows = list(await db.scalars(query.order_by(
                BotPromise.created_at.desc(), BotPromise.id.desc(),
            ).limit(limit + 1)))
            return BotPromiseList(
                items=await self.views(db, actor, rows[:limit]),
                next_before=rows[limit - 1].id if len(rows) > limit else None,
            )

    async def mutate(
        self, actor: User | None, bot_id: str, body: BotPromiseCreate | BotPromiseRedate | BotPromiseClose, *,
        task_id: str | None = None, promise_id: str | None = None,
        scope: RunScope | None = None, input_id: str | None = None,
    ) -> BotPromiseView:
        action = "create" if isinstance(body, BotPromiseCreate) else "redate" if isinstance(body, BotPromiseRedate) else "close"
        payload = body.model_dump(mode="json")
        fingerprint = self.database.security.object_id(json.dumps({
            "action": action, "task_id": task_id, "promise_id": promise_id, "body": payload,
        }, sort_keys=True).encode())
        operation = self.database.security.object_id(json.dumps([
            f"tool:{scope.session_id}:{scope.turn_id}" if scope else "http", body.request_key,
        ]).encode())
        async with self.database.sessions.begin() as db:
            actor, bot, _ = await self.database.bot_tasks._access(
                db, actor, bot_id, write=True, scope=scope, input_id=input_id,
            )
            if scope and scope.delegation_depth:
                raise HTTPException(403, "Children cannot create, re-date or close promises.")
            # Public board edits do not create autonomous execution authority.
            # An admitted Slack root can still act under its existing source.
            if scope is None and not (await self.database.bots.permissions(db, bot, actor)).can_use:
                raise HTTPException(403, "Board access does not grant control of the bot's commitments.")
            prior = await db.scalar(select(BotPromiseChange).where(
                BotPromiseChange.bot_id == bot_id, BotPromiseChange.actor_id == actor.id,
                BotPromiseChange.operation_key == operation,
            ))
            if prior is not None:
                if prior.fingerprint != fingerprint:
                    raise HTTPException(409, "This request key belongs to a different promise change.")
                row = await db.get(BotPromise, prior.promise_id)
                if row is None or row.version != prior.version:
                    raise HTTPException(409, "The earlier change succeeded, but the promise has since changed.")
                return (await self.views(db, actor, [row]))[0]
            at = datetime.now(UTC)
            if isinstance(body, BotPromiseCreate):
                if scope is None or scope.bot is None or task_id is None or promise_id is not None:
                    raise HTTPException(403, "A new promise requires the managing bot's admitted commitment.")
                await self.database.bot_tasks._task(db, bot_id, task_id, scope)
                ceiling = PromiseAuthority(actor.id, actor.auth_version, scope.product_grant, scope.bot)
                row = BotPromise(
                    id=new_id(), bot_id=bot_id, task_id=task_id, created_by=actor.id,
                    source_turn_id=scope.turn_id, authority=self.database.security.seal(AUTHORITY.dump_json(ceiling)),
                    outcome=self.database.security.seal(body.outcome), owed_to=self.database.security.seal(body.owed_to),
                    due_at=due_time(body.due_at, at).isoformat(), note=self.database.security.seal(""),
                )
                db.add(row)
                await db.flush()
            else:
                row = await db.get(BotPromise, promise_id) if promise_id else None
                if row is None or row.bot_id != bot_id or task_id is not None:
                    raise HTTPException(404, "Promise not found.")
                if row.state != "open" or row.version != body.version:
                    raise HTTPException(409, "This promise changed or is already closed. Reload it before editing.")
                if isinstance(body, BotPromiseRedate):
                    if row.redates >= 3:
                        raise HTTPException(409, "A promise can be re-dated at most three times.")
                    row.due_at = due_time(body.due_at, at).isoformat()
                    row.redates += 1
                    row.schedule_revision += 1
                else:
                    row.state = body.state
                row.note = self.database.security.seal(body.note)
                row.version += 1
                row.sync_revision += 1
                row.updated_at = now()
            db.add(BotPromiseChange(
                bot_id=bot_id, promise_id=row.id, actor_id=actor.id, operation_key=operation,
                fingerprint=fingerprint, version=row.version, action=action,
                detail=self.database.security.seal(payload),
            ))
            await db.flush()
            return (await self.views(db, actor, [row]))[0]

    async def task_changed(self, db: AsyncSession, task: BotTask, *, source_session_id: str | None) -> None:
        """Task updates wake owed commitments; the editor gains no new authority."""
        from .bot_execution_models import BotSession
        link = await db.get(BotSession, source_session_id) if source_session_id else None
        if link and link.bot_id == task.bot_id and link.role == "coordinator":
            return
        if task.status not in {"in_review", "complete", "canceled"}:
            return
        for row in await db.scalars(select(BotPromise).where(
            BotPromise.task_id == task.id, BotPromise.state == "open",
        )):
            db.add(BotPromiseWake(
                promise_id=row.id, occurrence=f"task:{task.version}", schedule_revision=row.schedule_revision,
                reason="task_status",
            ))
            row.sync_revision += 1

    async def erase(self, db: AsyncSession, bot_id: str) -> None:
        await db.execute(update(BotPromise).where(BotPromise.bot_id == bot_id).values(
            outcome=self.database.security.seal(""), owed_to=self.database.security.seal(""),
            note=self.database.security.seal(""), authority=self.database.security.seal(""),
            state="withdrawn", sync_revision=BotPromise.sync_revision + 1,
        ))
        await db.execute(update(BotPromiseChange).where(BotPromiseChange.bot_id == bot_id).values(
            detail=self.database.security.seal({}),
        ))

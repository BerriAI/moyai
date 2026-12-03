"""Human file controls over the same Harness memory used by bot execution.

Deletion removes one saved file at its reviewed version. It does not erase
conversation context or prevent an agent from saving a new file later.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from typing import TYPE_CHECKING

from fastapi import HTTPException
from pydantic_ai_harness.memory import MemoryConflictError, MemoryOperation, MemoryOperationConflictError
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession

from .bot_authority import BotMemoryScope, bot_grants_key, bot_memory_namespace
from .bot_contracts import BotMemoryDelete, BotMemoryDeleted, BotMemoryFile, BotMemoryFiles
from .bot_models import Bot
from .models import User

if TYPE_CHECKING:
    from .database import Database
    from .stores import NativeStores


FILE_LIMIT = 200
CONTENT_LIMIT = 64_000


@dataclass
class BotMemoryLibrary:
    database: Database
    stores: NativeStores

    async def _scope(
        self, db: AsyncSession, actor: User, bot_id: str, *, deleting: bool = False,
    ) -> tuple[Bot, str, bool, BotMemoryScope]:
        bot = await self.database.bots.require(db, actor, bot_id, "use", lock=deleting)
        permissions = await self.database.bots.permissions(db, bot, actor)
        if deleting and not permissions.can_configure:
            raise HTTPException(403, "You need Can configure to delete this bot's memory files.")
        memory_scope = await self.database.bot_execution.memory_scope(db, bot_id)
        key = ""
        if memory_scope == "audience":
            references = await self.database.bot_resources.capture(db, bot_id)
            resolved = await self.database.bot_resources.resolve(db, bot_id, references, for_execution=False)
            peers = await self.database.bot_peers.capture(db, bot_id, audience="web")
            secrets = (
                await self.database.bot_secret_grants.capture(db, bot_id)
                if self.database.bot_secret_grants is not None else []
            )
            key = bot_grants_key([item.grant for item in resolved], references, peers, secrets)
        prefix = bot_memory_namespace(bot_id, "web", key, memory_scope) + "/main/"
        return bot, prefix, permissions.can_configure, memory_scope

    @staticmethod
    def _identity(prefix: str) -> str:
        return hashlib.sha256(prefix.encode()).hexdigest()

    @classmethod
    def _check_scope(cls, prefix: str, scope_id: str) -> None:
        if cls._identity(prefix) != scope_id:
            raise HTTPException(409, "The bot's memory access changed. Refresh its files.")

    @staticmethod
    def _relative(path: str, *, partial: bool = False) -> None:
        # The SDK performs store-path validation too. Reject user-supplied
        # namespace escapes here without exposing an internal absolute path.
        if (
            (not path and not partial) or path.startswith("/") or "\\" in path
            or any(part in {".", ".."} for part in path.split("/"))
            or any(ord(char) < 32 or ord(char) == 127 for char in path)
        ):
            raise HTTPException(422, "Choose a relative memory file path.")

    async def _recheck(self, actor: User, bot_id: str, prefix: str) -> bool:
        async with self.database.sessions.begin() as db:
            _, current, can_delete, _ = await self._scope(db, actor, bot_id)
        self._check_scope(current, self._identity(prefix))
        return can_delete

    async def listing(self, actor: User, bot_id: str, path_prefix: str = "") -> BotMemoryFiles:
        self._relative(path_prefix, partial=True)
        async with self.database.sessions.begin() as db:
            _, prefix, _, memory_scope = await self._scope(db, actor, bot_id)
        try:
            paths = await self.stores.memory.list_paths(prefix + path_prefix, limit=FILE_LIMIT + 1)
        except ValueError:
            raise HTTPException(422, "Choose a valid memory path prefix.") from None
        can_delete = await self._recheck(actor, bot_id, prefix)
        return BotMemoryFiles(
            scope_id=self._identity(prefix), paths=[path.removeprefix(prefix) for path in paths[:FILE_LIMIT]],
            truncated=len(paths) > FILE_LIMIT, can_delete=can_delete, memory_scope=memory_scope,
        )

    async def read(self, actor: User, bot_id: str, path: str, scope_id: str) -> BotMemoryFile:
        self._relative(path)
        async with self.database.sessions.begin() as db:
            _, prefix, _, _ = await self._scope(db, actor, bot_id)
        self._check_scope(prefix, scope_id)
        try:
            file = await self.stores.memory.read(prefix + path, max_chars=CONTENT_LIMIT)
        except ValueError:
            raise HTTPException(422, "Choose a valid memory file path.") from None
        await self._recheck(actor, bot_id, prefix)
        if file is None:
            raise HTTPException(404, "This memory file no longer exists.")
        return BotMemoryFile(
            scope_id=scope_id, path=path, content=file.content, version=file.version, truncated=file.truncated,
        )

    async def delete(self, actor: User, bot_id: str, body: BotMemoryDelete) -> BotMemoryDeleted:
        self._relative(body.path)
        async with self.database.sessions.begin() as db:
            # Follow native actor → bot lock ordering. SQLite also needs a
            # write fence before checking membership and resource authority.
            await self.database.bots._actor(db, actor, lock=True)
            await db.execute(update(User).where(User.id == actor.id).values(auth_version=User.auth_version))
            bot, prefix, _, _ = await self._scope(db, actor, bot_id, deleting=True)
            self._check_scope(prefix, body.scope_id)
            operation = MemoryOperation(
                self.database.security.object_id(f"bot-memory-delete:{bot_id}:{actor.id}:{body.request_key}".encode()),
                self.database.security.object_id(body.model_dump_json(exclude={"request_key"}).encode()),
            )
            try:
                result = await self.stores.memory.delete(
                    prefix + body.path, expected_version=body.version, operation=operation,
                )
            except (MemoryConflictError, MemoryOperationConflictError):
                raise HTTPException(409, "This memory file changed. Refresh and review it before deleting.") from None
            except ValueError:
                raise HTTPException(422, "Choose a valid memory file path.") from None
            # SDK receipts survive a native-transaction failure. Retrying the
            # same request records the result without deleting a recreated file.
            await self.database.bots._advance(db, bot, bot.revision)
            self.database.bots._change(
                db, actor, bot, "memory_delete",
                json.dumps({**body.model_dump(), "replayed": result.replayed}),
            )
            return BotMemoryDeleted(deleted=result.existed, replayed=result.replayed)

"""Bot-owned credentials in the canonical vault, through existing request handles.

The reserved ``bot:`` owner namespace cannot be a human or linked sign-in.
Ordinary and legacy credential readers reject this scope. No values enter bot
configuration, audit details, model arguments, or the metadata response.
"""

from __future__ import annotations

import hmac
import json
from typing import TYPE_CHECKING
from uuid import uuid4

from app.credentials import SaveSecret, environment_name
from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import Field, SecretStr, field_validator
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from .bot_contracts import BotInput, BotOutput
from .bot_models import Bot
from .models import User, now
from .product_secrets import SecretRoute

if TYPE_CHECKING:
    from .product_secrets import ProductSecrets


def owner(bot_id: str) -> str:
    return "bot:" + bot_id


class BotSecretKey(BotInput):
    key: str = Field(pattern=r"^[A-Z][A-Z0-9_]{0,63}$")

    @field_validator("key")
    @classmethod
    def safe_environment(cls, value: str) -> str:
        return environment_name(value)


class BotSecretCreate(BotSecretKey):
    bot_revision: int = Field(ge=1)
    request_key: str = Field(pattern=r"^[A-Za-z0-9_-]{8,80}$")
    value: SecretStr = Field(min_length=1, max_length=32768)


class BotSecretReplace(BotInput):
    bot_revision: int = Field(ge=1)
    revision: int = Field(ge=1)
    value: SecretStr = Field(min_length=1, max_length=32768)


class BotSecretRemove(BotInput):
    bot_revision: int = Field(ge=1)
    revision: int = Field(ge=1)


class BotSecretMetadata(BotOutput):
    id: str
    key: str
    revision: int
    created_at: str
    status: str


class BotSecretsInventory(BotOutput):
    bot_id: str
    revision: int
    available: bool
    items: list[BotSecretMetadata]


class BotSecretRemoved(BotOutput):
    removed: bool = True


class BotSecrets:
    def __init__(self, vault: ProductSecrets):
        self.vault = vault
        self.execution = vault.execution
        self.database = vault.runtime.database
        from .bot_secret_changes import BotSecretChanges
        self.changes = BotSecretChanges(self)

    def metadata(self, row: dict) -> BotSecretMetadata:
        return BotSecretMetadata(
            id=row["id"], key=row["label"], revision=row["revision"],
            created_at=row["created_at"], status=self.vault.credentials.status(row),
        )

    def value(self, key: str, value: SecretStr) -> str:
        # Reuse canonical validation of reserved names, value size and encoding.
        body = SaveSecret(
            provider="generic", name=key.lower(), label=key, scope="personal",
            lifetime="persistent", client_id="bot-validation",
            value=SecretStr(json.dumps({key: value.get_secret_value()})),
        )
        return self.vault.credentials.validated_value(body)

    async def listing(self, actor: User, bot_id: str) -> BotSecretsInventory:
        async with self.database.sessions.begin() as db:
            bot = await self.database.bots.require(db, actor, bot_id, "configure")
            rows = (await db.execute(text(
                f"SELECT * FROM {self.execution.table('provider_secrets')} "
                "WHERE scope='bot' AND owner_id=:owner AND revoked_at='' ORDER BY created_at,id LIMIT 201"
            ), {"owner": owner(bot.id)})).mappings().all()
            if len(rows) > 200:
                raise HTTPException(409, "This bot has too many credentials to display.")
            result = BotSecretsInventory(
                bot_id=bot.id, revision=bot.revision, available=True,
                items=[self.metadata(dict(row)) for row in rows],
            )
        async with self.database.sessions.begin() as db:
            await self.database.bots.require(db, actor, bot_id, "configure")
        return result

    async def _audit(self, db, actor: User, bot, action: str, identity: str) -> None:
        self.database.bots._change(db, actor, bot, action, json.dumps({"secret_id": identity}))
        await db.execute(text(
            f"INSERT INTO {self.execution.table('credential_audit')}"
            "(actor_id,secret_id,action,run_id,created_at) VALUES(:actor,:secret,:action,:bot,:stamp)"
        ), {"actor": actor.id, "secret": identity, "action": action, "bot": owner(bot.id), "stamp": now()})

    async def create(self, actor: User, bot_id: str, body: BotSecretCreate) -> BotSecretMetadata:
        async with self.database.sessions.begin() as db:
            await self.execution.writer(db)
            bot = await self.database.bots.require(db, actor, bot_id, "configure", lock=True)
            return await self._create_in(db, actor, bot, body)

    async def _create_in(
        self, db: AsyncSession, actor: User, bot: Bot, body: BotSecretCreate,
    ) -> BotSecretMetadata:
        """Caller owns the canonical writer and current configurer/Bot fences."""
        value = self.value(body.key, body.value)
        if bot.state == "archived":
            raise HTTPException(409, "Restore this bot before adding credentials.")
        table = self.execution.table("provider_secrets")
        saved = (await db.execute(text(
            f"SELECT * FROM {table} WHERE owner_id=:owner AND client_id=:key"
        ), {"owner": owner(bot.id), "key": body.request_key})).mappings().first()
        if saved is not None:
            if (
                saved["scope"] != "bot" or saved["revoked_at"] or saved["revision"] != 1
                or saved["label"] != body.key
                or not hmac.compare_digest(self.vault.security.decrypt(saved["encrypted"]).encode(), value.encode())
            ):
                raise HTTPException(409, "This save was already used. Reload before saving another secret.")
            return self.metadata(dict(saved))
        rows = (await db.execute(text(
            f"SELECT label FROM {table} WHERE scope='bot' AND owner_id=:owner AND revoked_at=''"
        ), {"owner": owner(bot.id)})).scalars().all()
        if body.key in rows:
            raise HTTPException(409, "This key already exists. Replace its value instead.")
        if len(rows) >= 200:
            raise HTTPException(409, "A bot can hold at most 200 secrets.")
        await self.database.bots._advance(db, bot, body.bot_revision)
        identity = uuid4().hex
        await db.execute(text(
            f"INSERT INTO {table}(id,provider,label,scope,owner_id,encrypted,created_at,client_id,name) "
            "VALUES(:id,'generic',:label,'bot',:owner,:encrypted,:stamp,:key,:name)"
        ), {"id": identity, "label": body.key, "owner": owner(bot.id),
            "encrypted": self.vault.security.encrypt(value), "stamp": now(),
            "key": body.request_key, "name": body.key.lower()})
        await self._audit(db, actor, bot, "secret_created", identity)
        saved = await self.execution.secret(db, identity)
        assert saved is not None
        return self.metadata(saved)

    async def change(
        self, actor: User, bot_id: str, identity: str, body: BotSecretReplace | BotSecretRemove,
    ) -> BotSecretMetadata | BotSecretRemoved:
        async with self.database.sessions.begin() as db:
            await self.execution.writer(db)
            bot = await self.database.bots.require(db, actor, bot_id, "configure", lock=True)
            return await self._change_in(db, actor, bot, identity, body)

    async def _change_in(
        self, db: AsyncSession, actor: User, bot: Bot, identity: str, body: BotSecretReplace | BotSecretRemove,
    ) -> BotSecretMetadata | BotSecretRemoved:
        """The same mutation serves settings and an atomic chat decision."""
        saved = await self.execution.secret(db, identity)
        if saved is None or saved["scope"] != "bot" or saved["owner_id"] != owner(bot.id) or saved["revoked_at"]:
            raise HTTPException(404, "Bot secret not found.")
        if saved["revision"] != body.revision:
            raise HTTPException(409, "This secret changed. Reload before changing it.")
        await self.database.bots._advance(db, bot, body.bot_revision)
        removing = isinstance(body, BotSecretRemove)
        encrypted = (
            self.vault.security.encrypt(self.value(saved["label"], body.value))
            if isinstance(body, BotSecretReplace) else ""
        )
        await db.execute(text(
            f"UPDATE {self.execution.table('provider_secrets')} "
            "SET encrypted=:encrypted,revoked_at=:revoked,invalid_reason='',revision=revision+1 WHERE id=:id"
        ), {"encrypted": encrypted, "revoked": now() if removing else "", "id": identity})
        await self._audit(db, actor, bot, "secret_removed" if removing else "secret_replaced", identity)
        if removing:
            return BotSecretRemoved()
        saved = await self.execution.secret(db, identity)
        assert saved is not None
        return self.metadata(saved)


def routes(runtime, actor) -> APIRouter:
    router = APIRouter(route_class=SecretRoute)

    def service() -> BotSecrets:
        if runtime.product_secrets is None:
            raise HTTPException(409, "Bot secrets require the product credential broker.")
        return runtime.product_secrets.bot_secrets

    @router.get("/api/bots/{bot_id}/secrets", operation_id="listBotSecrets")
    async def listing(bot_id: str, response: Response, user: User = Depends(actor)) -> BotSecretsInventory:
        response.headers["Cache-Control"] = "no-store"
        if runtime.product_secrets is None:
            async with runtime.database.sessions.begin() as db:
                bot = await runtime.database.bots.require(db, user, bot_id, "configure")
                return BotSecretsInventory(bot_id=bot.id, revision=bot.revision, available=False, items=[])
        return await service().listing(user, bot_id)

    @router.post("/api/bots/{bot_id}/secrets", operation_id="createBotSecret")
    async def create(
        bot_id: str, body: BotSecretCreate, response: Response, user: User = Depends(actor),
    ) -> BotSecretMetadata:
        response.headers["Cache-Control"] = "no-store"
        return await service().create(user, bot_id, body)

    @router.put("/api/bots/{bot_id}/secrets/{identity}", operation_id="replaceBotSecret")
    async def replace(
        bot_id: str, identity: str, body: BotSecretReplace, response: Response, user: User = Depends(actor),
    ) -> BotSecretMetadata:
        response.headers["Cache-Control"] = "no-store"
        result = await service().change(user, bot_id, identity, body)
        assert isinstance(result, BotSecretMetadata)
        return result

    @router.post("/api/bots/{bot_id}/secrets/{identity}/remove", operation_id="removeBotSecret")
    async def remove(
        bot_id: str, identity: str, body: BotSecretRemove, response: Response, user: User = Depends(actor),
    ) -> BotSecretRemoved:
        response.headers["Cache-Control"] = "no-store"
        result = await service().change(user, bot_id, identity, body)
        assert isinstance(result, BotSecretRemoved)
        return result

    return router

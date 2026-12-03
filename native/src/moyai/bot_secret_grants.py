"""Personal-secret references over the existing canonical credential broker.

The giver owns the secret; Can configure is neither necessary nor sufficient.
Admission captures references once. Broker execution resolves only that ceiling
against the live giver and canonical secret. Values never enter this module.
"""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Literal

from fastapi import HTTPException
from pydantic import Field
from sqlalchemy import func, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from .bot_authority import BotSecretAuthority
from .bot_contracts import BotInput, BotOutput
from .bot_models import Bot
from .bot_resource_models import BotSecretGrant
from .models import User, now
from .product_identity import ProductGrant

if TYPE_CHECKING:
    from .product_secrets import ProductSecrets


MAX_GRANTS = 200


class BotSecretGrantAdd(BotInput):
    bot_revision: int = Field(ge=1)
    secret_id: str = Field(min_length=1, max_length=36)
    secret_revision: int = Field(ge=1)
    acknowledge_access: bool
    slack_allowed: bool = False


class BotSecretGrantRevoke(BotInput):
    revision: int = Field(ge=1)


class BotSecretAccess(BotOutput):
    id: str
    bot_id: str
    label: str
    giver_id: str
    revision: int
    status: Literal["available", "unavailable", "revoked"]
    slack_allowed: bool
    can_revoke: bool


class BotSecretAccessPage(BotOutput):
    items: list[BotSecretAccess]
    next_cursor: str | None


class BotSecretGrants:
    def __init__(self, vault: ProductSecrets):
        self.vault, self.execution = vault, vault.execution
        self.database = vault.runtime.database
        from .bot_secret_requests import BotSecretRequests
        self.requests = BotSecretRequests(self)

    async def _metadata(self, db: AsyncSession, identity: str) -> dict | None:
        # Deliberately do not even select the encrypted value. Materialization
        # remains exclusively in ProductCredentialExecution.
        row = (await db.execute(text(
            f"SELECT id,owner_id,scope,lifetime,root_id,provider,name,format,env_var,label,revision,"
            f"revoked_at,invalid_reason,expires_at FROM {self.execution.table('provider_secrets')} WHERE id=:id"
        ), {"id": identity})).mappings().first()
        return dict(row) if row is not None else None

    def _fingerprint(self, secret: dict) -> str:
        # Rotation follows this logical key; changing its identity or policy
        # needs a new grant. Existing execution handles still pin value revisions.
        identity = {key: secret[key] for key in (
            "id", "owner_id", "scope", "lifetime", "root_id", "provider", "name", "format", "env_var",
        )}
        return self.database.security.object_id(json.dumps(identity, sort_keys=True).encode())

    def _eligible(self, secret: dict) -> bool:
        return (
            secret["scope"] == "personal" and secret["lifetime"] == "persistent"
            and secret["provider"] == "generic" and secret["name"] != "slack-personal"
            and secret["format"] in {"env", "file"}
            and self.vault.credentials.status(secret) == "active"
        )

    async def _source(self, db: AsyncSession, row: BotSecretGrant) -> dict:
        giver = await db.get(User, row.giver_id, populate_existing=True)
        if giver is None or not giver.enabled or giver.auth_version != row.giver_auth_version:
            raise PermissionError("The secret giver's access changed.")
        if not self.database.product_authority_enabled:
            raise PermissionError("The original secret broker authority is unavailable.")
        principal = await self.execution.identity.authorize_admission(
            db, ProductGrant(row.giver_id, row.giver_product_version),
        )
        if not principal.individual:
            raise PermissionError("The secret giver is no longer an individual account.")
        secret = await self._metadata(db, row.secret_id)
        if (
            secret is None or not self._eligible(secret) or self._fingerprint(secret) != row.source_fingerprint
            or secret["owner_id"] != row.secret_owner_id
            or not await self.execution.equivalent(db, secret["owner_id"], row.giver_id)
        ):
            raise PermissionError("The personal secret's identity or access changed. Review and grant it again.")
        return secret

    async def capture(self, db: AsyncSession, bot_id: str, *, audience: str = "web") -> list[BotSecretAuthority]:
        rows = list(await db.scalars(select(BotSecretGrant).where(
            BotSecretGrant.bot_id == bot_id, BotSecretGrant.revoked.is_(False),
        ).order_by(BotSecretGrant.id).limit(MAX_GRANTS + 1)))
        if len(rows) > MAX_GRANTS:
            raise PermissionError("The bot has too many personal-secret grants.")
        result = []
        for row in rows:
            if audience != "web" and not row.slack_allowed:
                continue
            try:
                await self._source(db, row)
            except PermissionError:
                continue
            except HTTPException as error:
                if error.status_code not in {401, 403, 404}:
                    raise
                continue
            result.append(BotSecretAuthority(row.id, row.revision))
        return result

    async def resolve(
        self, db: AsyncSession, bot_id: str, references: list[BotSecretAuthority], *, audience: str = "web",
    ) -> set[str]:
        """Revalidate the captured ceiling; regrant cannot revive an old input."""
        if len(references) > MAX_GRANTS or len({item.id for item in references}) != len(references):
            raise PermissionError("Invalid personal-secret authority.")
        result = set()
        for reference in references:
            row = await db.get(BotSecretGrant, reference.id, populate_existing=True)
            if row is None or row.bot_id != bot_id or row.revoked or row.revision != reference.revision:
                raise PermissionError("Bot secret access was revoked or replaced.")
            if audience != "web" and not row.slack_allowed:
                raise PermissionError("This secret was not granted to Slack conversations.")
            await self._source(db, row)
            result.add(row.secret_id)
        return result

    async def _view(self, db: AsyncSession, row: BotSecretGrant, actor: User, *, can_share: bool) -> BotSecretAccess:
        status: Literal["available", "unavailable", "revoked"] = "revoked" if row.revoked else "available"
        if not row.revoked:
            try:
                await self._source(db, row)
            except PermissionError:
                status = "unavailable"
            except HTTPException as error:
                if error.status_code not in {401, 403, 404}:
                    raise
                status = "unavailable"
        return BotSecretAccess(
            id=row.id, bot_id=row.bot_id, label=row.label, giver_id=row.giver_id, revision=row.revision,
            status=status, slack_allowed=row.slack_allowed,
            can_revoke=not row.revoked and (can_share or actor.id == row.giver_id),
        )

    async def list(self, actor: User, bot_id: str) -> list[BotSecretAccess]:
        async with self.database.sessions.begin() as db:
            bot = await self.database.bots.require(db, actor, bot_id, "share")
            permissions = await self.database.bots.permissions(db, bot, actor)
            rows = await db.scalars(select(BotSecretGrant).where(
                BotSecretGrant.bot_id == bot.id, BotSecretGrant.revoked.is_(False),
            ).order_by(BotSecretGrant.id).limit(MAX_GRANTS))
            return [await self._view(db, row, actor, can_share=permissions.can_share) for row in rows]

    async def given(self, actor: User, *, after: str | None = None, limit: int = 50) -> BotSecretAccessPage:
        """A giver can take back their grant after losing all bot membership."""
        size = min(100, max(1, limit))
        async with self.database.sessions.begin() as db:
            await self.database.bots._actor(db, actor)
            query = select(BotSecretGrant).where(
                BotSecretGrant.giver_id == actor.id, BotSecretGrant.revoked.is_(False),
            )
            if after is not None:
                query = query.where(BotSecretGrant.id > after)
            rows = list(await db.scalars(query.order_by(BotSecretGrant.id).limit(size + 1)))
            return BotSecretAccessPage(
                items=[await self._view(db, row, actor, can_share=False) for row in rows[:size]],
                next_cursor=rows[size - 1].id if len(rows) > size else None,
            )

    async def add(self, actor: User, bot_id: str, body: BotSecretGrantAdd) -> BotSecretAccess:
        """Explicit giver consent; the automatic private path is separate."""
        async with self.database.sessions.begin() as db:
            await self.execution.writer(db)
            bots = self.database.bots
            bot = await bots.require(db, actor, bot_id, lock=True)
            return await self._give_in(db, actor, bot, body, policy="explicit-giver-v1")

    async def _give_in(
        self, db: AsyncSession, actor: User, bot: Bot, body: BotSecretGrantAdd, *,
        policy: Literal["explicit-giver-v1", "private-creator-v1"], previous_revision: int | None = None,
    ) -> BotSecretAccess:
        """Domain application after caller owns writer/actor/bot fences.

        Request application also owns its exact consent or private-audience proof,
        source lifecycle and fresh admission transaction. Public settings use add.
        """
        bots = self.database.bots
        if bot.state not in {"active", "paused"}:
            raise HTTPException(409, "Restore this bot before granting a secret.")
        if policy == "explicit-giver-v1" and not body.acknowledge_access:
            raise HTTPException(409, "Confirm that people using this bot can ask it to use your secret.")
        grant = getattr(actor, "product_grant", None)
        principal = await self.execution.identity.authorize_admission(db, grant)
        if principal.id != actor.id or not principal.individual:
            raise HTTPException(403, "Sign in individually to grant your own secret.")
        secret = await self._metadata(db, body.secret_id)
        if (
            secret is None or not self._eligible(secret)
            or not await self.execution.equivalent(db, secret["owner_id"], actor.id)
        ):
            raise HTTPException(404, "Grant an eligible personal secret that you own.")
        if secret["revision"] != body.secret_revision:
            raise HTTPException(409, "The secret changed. Review its current revision.")
        row = await db.scalar(select(BotSecretGrant).where(
            BotSecretGrant.bot_id == bot.id, BotSecretGrant.secret_id == body.secret_id,
        ))
        if previous_revision is None:
            if row is not None and not row.revoked:
                raise HTTPException(409, "Remove the existing grant before replacing it.")
        elif (row.revision if row else 0) != previous_revision:
            raise HTTPException(409, "The previous grant changed. Review the current request.")
        preserve_slack = bool(row and not row.revoked and row.giver_id == actor.id
                              and row.source_fingerprint == self._fingerprint(secret) and row.slack_allowed)
        count = await db.scalar(select(func.count()).select_from(BotSecretGrant).where(
            BotSecretGrant.bot_id == bot.id, BotSecretGrant.revoked.is_(False),
        ))
        if (row is None or row.revoked) and (count or 0) >= MAX_GRANTS:
            raise HTTPException(409, "This bot has reached its personal-secret grant limit.")
        await bots._advance(db, bot, body.bot_revision, authority=True)
        if row is None:
            row = BotSecretGrant(bot_id=bot.id, secret_id=body.secret_id)
            db.add(row)
        else:
            row.revision += 1
        row.secret_revision, row.secret_owner_id = secret["revision"], secret["owner_id"]
        row.source_fingerprint = self._fingerprint(secret)
        row.giver_id, row.giver_auth_version = actor.id, actor.auth_version
        row.giver_product_version = principal.authority_version
        row.label, row.slack_allowed = secret["label"], body.slack_allowed or preserve_slack
        row.revoked, row.updated_at = False, now()
        await db.flush()
        await self._audit(db, actor, bot, row, "grant_secret", policy)
        return await self._view(db, row, actor, can_share=False)

    async def revoke(
        self, actor: User, bot_id: str, grant_id: str, body: BotSecretGrantRevoke,
    ) -> BotSecretAccess:
        async with self.database.sessions.begin() as db:
            await self.execution.writer(db)
            bots = self.database.bots
            await bots._actor(db, actor, lock=True)
            bot = await db.scalar(select(Bot).where(Bot.id == bot_id).with_for_update())
            row = await db.get(BotSecretGrant, grant_id)
            if bot is None or row is None or row.bot_id != bot.id:
                raise HTTPException(404, "Bot secret grant not found.")
            permissions = await bots.permissions(db, bot, actor)
            if actor.id != row.giver_id and not permissions.can_share:
                raise HTTPException(404, "Bot secret grant not found.")
            if row.revoked or row.revision != body.revision:
                raise HTTPException(409, "This grant changed. Review its current revision.")
            await bots._advance(db, bot, bot.revision, authority=True)
            row.revoked, row.revision, row.updated_at = True, row.revision + 1, now()
            await self._audit(db, actor, bot, row, "revoke_secret")
            return await self._view(db, row, actor, can_share=permissions.can_share)

    async def _audit(
        self, db: AsyncSession, actor: User, bot: Bot, row: BotSecretGrant, action: str,
        policy: Literal["explicit-giver-v1", "private-creator-v1"] | None = None,
    ) -> None:
        self.database.bots._change(db, actor, bot, action, json.dumps({
            "grant_id": row.id, "revision": row.revision, "secret_id": row.secret_id,
            "secret_revision": row.secret_revision, "slack_allowed": row.slack_allowed,
            **({"policy": policy} if policy else {}),
        }))
        await db.execute(text(
            f"INSERT INTO {self.execution.table('credential_audit')}"
            "(actor_id,secret_id,action,run_id,created_at) VALUES(:actor,:secret,:action,:bot,:stamp)"
        ), {"actor": actor.id, "secret": row.secret_id, "action": action, "bot": "bot:" + bot.id, "stamp": now()})

"""Bot-owned connection grants, resolved against their giver's live authority.

This module narrows the existing connection resolver; it never impersonates the
giver as a message sender, copies credentials, or expands a provider alias.
"""

from __future__ import annotations

import json
from dataclasses import asdict, dataclass, replace
from typing import TYPE_CHECKING, Literal

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from .bot_authority import BotConnectionAuthority
from .bot_contracts import (
    BotConnectionAccess,
    BotConnectionAdd,
    BotConnectionRemoved,
    BotConnectionRevoke,
    BotConnections,
)
from .bot_models import Bot
from .bot_resource_models import BotConnectionGrant
from .connection_policy import ConnectionPolicy
from .contracts import Grant
from .models import Connection, User, now
from .product_identity import ProductGrant

if TYPE_CHECKING:
    from .database import Database


@dataclass(frozen=True)
class ResolvedBotConnection:
    authority: BotConnectionAuthority
    giver_id: str
    grant: Grant


class BotResources:
    def __init__(self, database: Database):
        self.database = database

    def _fingerprint(self, grant: Grant) -> str:
        return self.database.security.object_id(json.dumps(asdict(grant), sort_keys=True).encode())

    async def _source(self, db: AsyncSession, row: BotConnectionGrant) -> Grant:
        giver = await db.get(User, row.giver_id, populate_existing=True)
        if giver is None or not giver.enabled or giver.auth_version != row.giver_auth_version:
            raise PermissionError("The connection giver's access changed.")
        if self.database.product_authority_enabled:
            if row.giver_product_version is None:
                raise PermissionError("The connection has no admitted product authority.")
            principal = await self.database._identity().authorize_admission(
                db, ProductGrant(row.giver_id, row.giver_product_version),
            )
            if not principal.individual:
                raise PermissionError("The connection giver is no longer an individual account.")
        elif row.giver_product_version is not None:
            raise PermissionError("The connection's original authority is unavailable.")
        # Callers can reuse an activity transaction. Refresh native records
        # before the existing resolver reads its identity map; canonical grants
        # are already queried through the caller's SQL transaction.
        await db.get(Connection, row.connection_id, populate_existing=True)
        sources = await self.database.resolve_grants(db, row.giver_id, [row.connection_id])
        if len(sources) != 1 or sources[0].id != row.connection_id:
            raise PermissionError("An exact connected account is required.")
        source = sources[0]
        if source.revision != row.connection_revision or self._fingerprint(source) != row.source_fingerprint:
            raise PermissionError("The connected account changed. Grant its current access again.")
        return source

    @staticmethod
    def _narrow(row: BotConnectionGrant, source: Grant) -> Grant:
        policy = ConnectionPolicy.model_validate(source.policy)
        tools = json.loads(row.allowed_tools) if row.allowed_tools is not None else policy.allowed_tools
        # Stored limits are only restrictions. The source fingerprint is also
        # checked before this function; a changed upstream policy needs regrant.
        if tools is not None and policy.allowed_tools is not None:
            tools = [name for name in tools if name in policy.allowed_tools]
        policy = policy.model_copy(update={
            "allowed_tools": tools, "require_approval": policy.require_approval or row.require_approval,
        })
        # A Slack account grant supplies knowledge, not a second sender
        # identity. Bot messages use the per-bot outbox and destination policy.
        # Re-resolving also fences historical writable grants at dispatch.
        return replace(source, read_only=source.read_only or row.read_only or source.kind == "slack", policy=policy.model_dump())

    async def resolve(
        self, db: AsyncSession, bot_id: str, references: list[BotConnectionAuthority], *, audience: str = "web",
        for_execution: bool = True,
    ) -> list[ResolvedBotConnection]:
        """Return only captured grants; regranting never revives an old receipt."""
        bot = await db.get(Bot, bot_id, populate_existing=True)
        if bot is None or (for_execution and bot.state != "active"):
            raise PermissionError("The bot is not active.")
        if len({item.id for item in references}) != len(references):
            raise PermissionError("Duplicate bot connection authority.")
        result = []
        for reference in references:
            row = await db.get(BotConnectionGrant, reference.id, populate_existing=True)
            if row is None or row.bot_id != bot_id or row.revoked or row.revision != reference.revision:
                raise PermissionError("Bot connection access was revoked or replaced.")
            if audience != "web" and row.slack_allowed is not True:
                raise PermissionError("This bot connection was not granted to Slack conversations.")
            source = await self._source(db, row)
            result.append(ResolvedBotConnection(reference, row.giver_id, self._narrow(row, source)))
        return result

    async def capture(self, db: AsyncSession, bot_id: str, *, audience: str = "web") -> list[BotConnectionAuthority]:
        """Capture currently usable grants for new work; old receipts stay strict."""
        rows = await db.scalars(select(BotConnectionGrant).where(
            BotConnectionGrant.bot_id == bot_id, BotConnectionGrant.revoked.is_(False),
        ).order_by(BotConnectionGrant.id))
        result = []
        for row in rows:
            if audience != "web" and row.slack_allowed is not True:
                continue
            try:
                await self._source(db, row)
            except PermissionError:
                continue
            except HTTPException as error:
                if error.status_code not in {401, 403, 404}:
                    raise
                continue
            result.append(BotConnectionAuthority(row.id, row.revision))
        return result

    async def _view(self, db: AsyncSession, row: BotConnectionGrant, *, can_manage: bool, actor_id: str) -> BotConnectionAccess:
        status = "revoked" if row.revoked else "available"
        if not row.revoked:
            try:
                await self._source(db, row)
            except PermissionError:
                status = "unavailable"
            except HTTPException as error:
                if error.status_code not in {401, 403, 404}:
                    raise
                status = "unavailable"
        giver = await db.get(User, row.giver_id)
        bot = await db.get(Bot, row.bot_id)
        return BotConnectionAccess(
            id=row.id, bot_id=row.bot_id,
            bot_name=bot.name if bot and bot.state not in {"deleting", "deleted"} else "Former bot",
            connection_id=row.connection_id, name=row.name, kind=row.kind,
            giver_id=row.giver_id, giver_name=giver.display_name if giver else "Former member",
            read_only=row.read_only or row.kind == "slack", require_approval=row.require_approval,
            slack_allowed=row.slack_allowed is True,
            allowed_tools=json.loads(row.allowed_tools) if row.allowed_tools is not None else None,
            revision=row.revision, status=status, can_revoke=not row.revoked and (can_manage or actor_id == row.giver_id),
            created_at=row.created_at, updated_at=row.updated_at,
        )

    async def list(self, actor: User, bot_id: str) -> BotConnections:
        async with self.database.sessions.begin() as db:
            bot = await self.database.bots.require(db, actor, bot_id)
            permissions = await self.database.bots.permissions(db, bot, actor)
            can_manage = permissions.can_configure or permissions.can_share
            query = select(BotConnectionGrant).where(BotConnectionGrant.bot_id == bot.id)
            if not can_manage:
                query = query.where(BotConnectionGrant.giver_id == actor.id)
            rows = await db.scalars(query.order_by(BotConnectionGrant.created_at, BotConnectionGrant.id))
            items = [await self._view(db, row, can_manage=can_manage, actor_id=actor.id) for row in rows]
            return BotConnections(
                bot_id=bot.id, revision=bot.revision,
                can_add=permissions.can_configure and bot.state != "archived", items=items,
            )

    async def given(self, actor: User) -> list[BotConnectionAccess]:
        """Givers can find and revoke their grants even after losing bot access."""
        async with self.database.sessions.begin() as db:
            await self.database.bots._actor(db, actor)
            rows = await db.scalars(select(BotConnectionGrant).where(
                BotConnectionGrant.giver_id == actor.id, BotConnectionGrant.revoked.is_(False),
            ).order_by(BotConnectionGrant.created_at, BotConnectionGrant.id))
            return [await self._view(db, row, can_manage=False, actor_id=actor.id) for row in rows]

    async def add(self, actor: User, bot_id: str, body: BotConnectionAdd) -> BotConnectionAccess:
        async with self.database.sessions.begin() as db:
            bots = self.database.bots
            bot = await bots.require(db, actor, bot_id, "configure", lock=True)
            return await self._give_in(db, actor, bot, body)

    async def owned_source(self, db: AsyncSession, actor_id: str, identity: str) -> Grant:
        """Personal consent is narrower than being able to use a shared account."""
        native = await db.scalar(select(Connection).where(Connection.id == identity).with_for_update(read=True)
                                 .execution_options(populate_existing=True))
        sources = await self.database.resolve_grants(db, actor_id, [identity])
        if len(sources) != 1 or sources[0].id != identity:
            raise HTTPException(404, "Choose one exact connected account that you own.")
        source = sources[0]
        owner = (source.policy.get("product") or {}).get("personal_owner")
        if native is not None:
            owned = native.owner_id == actor_id and not native.shared
        else:
            actor = await db.get(User, actor_id)
            owned = (
                actor is not None and isinstance(owner, str) and bool(owner)
                and await self.database.same_person(db, actor, owner)
            )
        if not owned:
            raise HTTPException(404, "Choose one exact connected account that you own.")
        return source

    async def _give_in(
        self, db: AsyncSession, actor: User, bot: Bot, body: BotConnectionAdd, *,
        consent: Literal["explicit-giver-v1", "private-creator-v1"] | None = None,
    ) -> BotConnectionAccess:
        """Canonical grant mutation inside the caller's actor/bot/source fences.

        Chat consent callers additionally prove original requester and audience.
        This transaction never replaces an active grant or changes a source account.
        """
        bots = self.database.bots
        if bot.state == "archived":
            raise HTTPException(409, "Unarchive this bot before adding access.")
        if not body.acknowledge_access and consent != "private-creator-v1":
            raise HTTPException(409, "Confirm that people using this bot can ask it to use this connection.")
        if consent is not None:
            source = await self.owned_source(db, actor.id, body.connection_id)
        else:
            await db.scalar(select(Connection).where(Connection.id == body.connection_id).with_for_update(read=True)
                            .execution_options(populate_existing=True))
            sources = await self.database.resolve_grants(db, actor.id, [body.connection_id])
            if len(sources) != 1 or sources[0].id != body.connection_id:
                raise HTTPException(422, "Choose one exact connected account, not a provider name.")
            source = sources[0]
        if source.revision != body.connection_revision:
            raise HTTPException(409, "The connection changed. Refresh and review its current access.")
        if consent is not None:
            if consent == "private-creator-v1" and bot.owner_id != actor.id:
                raise HTTPException(403, "Private consent requires the bot's creator.")
        elif not (await bots.permissions(db, bot, actor)).can_configure:
            raise HTTPException(403, "You do not have permission to configure this bot.")
        policy = self.validate_access(source, body)
        row = await db.scalar(select(BotConnectionGrant).where(
            BotConnectionGrant.bot_id == bot.id, BotConnectionGrant.connection_id == source.id,
        ))
        if row is not None and not row.revoked:
            raise HTTPException(409, "This account is already granted. Remove its existing grant before replacing it.")
        native = await db.get(Connection, source.id)
        await bots._advance(db, bot, body.revision, authority=True)
        if row is None:
            row = BotConnectionGrant(bot_id=bot.id, connection_id=source.id)
            db.add(row)
        else:
            row.revision += 1
        reference = policy.product or {}
        repository = reference.get("repository_id")
        row.name = native.name if native else (
            f"{source.kind.title()} · Repository {repository}" if repository else source.kind.title()
        )
        product = getattr(actor, "product_grant", None)
        row.giver_id, row.giver_auth_version = actor.id, actor.auth_version
        row.giver_product_version = product.authority_version if isinstance(product, ProductGrant) else None
        row.connection_revision, row.source_fingerprint = source.revision, self._fingerprint(source)
        row.kind, row.read_only = source.kind, body.read_only
        row.require_approval = body.require_approval
        row.slack_allowed = body.slack_allowed
        # Capture existing limits too, so the UI displays the effective grant.
        tools = body.allowed_tools if body.allowed_tools is not None else policy.allowed_tools
        row.allowed_tools = json.dumps(tools) if tools is not None else None
        row.revoked, row.updated_at = False, now()
        await db.flush()
        bots._change(db, actor, bot, "grant_connection", json.dumps({
            **body.model_dump(), "consent_policy": consent or "settings-v1",
        }))
        return await self._view(db, row, can_manage=False, actor_id=actor.id)

    @staticmethod
    def validate_access(source: Grant, body: BotConnectionAdd) -> ConnectionPolicy:
        policy = ConnectionPolicy.model_validate(source.policy)
        if source.kind == "slack" and not body.read_only:
            raise HTTPException(422, "Slack account grants provide reads. Connect the bot's own Slack app to send messages.")
        if (source.read_only and not body.read_only) or (policy.require_approval and not body.require_approval):
            raise HTTPException(422, "Bot access cannot relax the connection's existing restrictions.")
        if body.allowed_tools is not None and any(not policy.allows(name) for name in body.allowed_tools):
            raise HTTPException(422, "Choose only tools already permitted by the connection.")
        return policy

    async def revoke(
        self, actor: User, bot_id: str, grant_id: str, body: BotConnectionRevoke,
    ) -> BotConnectionRemoved:
        async with self.database.sessions.begin() as db:
            bots = self.database.bots
            await bots._actor(db, actor, lock=True)
            bot = await db.scalar(select(Bot).where(Bot.id == bot_id).with_for_update())
            return await self._revoke_in(db, actor, bot, grant_id, body)

    async def _revoke_in(
        self, db: AsyncSession, actor: User, bot: Bot | None, grant_id: str, body: BotConnectionRevoke,
    ) -> BotConnectionRemoved:
        """Canonical revocation; a giver never needs continuing bot membership."""
        bots = self.database.bots
        row = await db.get(BotConnectionGrant, grant_id)
        if bot is None or row is None or row.bot_id != bot.id:
            raise HTTPException(404, "Bot connection not found.")
        permissions = await bots.permissions(db, bot, actor)
        if row.giver_id != actor.id and not (permissions.can_share or permissions.can_configure):
            raise HTTPException(404, "Bot connection not found.")
        if row.revision != body.revision or row.revoked:
            raise HTTPException(409, "This grant changed. Refresh it before removing access.")
        await bots._advance(db, bot, bot.revision, authority=True)
        row.revoked, row.revision, row.updated_at = True, row.revision + 1, now()
        bots._change(db, actor, bot, "revoke_connection", json.dumps({"grant_id": row.id, "revision": row.revision}))
        return BotConnectionRemoved(id=row.id, revision=row.revision)

"""Bot administration owns ACLs and revisions; transports never invent them."""

from __future__ import annotations

from typing import TYPE_CHECKING

from fastapi import HTTPException
from sqlalchemy import delete, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from .bot_contracts import (
    BotAutomationPolicyEdit,
    BotAutomationPolicyView,
    BotControl,
    BotCreate,
    BotEdit,
    BotMember,
    BotMemberEdit,
    BotMemberRemove,
    BotModels,
    BotModelsEdit,
    BotPermission,
    BotPermissions,
    BotSettings,
    BotSharing,
    BotState,
    BotSummary,
)
from .bot_execution_models import BotModelDefaults, BotRuntimeState
from .bot_models import (
    Bot,
    BotAutomationPolicy,
    BotChange,
    BotMembership,
    BotSharedCoordinator,
    BotSharedMemory,
)
from .models import User, new_id, now

if TYPE_CHECKING:
    from .database import Database


class Bots:
    def __init__(self, database: Database):
        self.database = database

    async def _actor(self, db: AsyncSession, actor: User, *, lock: bool = False) -> None:
        from .private_instructions import individual

        expected_auth = actor.auth_version
        grant = await self.database._actor_product_grant(db, actor)
        if not await individual(self.database, db, actor, grant=grant):
            raise HTTPException(403, "Bots require an individual sign-in.")
        query = select(User).where(User.id == actor.id).execution_options(populate_existing=True)
        # Fence identity updates while allowing FK key-share checks from native
        # session writers. An exclusive User lock can deadlock against Stop's
        # session lock when configuration changes also retire that session.
        current = await db.scalar(query.with_for_update(read=True) if lock else query)
        if current is None or not current.enabled or current.auth_version != expected_auth:
            raise HTTPException(401, "Your access changed. Sign in again.")

    async def permissions(self, db: AsyncSession, bot: Bot, actor: User) -> BotPermissions:
        if bot.state in {"deleting", "deleted"}:
            return BotPermissions()
        if bot.owner_id == actor.id:
            return BotPermissions(can_use=True, can_configure=True, can_share=True)
        member = await db.get(BotMembership, (bot.id, actor.id), populate_existing=True)
        return BotPermissions(
            can_use=member.can_use, can_configure=member.can_configure, can_share=member.can_share,
        ) if member else BotPermissions()

    async def require(
        self, db: AsyncSession, actor: User, bot_id: str, permission: BotPermission | None = None,
        *, lock: bool = False,
    ) -> Bot:
        await self._actor(db, actor, lock=lock)
        query = select(Bot).where(Bot.id == bot_id).execution_options(populate_existing=True)
        bot = await db.scalar(query.with_for_update() if lock else query)
        if bot is None or bot.state in {"deleting", "deleted"}:
            raise HTTPException(404, "Bot not found.")
        permissions = await self.permissions(db, bot, actor)
        if not any(permissions.model_dump().values()):
            raise HTTPException(404, "Bot not found.")
        if permission is not None and not getattr(permissions, f"can_{permission}"):
            raise HTTPException(403, f"You do not have permission to {permission} this bot.")
        return bot

    async def _summary(self, db: AsyncSession, actor: User, bot: Bot) -> BotSummary:
        shared = bool(await db.scalar(select(BotMembership.user_id).where(
            BotMembership.bot_id == bot.id,
        ).limit(1)))
        return BotSummary(
            id=bot.id, owner_id=bot.owner_id, name=bot.name, description=bot.description, avatar=bot.avatar,
            state=bot.state, revision=bot.revision, permissions=await self.permissions(db, bot, actor),
            can_archive=bot.state not in {"deleting", "deleted"} and bot.owner_id == actor.id,
            can_manage_usage=bot.state not in {"deleting", "deleted"} and (
                bot.owner_id == actor.id or actor.role == "admin"
            ),
            can_delete=bot.state not in {"deleting", "deleted"} and (
                bot.owner_id == actor.id or actor.role == "admin"
            ),
            conversation_scope=await self.database.bot_execution.conversation_scope(db, bot.id),
            shared=shared, created_at=bot.created_at, updated_at=bot.updated_at,
        )

    async def _settings(self, db: AsyncSession, actor: User, bot: Bot) -> BotSettings:
        creator = await db.get(User, bot.owner_id)
        return BotSettings(
            bot=await self._summary(db, actor, bot),
            instructions=self.database.security.unseal(bot.instructions).decode(),
            creator_name=creator.display_name if creator else "Former member",
        )

    def _change(self, db: AsyncSession, actor: User, bot: Bot, action: str, detail: str) -> None:
        db.add(BotChange(
            bot_id=bot.id, revision=bot.revision, actor_id=actor.id, action=action,
            detail=self.database.security.seal(detail),
        ))

    async def _advance(self, db: AsyncSession, bot: Bot, revision: int, *, authority: bool = False) -> None:
        # CAS also provides the SQLite write fence. On PostgreSQL the bot row is
        # already locked, so membership checks and this update are serialized.
        changed = await db.scalar(update(Bot).where(
            Bot.id == bot.id, Bot.revision == revision,
        ).values(
            revision=Bot.revision + 1,
            authority_revision=Bot.authority_revision + int(authority), updated_at=now(),
        ).returning(Bot.id).execution_options(synchronize_session=False))
        if changed is None:
            raise HTTPException(409, "This bot changed. Refresh it before saving.")
        await db.refresh(bot)

    async def list(self, actor: User, *, archived: bool = False) -> list[BotSummary]:
        async with self.database.sessions.begin() as db:
            await self._actor(db, actor)
            membership = select(BotMembership.bot_id).where(BotMembership.user_id == actor.id)
            rows = list(await db.scalars(select(Bot).where(
                or_(Bot.owner_id == actor.id, Bot.id.in_(membership)),
                (Bot.state == "archived") if archived else (Bot.state.in_(["active", "paused", "deleting"])),
                or_(Bot.state != "deleting", Bot.owner_id == actor.id),
            ).order_by(Bot.updated_at.desc(), Bot.id)))
            return [await self._summary(db, actor, bot) for bot in rows]

    async def create(self, actor: User, body: BotCreate) -> BotSettings:
        fingerprint = self.database.security.object_id(body.model_dump_json(exclude={"request_key"}).encode())
        async with self.database.sessions.begin() as db:
            await self._actor(db, actor, lock=True)
            # A write locks the creator on SQLite as well; duplicate retries
            # resolve to the same persistent identity, including after rename.
            await db.execute(update(User).where(User.id == actor.id).values(auth_version=User.auth_version))
            existing = await db.scalar(select(Bot).where(
                Bot.owner_id == actor.id, Bot.request_key == body.request_key,
            ))
            if existing:
                if existing.state in {"deleting", "deleted"}:
                    raise HTTPException(409, "This creation key belongs to a removed bot. Create a new bot instead.")
                if existing.request_fingerprint != fingerprint:
                    raise HTTPException(409, "This creation key was already used for a different bot.")
                return await self._settings(db, actor, existing)
            bot = Bot(
                id=new_id(), owner_id=actor.id, request_key=body.request_key, request_fingerprint=fingerprint,
                name=body.name, description=body.description, avatar=body.avatar,
                instructions=self.database.security.seal(body.instructions),
            )
            db.add(bot)
            await db.flush()
            db.add(BotSharedMemory(bot_id=bot.id))
            db.add(BotSharedCoordinator(bot_id=bot.id))
            await self.database.bot_execution.initialize(db, actor, bot)
            self._change(db, actor, bot, "create", body.model_dump_json(exclude={"request_key"}))
            return await self._settings(db, actor, bot)

    async def read(self, actor: User, bot_id: str) -> BotSummary:
        async with self.database.sessions.begin() as db:
            await self._actor(db, actor)
            bot = await db.get(Bot, bot_id, populate_existing=True)
            if bot is not None and bot.state in {"deleting", "deleted"}:
                if actor.id != bot.owner_id and actor.role != "admin":
                    raise HTTPException(404, "Bot not found.")
                return await self._summary(db, actor, bot)
            return await self._summary(db, actor, await self.require(db, actor, bot_id))

    async def settings(self, actor: User, bot_id: str) -> BotSettings:
        async with self.database.sessions.begin() as db:
            bot = await self.require(db, actor, bot_id, "configure")
            return await self._settings(db, actor, bot)

    async def automation_policy(self, actor: User, bot_id: str) -> BotAutomationPolicyView:
        async with self.database.sessions.begin() as db:
            bot = await self.require(db, actor, bot_id, "configure")
            row = await db.get(BotAutomationPolicy, bot.id, populate_existing=True)
            return BotAutomationPolicyView(
                bot_id=bot.id, revision=bot.revision, auto_approve=bool(row and row.auto_approve),
            )

    async def set_automation_policy(
        self, actor: User, bot_id: str, body: BotAutomationPolicyEdit,
    ) -> BotAutomationPolicyView:
        async with self.database.sessions.begin() as db:
            bot = await self.require(db, actor, bot_id, "configure", lock=True)
            await self._advance(db, bot, body.revision, authority=True)
            row = await db.get(BotAutomationPolicy, bot.id, populate_existing=True)
            if row is None:
                row = BotAutomationPolicy(bot_id=bot.id)
                db.add(row)
            row.auto_approve = body.auto_approve
            self._change(db, actor, bot, "automation_policy", body.model_dump_json())
            return BotAutomationPolicyView(
                bot_id=bot.id, revision=bot.revision, auto_approve=row.auto_approve,
            )

    async def edit(self, actor: User, bot_id: str, body: BotEdit) -> BotSettings:
        async with self.database.sessions.begin() as db:
            bot = await self.require(db, actor, bot_id, "configure", lock=True)
            await self._advance(db, bot, body.revision)
            bot.name, bot.description, bot.avatar = body.name, body.description, body.avatar
            bot.instructions = self.database.security.seal(body.instructions)
            self._change(db, actor, bot, "configure", body.model_dump_json())
            return await self._settings(db, actor, bot)

    async def _models(self, db: AsyncSession, bot: Bot) -> BotModels:
        state = await db.get(BotRuntimeState, bot.id, populate_existing=True)
        if state is None:
            raise HTTPException(409, "The creator needs to initialize this bot before changing its models.")
        coordinator_model, child_model = await self.database.bot_execution.models(db, state)
        return BotModels(
            bot_id=bot.id, revision=bot.revision, coordinator_model=coordinator_model,
            child_model=child_model, available_models=list(self.database.settings.models),
        )

    async def models(self, actor: User, bot_id: str) -> BotModels:
        async with self.database.sessions.begin() as db:
            bot = await self.require(db, actor, bot_id, "configure")
            return await self._models(db, bot)

    async def set_models(self, actor: User, bot_id: str, body: BotModelsEdit) -> BotModels:
        async with self.database.sessions.begin() as db:
            bot = await self.require(db, actor, bot_id, "configure", lock=True)
            selected = [body.coordinator_model] + ([body.child_model] if body.child_model is not None else [])
            if any(model not in self.database.settings.models for model in selected):
                raise HTTPException(422, "Choose an enabled model.")
            await self._advance(db, bot, body.revision)
            state = await db.get(BotRuntimeState, bot.id, populate_existing=True)
            if state is None:
                raise HTTPException(409, "The creator needs to initialize this bot before changing its models.")
            defaults = await db.get(BotModelDefaults, bot.id, populate_existing=True)
            if defaults is None:
                defaults = BotModelDefaults(bot_id=bot.id)
                db.add(defaults)
            defaults.coordinator_model, defaults.child_model = body.coordinator_model, body.child_model
            self._change(db, actor, bot, "models", body.model_dump_json())
            await db.flush()
            return await self._models(db, bot)

    async def control(self, actor: User, bot_id: str, body: BotControl) -> BotSummary:
        async with self.database.sessions.begin() as db:
            bot = await self.require(db, actor, bot_id, "configure", lock=True)
            if body.action in {"archive", "unarchive"} and bot.owner_id != actor.id:
                raise HTTPException(403, "Only the creator can archive or unarchive this bot.")
            expected = {"pause": "active", "resume": "paused", "unarchive": "archived", "restart": "active"}
            if body.action == "archive":
                if bot.state == "archived":
                    raise HTTPException(409, "This bot is already archived.")
            elif bot.state != expected[body.action]:
                raise HTTPException(409, "The bot's state changed. Refresh it before continuing.")
            await self._advance(db, bot, body.revision, authority=body.action != "restart")
            if body.action == "restart":
                await self.database.bot_execution.restart(db, actor, bot)
                self._change(db, actor, bot, body.action, body.model_dump_json())
                return await self._summary(db, actor, bot)
            states: dict[str, BotState] = {
                "pause": "paused", "resume": "active", "archive": "archived", "unarchive": "paused",
            }
            bot.state = states[body.action]
            if body.action == "archive":
                await self.database.bot_peers.revoke_all(db, bot.id)
            self._change(db, actor, bot, body.action, body.model_dump_json())
            return await self._summary(db, actor, bot)

    async def _sharing(self, db: AsyncSession, bot: Bot) -> BotSharing:
        owner = await db.get(User, bot.owner_id)
        assert owner is not None
        rows = list(await db.execute(select(BotMembership, User).join(User, User.id == BotMembership.user_id).where(
            BotMembership.bot_id == bot.id,
        ).order_by(User.display_name, User.id)))
        identity = self.database._identity() if self.database.product_authority_enabled else None
        profiles = await identity.account_profiles(db, [owner.id, *(user.id for _, user in rows)]) if identity else {}

        def profile(user: User) -> tuple[str, str]:
            if identity is None:
                return user.display_name, user.username
            current = profiles.get(user.id)
            return (current.name, current.email or user.id) if current else ("Former member", "")

        name, username = profile(owner)
        members = [BotMember(
            user_id=owner.id, name=name, username=username, creator=True,
            permissions=BotPermissions(can_use=True, can_configure=True, can_share=True),
        )]
        for member, user in rows:
            name, username = profile(user)
            members.append(BotMember(
                user_id=user.id, name=name, username=username, creator=False,
                permissions=BotPermissions(
                    can_use=member.can_use, can_configure=member.can_configure, can_share=member.can_share,
                ),
            ))
        return BotSharing(
            bot_id=bot.id, revision=bot.revision, members=members,
            member_lookup="email" if identity else "username",
            exposure=[
                "Can use includes the bot's existing conversation, memory, and managed sessions.",
                "People using the bot can ask it to act with the resources granted to it.",
                "Granted bots remain available when this bot is shared. New members can reach them through web chat.",
                "Can configure changes the bot's settings; can share manages who has access.",
            ],
        )

    async def sharing(self, actor: User, bot_id: str) -> BotSharing:
        async with self.database.sessions.begin() as db:
            bot = await self.require(db, actor, bot_id, "share")
            return await self._sharing(db, bot)

    async def set_member(self, actor: User, bot_id: str, body: BotMemberEdit) -> BotSharing:
        async with self.database.sessions.begin() as db:
            bot = await self.require(db, actor, bot_id, "share", lock=True)
            if (
                not self.database.product_authority_enabled and body.user_id is not None
                and await db.get(BotMembership, (bot.id, body.user_id)) is None
            ):
                raise HTTPException(404, "Bot member not found.")
            target = await self._recipient(db, actor, bot, username=body.username, user_id=body.user_id)
            await self._set_member_in(
                db, actor, bot, target, body.permissions, revision=body.revision,
                acknowledge_history=body.acknowledge_history, action="share", detail=body.model_dump_json(),
            )
            return await self._sharing(db, bot)

    async def _recipient(
        self, db: AsyncSession, actor: User, bot: Bot, *, username: str | None = None, user_id: str | None = None,
    ) -> User:
        """One canonical recipient check for direct sharing and request approval."""
        if self.database.product_authority_enabled:
            identity = self.database._identity()
            # Some identity providers deliberately do not expose a verified email.
            # Resolve their canonical ID through the same current-account check;
            # an email remains a locator, never a new account binding.
            principal = await identity.individual_recipient(db, user_id=user_id or username)
            if principal is None and username is not None:
                principal = await identity.individual_recipient(db, email=username)
            if principal is None:
                raise HTTPException(422, "Choose the sign-in email or account ID of one existing, active individual Moyai account.")
            if principal.id in {bot.owner_id, actor.id}:
                raise HTTPException(422, "You cannot change the creator's access or your own permissions.")
            target = await identity.read_native_user(db, principal)
            if target is None:
                target = await identity.project_native_user(db, principal)
        else:
            target = await db.scalar(select(User).where(
                User.id == user_id if user_id is not None else User.username == username,
                User.enabled.is_(True),
            ).execution_options(populate_existing=True))
        if target is None or target.id.startswith(("slack:", "shared:")):
            raise HTTPException(422, "Choose an existing individual Moyai account by its exact sign-in name.")
        if target.id in {bot.owner_id, actor.id}:
            raise HTTPException(422, "You cannot change the creator's access or your own permissions.")
        return target

    async def _set_member_in(
        self, db: AsyncSession, actor: User, bot: Bot, target: User, permissions: BotPermissions,
        *, revision: int, acknowledge_history: bool, action: str, detail: str,
    ) -> None:
        """Transaction-local grant; callers hold current actor and bot authority."""
        member = await db.get(BotMembership, (bot.id, target.id), populate_existing=True)
        if permissions.can_use and (member is None or not member.can_use) and not acknowledge_history:
            raise HTTPException(409, "Review and acknowledge access to the bot's existing history and resources.")
        await self._advance(db, bot, revision, authority=True)
        if member is None:
            member = BotMembership(bot_id=bot.id, user_id=target.id, granted_by=actor.id)
            db.add(member)
        member.can_use, member.can_configure, member.can_share = (
            permissions.can_use, permissions.can_configure, permissions.can_share,
        )
        member.granted_by, member.updated_at = actor.id, now()
        self._change(db, actor, bot, action, detail)
        await db.flush()

    async def remove_member(self, actor: User, bot_id: str, body: BotMemberRemove) -> BotSharing:
        async with self.database.sessions.begin() as db:
            bot = await self.require(db, actor, bot_id, "share", lock=True)
            if body.user_id in {bot.owner_id, actor.id}:
                raise HTTPException(422, "You cannot remove the creator or your own access.")
            if await db.get(BotMembership, (bot.id, body.user_id)) is None:
                raise HTTPException(404, "Bot member not found.")
            await self._advance(db, bot, body.revision, authority=True)
            await db.execute(delete(BotMembership).where(
                BotMembership.bot_id == bot.id, BotMembership.user_id == body.user_id,
            ))
            self._change(db, actor, bot, "unshare", body.model_dump_json())
            return await self._sharing(db, bot)

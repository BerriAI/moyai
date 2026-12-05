"""Human publication over private native drafts; no template confers bot access."""

from __future__ import annotations

import hashlib
import json
from typing import TYPE_CHECKING, Literal

from fastapi import HTTPException
from itsdangerous import BadData
from pydantic import ValidationError
from sqlalchemy import or_, select, update

from .bot_contracts import BotCreate, BotSettings
from .bot_execution_models import BotTurnAuthority
from .bot_models import Bot, BotMembership
from .bot_peer_models import BotPeerGrant
from .bot_slack_models import BotSlackApp
from .bot_template_contracts import (
    BotTemplateChanged,
    BotTemplateContent,
    BotTemplateControl,
    BotTemplateEdit,
    BotTemplateLink,
    BotTemplateLinkCopy,
    BotTemplateLinkCreate,
    BotTemplatePage,
    BotTemplateRename,
    BotTemplateSaved,
    BotTemplateSnapshot,
    BotTemplateStart,
    BotTemplateView,
)
from .bot_template_models import BotTemplate, BotTemplateChange
from .contracts import NewMessage, RunScope
from .models import Turn, User, new_id, now
from .workspace_recovery import locked_scope

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

    from .database import Database


DRAFT_PROMPT = """Draft a reusable template for this bot's role. Call bot_template_draft with a concise name,
one-sentence description, and complete reusable instructions. Generalize private names, repositories, customer
details and identifiers into questions or placeholders. Never include credentials, connections, account IDs,
conversation excerpts or memory contents. Do not access external resources or change this bot's instructions.
The draft remains private until its creator reviews and explicitly shares it. Do not claim it has been shared."""


class BotTemplates:
    def __init__(self, database: Database):
        self.database = database

    async def _lock_actor(self, db: AsyncSession, actor: User) -> None:
        await self.database.bots._actor(db, actor, lock=True)
        await db.execute(update(User).where(User.id == actor.id).values(auth_version=User.auth_version))

    async def _private(self, db: AsyncSession, actor: User, bot_id: str, *, lock: bool = False) -> Bot:
        bot = await self.database.bots.require(db, actor, bot_id, "configure", lock=lock)
        if bot.owner_id != actor.id or bot.state not in {"active", "paused"}:
            raise HTTPException(403, "Only the creator of a private, available bot can share its instructions.")
        people = await db.scalar(select(BotMembership.user_id).where(BotMembership.bot_id == bot.id).limit(1))
        incoming = await db.scalar(select(BotPeerGrant.id).where(
            BotPeerGrant.target_bot_id == bot.id, BotPeerGrant.revoked.is_(False),
        ).limit(1))
        slack = await db.get(BotSlackApp, bot.id)
        if people or incoming or (slack is not None and slack.installation is not None):
            raise HTTPException(409, "This bot has shared access. Templates can only be drafted and published from a bot private to you.")
        return bot

    async def _read(self, db: AsyncSession, actor: User, template_id: str, *, lock: bool = False) -> BotTemplate:
        if lock:
            await self._lock_actor(db, actor)
        else:
            await self.database.bots._actor(db, actor)
        query = select(BotTemplate).where(BotTemplate.id == template_id).execution_options(populate_existing=True)
        row = await db.scalar(query.with_for_update() if lock else query)
        if row is None or row.visibility == "deleted" or (
            row.owner_id != actor.id and row.visibility != "organization"
        ):
            raise HTTPException(404, "Template not found.")
        return row

    def _content(self, row: BotTemplate) -> BotTemplateContent:
        if row.content is None:
            raise HTTPException(409, "The bot has not saved a template draft yet.")
        return BotTemplateContent.model_validate_json(self.database.security.unseal(row.content))

    async def _view(self, db: AsyncSession, actor: User, row: BotTemplate) -> BotTemplateView:
        own = row.owner_id == actor.id
        admin = actor.role == "admin" and row.visibility == "organization"
        owner = await db.get(User, row.owner_id)
        turn = await db.get(Turn, row.turn_id) if row.content is None else None
        blocked = None
        if own and row.content:
            try:
                await self._private(db, actor, row.source_bot_id)
            except HTTPException as error:
                if error.status_code == 401:
                    raise
                blocked = str(error.detail)
        assert row.visibility != "deleted"
        return BotTemplateView(
            id=row.id, revision=row.revision, visibility=row.visibility,
            content=self._content(row) if row.content else None,
            author_name=owner.display_name if owner else "Former member",
            created_at=row.created_at, updated_at=row.updated_at,
            can_edit=own, can_rename=own or admin, can_delete=own or admin,
            can_publish=own and row.content is not None and blocked is None,
            publication_blocked=blocked,
            source_bot_id=row.source_bot_id if own else None,
            draft_status="ready" if row.content else (
                "drafting" if turn and turn.status in {"queued", "starting", "running", "saving"} else "needs_attention"
            ),
        )

    def _change(self, db: AsyncSession, actor_id: str, row: BotTemplate, action: str, detail: str) -> None:
        row.revision += 1
        row.updated_at = now()
        db.add(BotTemplateChange(
            template_id=row.id, revision=row.revision, actor_id=actor_id, action=action,
            detail=self.database.security.seal(detail),
        ))

    @staticmethod
    def _revision(row: BotTemplate, expected: int) -> None:
        if row.revision != expected:
            raise HTTPException(409, "This template changed. Review the latest version before saving or sharing.")

    async def start(self, actor: User, bot_id: str, body: BotTemplateStart, *, received_at: str | None = None) -> BotTemplateView:
        fingerprint = self.database.security.object_id(f"{bot_id}:{body.model_dump_json()}".encode())
        async with self.database._admission_session(None) as db:
            await self._lock_actor(db, actor)
            existing = await db.scalar(select(BotTemplate).where(
                BotTemplate.owner_id == actor.id, BotTemplate.request_key == body.request_key,
            ))
            if existing is not None:
                if existing.request_fingerprint != fingerprint or existing.visibility == "deleted":
                    raise HTTPException(409, "This draft request identity is already in use.")
                return await self._view(db, actor, existing)
            bot = await self._private(db, actor, bot_id, lock=True)
            if bot.revision != body.revision:
                raise HTTPException(409, "This bot changed. Refresh before drafting a template.")
            identity = new_id()
            message = NewMessage(prompt=DRAFT_PROMPT, request_key=f"template-draft:{identity}")
            admitted = await self.database.bot_execution.admit(db, actor, bot_id, message)
            assert not isinstance(admitted, Turn)
            turn = await self.database.admission.submit(
                actor, admitted.session_id, message, db=db, bot_input=admitted, received_at=received_at,
            )
            row = BotTemplate(
                id=identity, owner_id=actor.id, source_bot_id=bot_id, turn_id=turn.id,
                request_key=body.request_key, request_fingerprint=fingerprint,
                visibility="private", revision=1, created_at=now(), updated_at=now(),
            )
            db.add(row)
            await db.flush()
            db.add(BotTemplateChange(
                template_id=row.id, revision=1, actor_id=actor.id, action="draft_requested",
                detail=self.database.security.seal({"bot_id": bot_id, "turn_id": turn.id}),
            ))
            return await self._view(db, actor, row)

    async def draft_id(self, scope: RunScope, run_id: str | None) -> str | None:
        if (
            scope.bot is None or scope.bot.audience != "web" or scope.bot.peer is not None
            or run_id != scope.root_run_id
        ):
            return None
        async with self.database.sessions() as db:
            return await db.scalar(select(BotTemplate.id).where(
                BotTemplate.turn_id == scope.turn_id, BotTemplate.owner_id == scope.actor_id,
                BotTemplate.source_bot_id == scope.bot.bot_id,
            ))

    async def draft_instructions(self, scope: RunScope, run_id: str | None) -> str | None:
        identity = await self.draft_id(scope, run_id)
        if identity is None:
            return None
        async with self.database.sessions.begin() as db:
            actor = await db.get(User, scope.actor_id)
            # Keep the projected identity alive while authorize_scope restores
            # its verified product grant in this transaction's identity map.
            await self.database.authorize_scope(scope, db=db)
            row = await db.get(BotTemplate, identity)
            binding = await db.get(BotTurnAuthority, scope.turn_id)
            if actor is None or row is None or row.visibility == "deleted" or binding is None:
                raise PermissionError("The template draft is no longer available.")
            await self._private(db, actor, row.source_bot_id)
            # Only the sealed role configuration is supplied to the drafting
            # model. History, memory and connected-account context are excluded.
            return self.database.security.unseal(binding.instructions).decode()

    async def save_generated(self, scope: RunScope, run_id: str | None, content: BotTemplateContent) -> BotTemplateSaved:
        identity = await self.draft_id(scope, run_id)
        if identity is None:
            raise PermissionError("Template drafts require the creator's original private bot request.")
        fingerprint = hashlib.sha256(content.model_dump_json().encode()).hexdigest()
        async with self.database.sessions.begin() as db:
            await locked_scope(self.database, db, scope, status="running")
            actor = await db.get(User, scope.actor_id)
            await self.database.authorize_scope(scope, db=db)
            if actor is None:
                raise PermissionError("The template creator is unavailable.")
            # The canonical source/actor/bot/session fence above comes before
            # the draft lock, matching other native effects and revocations.
            assert scope.bot is not None
            await self._private(db, actor, scope.bot.bot_id, lock=True)
            row = await db.scalar(select(BotTemplate).where(BotTemplate.id == identity).with_for_update())
            if row is None or row.visibility == "deleted":
                raise PermissionError("This template draft was removed.")
            if row.generated_fingerprint is not None:
                if row.generated_fingerprint != fingerprint:
                    raise HTTPException(409, "This request already produced a different draft. The creator's review must not be overwritten.")
            else:
                row.content = self.database.security.seal(content.model_dump_json())
                row.generated_fingerprint = fingerprint
                self._change(db, actor.id, row, "drafted", content.model_dump_json())
            return BotTemplateSaved(id=row.id, message="Private draft saved. Its creator must review it before sharing.")

    async def read(self, actor: User, template_id: str) -> BotTemplateView:
        async with self.database.sessions.begin() as db:
            return await self._view(db, actor, await self._read(db, actor, template_id))

    async def listing(
        self, actor: User, *, view: Literal["all", "mine", "organization"], before: str | None, limit: int,
    ) -> BotTemplatePage:
        async with self.database.sessions.begin() as db:
            await self.database.bots._actor(db, actor)
            query = select(BotTemplate).where(
                BotTemplate.visibility != "deleted",
                or_(BotTemplate.owner_id == actor.id, BotTemplate.visibility == "organization"),
            )
            if view == "mine":
                query = query.where(BotTemplate.owner_id == actor.id)
            elif view == "organization":
                query = query.where(BotTemplate.visibility == "organization")
            if before:
                anchor = await db.scalar(query.where(BotTemplate.id == before))
                if anchor is None:
                    raise HTTPException(404, "This template page is no longer available. Return to the newest templates.")
                query = query.where(or_(
                    BotTemplate.created_at < anchor.created_at,
                    (BotTemplate.created_at == anchor.created_at) & (BotTemplate.id < anchor.id),
                ))
            rows = list(await db.scalars(query.order_by(BotTemplate.created_at.desc(), BotTemplate.id.desc()).limit(limit + 1)))
            return BotTemplatePage(
                items=[await self._view(db, actor, row) for row in rows[:limit]],
                next_before=rows[limit - 1].id if len(rows) > limit else None,
            )

    async def edit(self, actor: User, template_id: str, body: BotTemplateEdit) -> BotTemplateView:
        async with self.database.sessions.begin() as db:
            row = await self._read(db, actor, template_id, lock=True)
            if row.owner_id != actor.id:
                raise HTTPException(403, "Only the author can change a template's instructions.")
            self._revision(row, body.revision)
            self._content(row)
            content = BotTemplateContent.model_validate(body.model_dump(exclude={"revision"}))
            row.content = self.database.security.seal(content.model_dump_json())
            self._change(db, actor.id, row, "edited", content.model_dump_json())
            return await self._view(db, actor, row)

    async def rename(self, actor: User, template_id: str, body: BotTemplateRename) -> BotTemplateView:
        async with self.database.sessions.begin() as db:
            row = await self._read(db, actor, template_id, lock=True)
            if row.owner_id != actor.id and actor.role != "admin":
                raise HTTPException(403, "Only the author or an administrator can rename this template.")
            self._revision(row, body.revision)
            content = self._content(row).model_copy(update={"name": body.name})
            row.content = self.database.security.seal(content.model_dump_json())
            self._change(db, actor.id, row, "renamed", json.dumps({"name": body.name}))
            return await self._view(db, actor, row)

    async def control(self, actor: User, template_id: str, body: BotTemplateControl) -> BotTemplateChanged:
        # Read source identity first without a row lock, then lock user, source
        # bot and template in that order for all publication paths.
        async with self.database.sessions.begin() as db:
            row = await self._read(db, actor, template_id)
            await self._lock_actor(db, actor)
            if row.owner_id != actor.id and (actor.role != "admin" or body.action != "delete"):
                raise HTTPException(403, "Only the author can publish or withdraw this template.")
            if body.action == "share":
                await self._private(db, actor, row.source_bot_id, lock=True)
            row = await self._read(db, actor, template_id, lock=True)
            self._revision(row, body.revision)
            if body.action == "share":
                self._content(row)
                if not body.acknowledge_content:
                    raise HTTPException(422, "Review the complete instructions and confirm they may be read by your organization.")
            row.visibility = "organization" if body.action == "share" else "private" if body.action == "unshare" else "deleted"
            if body.action == "delete":
                row.content = None
            self._change(db, actor.id, row, body.action, json.dumps({"visibility": row.visibility}))
            return BotTemplateChanged(id=row.id, revision=row.revision, visibility=row.visibility)

    async def public_link(self, actor: User, template_id: str, body: BotTemplateLinkCreate) -> BotTemplateLink:
        async with self.database.sessions.begin() as db:
            await self._lock_actor(db, actor)
            row = await self._read(db, actor, template_id)
            if row.owner_id != actor.id:
                raise HTTPException(403, "Only the author can create a public template link.")
            await self._private(db, actor, row.source_bot_id, lock=True)
            row = await self._read(db, actor, template_id, lock=True)
            self._revision(row, body.revision)
            if not body.acknowledge_public:
                raise HTTPException(422, "Confirm that the full instructions and your display name may be read by anyone with this permanent link.")
            snapshot = BotTemplateSnapshot(
                content=self._content(row), author_name=actor.display_name, created_at=now(),
            )
            token = self.database.security.template_links.dumps(snapshot.model_dump(mode="json"))
            if len(token) > 100000:
                raise HTTPException(422, "These instructions are too large for a public link. Shorten them or use the organization library.")
            self._change(db, actor.id, row, "public_link", snapshot.model_dump_json())
            # The signed snapshot lives in the link, not in a token table.
            return BotTemplateLink(token=token, author_name=snapshot.author_name)

    def preview_link(self, token: str) -> BotTemplateSnapshot:
        if not 1 <= len(token) <= 100000:
            raise HTTPException(422, "This template link is invalid.")
        try:
            return BotTemplateSnapshot.model_validate(self.database.security.template_links.loads(token))
        except (BadData, ValidationError, ValueError):
            raise HTTPException(422, "This template link is invalid or belongs to another Moyai installation.") from None

    async def copy_link(self, actor: User, body: BotTemplateLinkCopy) -> BotSettings:
        self.preview_link(body.token)
        # The editable instructions are a reviewed independent copy. Only the
        # normal bot-creation fields cross this seam; no source access follows.
        return await self.database.bots.create(actor, BotCreate.model_validate(body.model_dump(exclude={"token"})))

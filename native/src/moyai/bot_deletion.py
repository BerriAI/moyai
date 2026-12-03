"""Irreversible bot removal over native Stop and the existing storage services.

The bot row is a durable tombstone, not an executable identity. Execution,
accounting and audit receipts retain their existing retention rules. Shared
content-addressed objects and Temporal histories must not be deleted by guessing
ownership from a bot ID.
"""

from __future__ import annotations

import hashlib
import json
import logging
import time
from typing import TYPE_CHECKING

from fastapi import HTTPException
from sqlalchemy import delete, select, text, update

from .bot_configuration_proposals import cancel_session as cancel_configuration_proposals
from .bot_contracts import BotDelete, BotDeletion
from .bot_execution_models import BotModelDefaults, BotRuntimeState, BotSession, BotTurnAuthority
from .bot_models import (
    Bot,
    BotAccessRequest,
    BotChange,
    BotInboxNotice,
    BotInboxPreference,
    BotMembership,
    BotModelBudget,
)
from .bot_resource_models import BotConnectionGrant, BotSecretGrant
from .bot_slack_models import BotSlackApp, BotSlackAuthorization
from .models import ComputerLease, ComputerOperation, Delivery, Message, Session, Turn, User, now

if TYPE_CHECKING:
    from .runtime import Runtime

logger = logging.getLogger(__name__)


class BotDeletionService:
    def __init__(self, runtime: Runtime):
        self.runtime, self.database = runtime, runtime.database

    async def request(self, actor: User, bot_id: str, body: BotDelete) -> BotDeletion:
        bots = self.database.bots
        fingerprint = self.database.security.object_id(body.model_dump_json().encode())
        async with self.database.sessions.begin() as db:
            # Same canonical writer → actor → bot → session order as admission.
            if self.runtime.product_secrets is not None:
                await self.runtime.product_secrets.execution.writer(db)
            elif self.runtime.product_automations is not None:
                await self.runtime.product_automations._writer(db)
            await bots._actor(db, actor, lock=True)
            await db.execute(update(User).where(User.id == actor.id).values(auth_version=User.auth_version))
            current_actor = await db.get(User, actor.id, populate_existing=True)
            bot = await db.scalar(select(Bot).where(Bot.id == bot_id).with_for_update())
            if bot is None:
                raise HTTPException(404, "Bot not found.")
            if bot.owner_id != actor.id and (current_actor is None or current_actor.role != "admin"):
                raise HTTPException(403, "Only the creator or an administrator can delete this bot.")
            if bot.state in {"deleting", "deleted"}:
                receipt = await db.scalar(select(BotChange).where(
                    BotChange.bot_id == bot_id, BotChange.action == "delete_requested",
                ))
                if receipt is None or receipt.actor_id != actor.id or json.loads(
                    self.database.security.unseal(receipt.detail)
                ).get("fingerprint") != fingerprint:
                    raise HTTPException(409, "Deletion was already requested. Refresh this bot's status.")
                return BotDeletion(bot_id=bot_id, state="deleted" if bot.state == "deleted" else "deleting")
            if body.confirm_name != bot.name:
                raise HTTPException(409, "Type this bot's current name to confirm deletion.")
            await bots._advance(db, bot, body.revision, authority=True)
            bot.state = "deleting"
            await self.database.bot_peers.revoke_all(db, bot.id)
            bots._change(db, actor, bot, "delete_requested", json.dumps({"fingerprint": fingerprint}))
            await db.execute(delete(BotMembership).where(BotMembership.bot_id == bot_id))
            for model in (BotConnectionGrant, BotSecretGrant):
                await db.execute(update(model).where(
                    model.bot_id == bot_id,
                ).values(revoked=True, revision=model.revision + 1, updated_at=now()))
            app = await db.scalar(select(BotSlackApp).where(
                BotSlackApp.bot_id == bot_id,
            ).with_for_update())
            if app is not None:
                app.installation, app.team_id, app.bot_user_id = None, None, None
                app.credentials, app.channels = "", "[]"
                app.generation += 1
                app.revision += 1
                await db.execute(delete(BotSlackAuthorization).where(BotSlackAuthorization.bot_id == bot_id))
            if self.runtime.product_secrets is not None:
                table = self.runtime.product_secrets.execution.table("provider_secrets")
                await db.execute(text(
                    f"UPDATE {table} SET encrypted='',revoked_at=:stamp,revision=revision+1 "
                    "WHERE scope='bot' AND owner_id=:owner"
                ), {"stamp": now(), "owner": "bot:" + bot_id})
            if self.runtime.product_automations is not None:
                await self.runtime.product_automations.retire_bot(db, bot_id)
            sessions = list(await db.scalars(select(Session).join(
                BotSession, BotSession.session_id == Session.id,
            ).where(BotSession.bot_id == bot_id).order_by(Session.id).with_for_update(of=Session)))
            for session in sessions:
                await self.database._delete_session_in(db, session)
                await cancel_configuration_proposals(self.database, db, session.id)
            # Pending publications lose authority immediately. An already sent
            # provider action cannot be recalled by deleting its source bot.
            await db.execute(update(Delivery).where(
                Delivery.session_id.in_([session.id for session in sessions]),
                Delivery.status == "pending",
            ).values(status="cancelled"))
        return BotDeletion(bot_id=bot_id, state="deleting")

    async def finish(self, bot_id: str) -> bool:
        """Retryable cleanup after native Stop has relinquished execution."""
        async with self.database.sessions.begin() as db:
            bot = await db.scalar(select(Bot).where(Bot.id == bot_id).with_for_update(skip_locked=True))
            if bot is None or bot.state != "deleting":
                return bot is not None and bot.state == "deleted"
            bot.updated_at = now()
            sessions = list(await db.scalars(select(Session).join(
                BotSession, BotSession.session_id == Session.id,
            ).where(BotSession.bot_id == bot_id).order_by(Session.id).with_for_update(of=Session)))
            ids = [session.id for session in sessions]
            if any(session.active_turn is not None for session in sessions):
                return False
            for model in (ComputerLease, ComputerOperation):
                if await db.scalar(select(model.session_id).where(
                    model.session_id.in_(ids), model.expires_at > time.time(),
                ).limit(1)):
                    return False
            if await db.scalar(select(Delivery.id).where(
                Delivery.session_id.in_(ids), Delivery.status == "sending",
            ).limit(1)):
                return False
            # Public SDK operations delete all audiences and obsolete grant
            # scopes. The bot lock excludes any previously admitted memory writer.
            prefix = "bots/" + hashlib.sha256(bot_id.encode()).hexdigest() + "/"
            paths = await self.runtime.stores.memory.list_paths(prefix, limit=100)
            for path in paths:
                file = await self.runtime.stores.memory.read(path, max_chars=1)
                if file is not None:
                    await self.runtime.stores.memory.delete(path, expected_version=file.version)
            if len(paths) == 100:
                return False  # bounded progress, persisted by the SDK
            for session in sessions:
                await self.runtime.stores.plan(session.id).set_items([])
                session.title = "Deleted bot conversation"
                session.conversation = session.save_warning = None
                # Workspace/snapshot references are operational receipts. Keep
                # them for normal provider lifetime/retention, behind the tombstone.
            await db.execute(update(Message).where(
                Message.session_id.in_(ids),
            ).values(content=self.database.security.seal("[]")))
            await db.execute(update(Turn).where(Turn.session_id.in_(ids)).values(
                prompt=self.database.security.seal(""), result=None, conversation=None,
                preparation=None, deferred_results=None, error=None,
            ))
            await db.execute(update(BotTurnAuthority).where(
                BotTurnAuthority.bot_id == bot_id,
            ).values(instructions=self.database.security.seal("")))
            await db.execute(delete(BotModelDefaults).where(BotModelDefaults.bot_id == bot_id))
            await db.execute(delete(BotModelBudget).where(BotModelBudget.bot_id == bot_id))
            await db.execute(delete(BotInboxNotice).where(BotInboxNotice.bot_id == bot_id))
            await db.execute(delete(BotInboxPreference).where(BotInboxPreference.bot_id == bot_id))
            await self.database.bot_tasks.erase(db, bot_id)
            await self.database.bot_promises.erase(db, bot_id)
            # Retain opaque requester receipts so deletion cannot become an
            # existence oracle; erase reasons along with the bot's private data.
            await db.execute(update(BotAccessRequest).where(
                BotAccessRequest.bot_id == bot_id,
            ).values(reason=self.database.security.seal("")))
            state = await db.get(BotRuntimeState, bot_id)
            if state is not None:
                state.session_id = None
            bot.name, bot.description, bot.instructions = "Deleted bot", "", self.database.security.seal("")
            bot.state, bot.updated_at = "deleted", now()
            bot.revision += 1
            # Keep attribution without copying conversation or secret content.
            request = await db.scalar(select(BotChange).where(
                BotChange.bot_id == bot_id, BotChange.action == "delete_requested",
            ))
            assert request is not None
            db.add(BotChange(
                bot_id=bot_id, revision=bot.revision, actor_id=request.actor_id, action="deleted",
                detail=self.database.security.seal("{}"),
            ))
            return True

    async def reconcile(self) -> None:
        async with self.database.sessions() as db:
            ids = list(await db.scalars(select(Bot.id).where(
                Bot.state == "deleting",
            ).order_by(Bot.updated_at, Bot.id).limit(10)))
        for bot_id in ids:
            try:
                await self.finish(bot_id)
            except Exception as error:  # noqa: BLE001 - retain tombstone and retry without exposing private content
                logger.warning("Bot deletion remains pending (%s).", type(error).__name__)

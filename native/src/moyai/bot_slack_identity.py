"""A verified Slack relationship, never a browser session or borrowed account.

The caller must retain signed ingress in BotExecutionAuthority. Resolving an
individual here permits only that bot input; every tool/publication rechecks the
relationship and the separately saved native/product sender grants.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import TYPE_CHECKING

from fastapi import HTTPException
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from .models import User
from .product_identity import ProductPrincipal

if TYPE_CHECKING:
    from .database import Database


@dataclass(frozen=True)
class BotSlackSender:
    user_id: str
    link: str
    principal: ProductPrincipal | None = None


class BotSlackIdentity:
    def __init__(self, database: Database):
        self.database = database

    async def resolve(self, db: AsyncSession, team_id: str, user_id: str) -> BotSlackSender:
        if not self.database.product_authority_enabled:
            # Standalone mappings have one explicitly configured workspace.
            # A matching U-id from a different installation is not this person.
            if not team_id or self.database.settings.slack_team_id != team_id:
                raise HTTPException(403, "This Slack workspace has no verified Moyai identity mappings.")
            actor = await db.scalar(select(User).where(
                User.slack_user_id == user_id, User.enabled.is_(True),
            ).execution_options(populate_existing=True))
            if actor is None:
                raise HTTPException(403, "Link this Slack identity to an individual Moyai sign-in first.")
            from .private_instructions import individual
            if not await individual(self.database, db, actor):
                raise HTTPException(403, "An individual Moyai sign-in is required.")
            state = [team_id, user_id, actor.id, actor.auth_version]
            return BotSlackSender(actor.id, self.database.security.object_id(json.dumps(state).encode()))

        identity = self.database._identity()
        await identity.admission_gate(db)
        if not identity.settings.slack_identity_linking_enabled:
            raise HTTPException(403, "Slack identity linking is disabled.")
        source_id = f"slack:{team_id}:{user_id}"
        row = (await db.execute(text(
            f"SELECT * FROM {identity._table('users')} WHERE id=:id AND kind='slack'",
        ), {"id": source_id})).mappings().first()
        controls = await identity._native_controls(source_id, db)
        if (
            row is None or not controls[0] or not row.get("linked_user_id")
            or row.get("link_status") not in {"linked", "manual"}
            or any(row.get(key) for key in ("disabled", "disabled_at", "deleted_at", "revoked_at"))
            or row.get("enabled", True) not in (True, 1) or row.get("is_active", True) not in (True, 1)
        ):
            raise HTTPException(403, "The Slack identity link is unavailable or requires review.")
        # This existing resolver requires a fresh provider profile, an eligible
        # domain and one independently verified, enabled individual. Manual or
        # accounting links alone cannot satisfy it.
        individual_id = await identity.personal_memory_owner(db, source_id)
        if individual_id is None or individual_id != row["linked_user_id"]:
            raise HTTPException(403, "Refresh the verified Slack identity link before using this bot.")
        principal = await identity._current(db, individual_id, await identity._native_controls(individual_id, db))
        if not principal.individual:
            raise HTTPException(403, "The linked Moyai account is not an individual.")
        audit = await db.scalar(text(
            f"SELECT MAX(id) FROM {identity._table('identity_audit')} WHERE source_id=:id",
        ), {"id": source_id})
        # Refreshing the same healthy profile does not revoke an active turn.
        # Changing/recreating/relinking the account does change this binding.
        state = {
            "source": {key: row.get(key) for key in (
                "id", "created_at", "linked_user_id", "email", "link_method", "link_status",
                "profile_eligible", "profile_conflict",
            )},
            "controls": controls, "audit": audit,
        }
        return BotSlackSender(
            individual_id, self.database.security.object_id(json.dumps(state, sort_keys=True).encode()), principal,
        )

    async def actor(self, db: AsyncSession, sender: BotSlackSender) -> User:
        if sender.principal is not None:
            return await self.database._identity().project_native_user(db, sender.principal)
        actor = await db.get(User, sender.user_id, populate_existing=True)
        if actor is None:
            raise HTTPException(403, "The admitted sender is unavailable.")
        return actor

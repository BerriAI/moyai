"""Workspace model billing. The selected payer grants inference access only."""
from __future__ import annotations

from typing import TYPE_CHECKING, Literal

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, TypeAdapter
from sqlalchemy import update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.ext.asyncio import AsyncSession

from ..models import Session, Turn, User, WorkspaceBillingPolicy
from ..product_identity import ProductGrant

if TYPE_CHECKING:
    from ..bot_execution import AdmittedBotInput
    from ..database import Database

PayerMode = Literal["message_sender", "session_creator"]
PAYER_MODE = TypeAdapter(PayerMode)


class BillingPolicyView(BaseModel):
    mode: PayerMode | None
    revision: int


class BillingPolicyEdit(BaseModel):
    model_config = ConfigDict(extra="forbid")
    mode: PayerMode
    revision: int = Field(ge=0)


async def policy(db: AsyncSession) -> BillingPolicyView:
    row = await db.get(WorkspaceBillingPolicy, 1)
    if row is None:
        return BillingPolicyView(mode=None, revision=0)
    return BillingPolicyView(mode=PAYER_MODE.validate_python(row.mode), revision=row.revision)


async def change_policy(db: AsyncSession, edit: BillingPolicyEdit, admin: User) -> BillingPolicyView:
    values = {"mode": edit.mode, "updated_by": admin.id, "revision": edit.revision + 1}
    if edit.revision == 0:
        insert = pg_insert if db.get_bind().dialect.name == "postgresql" else sqlite_insert
        statement = insert(WorkspaceBillingPolicy).values(id=1, **values).on_conflict_do_nothing()
    else:
        statement = update(WorkspaceBillingPolicy).where(
            WorkspaceBillingPolicy.id == 1, WorkspaceBillingPolicy.revision == edit.revision,
        ).values(**values)
    if await db.scalar(statement.returning(WorkspaceBillingPolicy.id)) is None:
        raise HTTPException(409, "Another administrator changed this setting. Reload to see their choice.")
    return BillingPolicyView(mode=edit.mode, revision=edit.revision + 1)


async def bind_payer(database: Database, db: AsyncSession, turn: Turn, session: Session, *,
                     bot: AdmittedBotInput | None, origin: Turn | None) -> None:
    if origin is not None:
        turn.inherit_payer(origin)
        return
    # Machine-generated bot work retains the original creator's financial authority.
    if bot is not None and bot.source not in {"web", "slack"}:
        return
    if session.owner_id == turn.actor_id:
        return
    mode = (await policy(db)).mode
    if mode is None:
        return  # Historical behavior is sender for chats, creator for bots.
    payer_id = turn.actor_id if mode == "message_sender" else session.owner_id
    turn.billing_payer_id = payer_id
    if payer_id == turn.actor_id:
        return  # The turn already persists the sender's authorization.
    if bot is not None:
        grant = bot.authority.payer_product_grant
    elif database.product_authority_enabled:
        grant = (await database._identity().current_for_admission(db, payer_id)).grant
    else:
        grant = None
    turn.billing_payer_version = grant.authority_version if grant else None


def payer_grant(turn: Turn, sender: ProductGrant, bot_payer: ProductGrant | None) -> ProductGrant:
    if turn.billing_payer_id is None:
        return bot_payer or sender
    if turn.billing_payer_id == sender.user_id:
        return sender
    if not turn.billing_payer_version:
        raise PermissionError("The model payer's original authorization is unavailable.")
    return ProductGrant(turn.billing_payer_id, turn.billing_payer_version)

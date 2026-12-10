"""Freeze workspace spend and shared-chat tool ownership at message admission."""
from __future__ import annotations

from typing import TYPE_CHECKING

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, TypeAdapter
from sqlalchemy import or_, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from ..gateway_login import sign_in_stands
from ..models import PayerMode, Session, Turn, User, WorkspaceBillingPolicy
from ..product_identity import ProductGrant

if TYPE_CHECKING:
    from ..bot_execution import AdmittedBotInput
    from ..database import Database

PAYER_MODE = TypeAdapter(PayerMode)


class BillingPolicyView(BaseModel):
    includes_tool_access: bool
    mode: PayerMode | None
    revision: int


class BillingPolicyEdit(BaseModel):
    model_config = ConfigDict(extra="forbid")
    mode: PayerMode
    # Older clients edit billing only. Permission changes require an explicit choice.
    include_tool_access: bool = False
    revision: int = Field(ge=0)


async def policy(db: AsyncSession) -> BillingPolicyView:
    row = await db.get(WorkspaceBillingPolicy, 1)
    if row is None:
        return BillingPolicyView(mode=None, revision=0, includes_tool_access=False)
    return BillingPolicyView(mode=PAYER_MODE.validate_python(row.mode), revision=row.revision,
                             includes_tool_access=bool(row.includes_tool_access))


async def change_policy(db: AsyncSession, edit: BillingPolicyEdit, admin: User) -> BillingPolicyView:
    values = {"mode": edit.mode, "updated_by": admin.id, "revision": edit.revision + 1}
    if edit.include_tool_access:
        values["includes_tool_access"] = True
    if edit.revision == 0:
        statement = pg_insert(WorkspaceBillingPolicy).values(id=1, **values).on_conflict_do_nothing()
    else:
        statement = update(WorkspaceBillingPolicy).where(
            WorkspaceBillingPolicy.id == 1, WorkspaceBillingPolicy.revision == edit.revision,
        )
        if not edit.include_tool_access:
            statement = statement.where(or_(WorkspaceBillingPolicy.includes_tool_access.is_not(True),
                                            WorkspaceBillingPolicy.mode == edit.mode))
        statement = statement.values(**values)
    updated = (await db.execute(statement.returning(WorkspaceBillingPolicy.includes_tool_access))).first()
    if updated is None:
        raise HTTPException(409, "Another administrator changed this setting. Reload to see their choice.")
    return BillingPolicyView(mode=edit.mode, revision=edit.revision + 1, includes_tool_access=bool(updated[0]))


async def chat_policy(database: Database, db: AsyncSession, session: Session) -> BillingPolicyView:
    """The workspace setting as it applies to one chat, thread or bot.

    Where people sign in through the gateway, whoever made it pays for other people's messages and lends them tools
    only while Moyai holds a gateway sign-in of theirs that the gateway has not refused. Otherwise each message is
    its sender's.
    """
    setting, identity = await policy(db), database._identity()
    if identity.settings.gateway_only() and not await sign_in_stands(
        database, db, await identity.gateway_account(db, session.owner_id) or session.owner_id,
    ):
        return setting.model_copy(update={"mode": "message_sender"})
    return setting


def shared_web_chat(session: Session) -> bool:
    return session.surface == "restricted_web" or (session.surface == "web" and session.visibility == "shared")


async def bind_payer(database: Database, db: AsyncSession, turn: Turn, session: Session, *,
                     bot: AdmittedBotInput | None, origin: Turn | None, interactive: bool = True) -> None:
    if origin is not None:
        turn.inherit_payer(origin)
        return
    # Machine-generated bot work retains the original creator's financial authority.
    if bot is not None and bot.source not in {"web", "slack"}:
        return
    collaborative = interactive and bot is None and shared_web_chat(session)
    if session.owner_id == turn.actor_id and not collaborative:
        return
    setting = await chat_policy(database, db, session)
    if collaborative and setting.includes_tool_access:
        turn.tool_ownership = setting.mode
    if session.owner_id == turn.actor_id:
        return
    mode = setting.mode
    if mode is None:
        return  # Historical behavior is sender for chats, creator for bots.
    payer_id = turn.actor_id if mode == "message_sender" else session.owner_id
    turn.billing_payer_id = payer_id
    if payer_id == turn.actor_id:
        return  # The turn already persists the sender's authorization.
    if bot is not None:
        grant = bot.authority.payer_product_grant
    else:
        grant = (await database._identity().current_for_admission(db, payer_id)).grant
    turn.billing_payer_version = grant.authority_version if grant else None


async def require_tool_owner(database: Database, db: AsyncSession, turn: Turn) -> None:
    if turn.tool_actor_id == turn.actor_id:
        return
    if not turn.billing_payer_version:
        raise HTTPException(403, "The tool owner’s original authorization is unavailable.")
    await database._identity().authorize_admission(db, ProductGrant(turn.tool_actor_id, turn.billing_payer_version))


def payer_grant(turn: Turn, sender: ProductGrant, bot_payer: ProductGrant | None) -> ProductGrant:
    if turn.billing_payer_id is None:
        return bot_payer or sender
    if turn.billing_payer_id == sender.user_id:
        return sender
    if not turn.billing_payer_version:
        raise PermissionError("The model payer's original authorization is unavailable.")
    return ProductGrant(turn.billing_payer_id, turn.billing_payer_version)

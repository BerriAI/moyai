"""Persistent bot identities and explicit, independently revocable membership.

These records do not confer session or connector authority. Bot execution is
admitted separately; a bot is never a synthetic human User.
"""

from typing import Literal

from sqlalchemy import Boolean, ForeignKey, Integer, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from .models import Base, new_id, now


class Bot(Base):
    __tablename__ = "moyai_bots"
    __table_args__ = (UniqueConstraint("owner_id", "request_key", name="bot_creation_identity"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    owner_id: Mapped[str] = mapped_column(ForeignKey("moyai_users.id"), index=True)
    request_key: Mapped[str] = mapped_column(String(100))
    request_fingerprint: Mapped[str] = mapped_column(String(64))
    name: Mapped[str] = mapped_column(String(100))
    description: Mapped[str] = mapped_column(String(1000), default="")
    avatar: Mapped[Literal["moyai", "spark", "code", "compass"]] = mapped_column(String(20), default="moyai")
    instructions: Mapped[str] = mapped_column(Text)  # encrypted; never personal preferences
    state: Mapped[Literal["active", "paused", "archived", "deleting", "deleted"]] = mapped_column(String(20), default="active")
    revision: Mapped[int] = mapped_column(Integer, default=1)
    authority_revision: Mapped[int] = mapped_column(Integer, default=1)
    created_at: Mapped[str] = mapped_column(String(40), default=now)
    updated_at: Mapped[str] = mapped_column(String(40), default=now, index=True)


class BotSharedMemory(Base):
    """Opt-in at creation, never a backfill of pre-existing private audiences."""

    __tablename__ = "moyai_bot_shared_memory"

    bot_id: Mapped[str] = mapped_column(ForeignKey("moyai_bots.id"), primary_key=True)
    created_at: Mapped[str] = mapped_column(String(40), default=now)


class BotSharedCoordinator(Base):
    """New-bot conversation policy; historical private transcripts stay separate."""

    __tablename__ = "moyai_bot_shared_coordinators"

    bot_id: Mapped[str] = mapped_column(ForeignKey("moyai_bots.id"), primary_key=True)
    created_at: Mapped[str] = mapped_column(String(40), default=now)


class BotAutomationPolicy(Base):
    """Explicit bot-owned delegation; a missing row retains exact-call approval."""

    __tablename__ = "moyai_bot_automation_policies"

    bot_id: Mapped[str] = mapped_column(ForeignKey("moyai_bots.id"), primary_key=True)
    auto_approve: Mapped[bool] = mapped_column(Boolean, default=False)


class BotMembership(Base):
    __tablename__ = "moyai_bot_memberships"

    bot_id: Mapped[str] = mapped_column(ForeignKey("moyai_bots.id"), primary_key=True)
    user_id: Mapped[str] = mapped_column(ForeignKey("moyai_users.id"), primary_key=True)
    can_use: Mapped[bool] = mapped_column(Boolean, default=False)
    can_configure: Mapped[bool] = mapped_column(Boolean, default=False)
    can_share: Mapped[bool] = mapped_column(Boolean, default=False)
    granted_by: Mapped[str] = mapped_column(ForeignKey("moyai_users.id"))
    created_at: Mapped[str] = mapped_column(String(40), default=now)
    updated_at: Mapped[str] = mapped_column(String(40), default=now)


class BotAccessRequest(Base):
    """An opaque request receipt; its existence never proves a bot exists.

    Deliberately no bot FK: missing, archived and inaccessible targets must
    support the same requester lifecycle. Only a live bot's sharers can review.
    """

    __tablename__ = "moyai_bot_access_requests"
    __table_args__ = (UniqueConstraint("bot_id", "requester_id", name="bot_access_request_identity"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    bot_id: Mapped[str] = mapped_column(String(36), index=True)
    requester_id: Mapped[str] = mapped_column(String(512), ForeignKey("moyai_users.id"), index=True)
    state: Mapped[Literal["pending", "cancelled", "declined", "approved"]] = mapped_column(String(20))
    reason: Mapped[str] = mapped_column(Text)  # encrypted; never model instructions
    revision: Mapped[int] = mapped_column(Integer, default=1)
    created_at: Mapped[str] = mapped_column(String(40), default=now)
    updated_at: Mapped[str] = mapped_column(String(40), default=now)


class BotChange(Base):
    """Attributable administration history, separate from model conversations."""

    __tablename__ = "moyai_bot_changes"

    bot_id: Mapped[str] = mapped_column(ForeignKey("moyai_bots.id"), primary_key=True)
    revision: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=False)
    actor_id: Mapped[str] = mapped_column(ForeignKey("moyai_users.id"))
    action: Mapped[str] = mapped_column(String(30))
    detail: Mapped[str] = mapped_column(Text)  # encrypted settings/permission evidence
    created_at: Mapped[str] = mapped_column(String(40), default=now)


class BotModelBudget(Base):
    __tablename__ = "moyai_bot_model_budgets"

    bot_id: Mapped[str] = mapped_column(ForeignKey("moyai_bots.id"), primary_key=True)
    limit_usd: Mapped[str | None] = mapped_column(String(100))


class BotInboxNotice(Base):
    """Immutable, attributed user-facing notices from an admitted bot tool call."""

    __tablename__ = "moyai_bot_inbox_notices"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    bot_id: Mapped[str] = mapped_column(ForeignKey("moyai_bots.id"), index=True)
    session_id: Mapped[str] = mapped_column(ForeignKey("moyai_sessions.id"), index=True)
    turn_id: Mapped[str] = mapped_column(ForeignKey("moyai_turns.id"))
    actor_id: Mapped[str] = mapped_column(ForeignKey("moyai_users.id"))
    # Keep the idempotency receipt when a canonical attachment is removed.
    # The inbox requires a live link before displaying a PR notice.
    link_id: Mapped[str | None] = mapped_column(String(36), nullable=True, index=True)
    fingerprint: Mapped[str] = mapped_column(String(64))
    content: Mapped[str] = mapped_column(Text)  # encrypted BotNoticeInput
    created_at: Mapped[str] = mapped_column(String(40), default=now)


class BotInboxPreference(Base):
    """Per-viewer presentation only; never a deferred result or provider action."""

    __tablename__ = "moyai_bot_inbox_preferences"

    user_id: Mapped[str] = mapped_column(ForeignKey("moyai_users.id"), primary_key=True)
    item_key: Mapped[str] = mapped_column(String(100), primary_key=True)
    bot_id: Mapped[str] = mapped_column(ForeignKey("moyai_bots.id"), index=True)
    state: Mapped[str] = mapped_column(String(20))
    snoozed_until: Mapped[str | None] = mapped_column(String(40), nullable=True)
    revision: Mapped[int] = mapped_column(Integer)
    updated_at: Mapped[str] = mapped_column(String(40), default=now)

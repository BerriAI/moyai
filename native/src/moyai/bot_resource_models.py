"""Revocable bot access references. Credentials stay in the connection store."""

from sqlalchemy import Boolean, ForeignKey, Index, Integer, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from .models import Base, new_id, now


class BotConnectionGrant(Base):
    __tablename__ = "moyai_bot_connection_grants"
    __table_args__ = (UniqueConstraint("bot_id", "connection_id", name="bot_connection_identity"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    bot_id: Mapped[str] = mapped_column(ForeignKey("moyai_bots.id"), index=True)
    connection_id: Mapped[str] = mapped_column(String(36))
    connection_revision: Mapped[int] = mapped_column(Integer)
    source_fingerprint: Mapped[str] = mapped_column(String(64))
    giver_id: Mapped[str] = mapped_column(ForeignKey("moyai_users.id"), index=True)
    giver_auth_version: Mapped[int] = mapped_column(Integer)
    giver_product_version: Mapped[str | None] = mapped_column(String(64))
    name: Mapped[str] = mapped_column(String(150))
    kind: Mapped[str] = mapped_column(String(40))
    read_only: Mapped[bool] = mapped_column(Boolean)
    require_approval: Mapped[bool] = mapped_column(Boolean)
    allowed_tools: Mapped[str | None] = mapped_column(Text)
    revision: Mapped[int] = mapped_column(Integer, default=1)
    revoked: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[str] = mapped_column(String(40), default=now)
    updated_at: Mapped[str] = mapped_column(String(40), default=now)
    # Existing grants have no consent to disclose results into Slack audiences.
    slack_allowed: Mapped[bool | None] = mapped_column(Boolean, nullable=True)


class BotSecretGrant(Base):
    """Access to one canonical personal key; contains no value."""

    __tablename__ = "moyai_bot_secret_grants"
    __table_args__ = (UniqueConstraint("bot_id", "secret_id", name="bot_secret_identity"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    bot_id: Mapped[str] = mapped_column(ForeignKey("moyai_bots.id"), index=True)
    secret_id: Mapped[str] = mapped_column(String(36))
    secret_revision: Mapped[int] = mapped_column(Integer)
    secret_owner_id: Mapped[str] = mapped_column(String(512))
    source_fingerprint: Mapped[str] = mapped_column(String(64))
    giver_id: Mapped[str] = mapped_column(ForeignKey("moyai_users.id"), index=True)
    giver_auth_version: Mapped[int] = mapped_column(Integer)
    giver_product_version: Mapped[str] = mapped_column(String(64))
    label: Mapped[str] = mapped_column(Text)
    slack_allowed: Mapped[bool] = mapped_column(Boolean, default=False)
    revision: Mapped[int] = mapped_column(Integer, default=1)
    revoked: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[str] = mapped_column(String(40), default=now)
    updated_at: Mapped[str] = mapped_column(String(40), default=now)


class BotSecretRequestIndex(Base):
    """Queryable routing and dispatch projection; encrypted Event owns intent."""

    __tablename__ = "moyai_bot_secret_requests"
    __table_args__ = (Index("ix_bot_secret_request_dispatch", "active", "event_id"),)

    event_id: Mapped[int] = mapped_column(ForeignKey("moyai_events.id"), primary_key=True, autoincrement=False)
    bot_id: Mapped[str] = mapped_column(ForeignKey("moyai_bots.id"), index=True)
    # Canonical individual may not yet have opened the native web application.
    requester_id: Mapped[str] = mapped_column(String(512), index=True)
    active: Mapped[bool] = mapped_column(Boolean, default=True)

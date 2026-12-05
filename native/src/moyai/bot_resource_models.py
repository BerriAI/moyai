"""Revocable bot access references. Credentials stay in the connection store."""

from sqlalchemy import Boolean, ForeignKey, Integer, String, Text, UniqueConstraint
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

"""Directional bot grants; human membership remains independent."""

from sqlalchemy import Boolean, ForeignKey, Integer, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from .models import Base, new_id, now


class BotPeerGrant(Base):
    __tablename__ = "moyai_bot_peer_grants"
    __table_args__ = (UniqueConstraint("source_bot_id", "target_bot_id", name="bot_peer_identity"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    source_bot_id: Mapped[str] = mapped_column(ForeignKey("moyai_bots.id"), index=True)
    target_bot_id: Mapped[str] = mapped_column(ForeignKey("moyai_bots.id"), index=True)
    granted_by: Mapped[str] = mapped_column(String(512), ForeignKey("moyai_users.id"))
    revision: Mapped[int] = mapped_column(Integer, default=1)
    revoked: Mapped[bool] = mapped_column(Boolean, default=False)
    created_at: Mapped[str] = mapped_column(String(40), default=now)
    updated_at: Mapped[str] = mapped_column(String(40), default=now)


class BotPeerRequest(Base):
    __tablename__ = "moyai_bot_peer_requests"
    __table_args__ = (UniqueConstraint("source_bot_id", "target_bot_id", name="bot_peer_request_identity"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    source_bot_id: Mapped[str] = mapped_column(ForeignKey("moyai_bots.id"), index=True)
    # An unavailable target produces the same requester receipt as a private
    # one. Review joins real active bots; no existence oracle is exposed here.
    target_bot_id: Mapped[str] = mapped_column(String(36), index=True)
    requested_by: Mapped[str] = mapped_column(ForeignKey("moyai_users.id"))
    state: Mapped[str] = mapped_column(String(20), default="pending", index=True)
    reason: Mapped[str] = mapped_column(Text)
    fingerprint: Mapped[str] = mapped_column(String(64))
    revision: Mapped[int] = mapped_column(Integer, default=1)
    created_at: Mapped[str] = mapped_column(String(40), default=now)
    updated_at: Mapped[str] = mapped_column(String(40), default=now)


class BotPrivatePeerPending(Base):
    """Queryable pending Event IDs; the encrypted Event owns intent and outcome."""

    __tablename__ = "moyai_bot_private_peer_pending"
    event_id: Mapped[int] = mapped_column(ForeignKey("moyai_events.id"), primary_key=True, autoincrement=False)

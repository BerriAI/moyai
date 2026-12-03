"""Bot coordinator ownership, input receipts, and sealed turn authority."""

from sqlalchemy import ForeignKey, Integer, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from .models import Base, new_id, now


class BotRuntimeState(Base):
    __tablename__ = "moyai_bot_runtime"

    bot_id: Mapped[str] = mapped_column(ForeignKey("moyai_bots.id"), primary_key=True)
    session_id: Mapped[str | None] = mapped_column(ForeignKey("moyai_sessions.id"), unique=True)
    payer_id: Mapped[str] = mapped_column(ForeignKey("moyai_users.id"))
    payer_auth_version: Mapped[int] = mapped_column(Integer)
    payer_product_version: Mapped[str | None] = mapped_column(String(64))
    model: Mapped[str] = mapped_column(String(200))
    generation: Mapped[int] = mapped_column(Integer, default=1)
    created_at: Mapped[str] = mapped_column(String(40), default=now)


class BotModelDefaults(Base):
    """Optional overrides; existing bots keep their original runtime default."""

    __tablename__ = "moyai_bot_model_defaults"

    bot_id: Mapped[str] = mapped_column(ForeignKey("moyai_bots.id"), primary_key=True)
    coordinator_model: Mapped[str] = mapped_column(String(200))
    child_model: Mapped[str | None] = mapped_column(String(200))


class BotSession(Base):
    __tablename__ = "moyai_bot_sessions"

    session_id: Mapped[str] = mapped_column(ForeignKey("moyai_sessions.id"), primary_key=True)
    bot_id: Mapped[str] = mapped_column(ForeignKey("moyai_bots.id"), index=True)
    role: Mapped[str] = mapped_column(String(20))
    audience: Mapped[str] = mapped_column(String(200), default="web")
    generation: Mapped[int] = mapped_column(Integer)
    parent_session_id: Mapped[str | None] = mapped_column(ForeignKey("moyai_sessions.id"))
    created_at: Mapped[str] = mapped_column(String(40), default=now)
    closed_reason: Mapped[str | None] = mapped_column(String(40))


class BotInputReceipt(Base):
    __tablename__ = "moyai_bot_inputs"
    __table_args__ = (UniqueConstraint("bot_id", "sender_id", "source", "request_key", name="bot_input_identity"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    bot_id: Mapped[str] = mapped_column(ForeignKey("moyai_bots.id"), index=True)
    sender_id: Mapped[str] = mapped_column(ForeignKey("moyai_users.id"))
    source: Mapped[str] = mapped_column(String(20))
    parent_turn_id: Mapped[str | None] = mapped_column(ForeignKey("moyai_turns.id"))
    request_key: Mapped[str] = mapped_column(String(200))
    fingerprint: Mapped[str] = mapped_column(String(64))
    turn_id: Mapped[str | None] = mapped_column(ForeignKey("moyai_turns.id"), unique=True)
    created_at: Mapped[str] = mapped_column(String(40), default=now)


class BotTurnAuthority(Base):
    __tablename__ = "moyai_bot_turn_authority"

    turn_id: Mapped[str] = mapped_column(ForeignKey("moyai_turns.id"), primary_key=True)
    bot_id: Mapped[str] = mapped_column(ForeignKey("moyai_bots.id"), index=True)
    input_id: Mapped[str] = mapped_column(ForeignKey("moyai_bot_inputs.id"))
    authority: Mapped[str] = mapped_column(Text)  # sealed BotExecutionAuthority
    instructions: Mapped[str] = mapped_column(Text)  # immutable admitted configuration
    created_at: Mapped[str] = mapped_column(String(40), default=now)


class BotChildProgress(Base):
    """One pending progress slot per managed child; terminal events stay separate."""

    __tablename__ = "moyai_bot_child_progress"

    child_session_id: Mapped[str] = mapped_column(ForeignKey("moyai_delegated_sessions.session_id"), primary_key=True)
    policy: Mapped[str] = mapped_column(String(40))
    interval_seconds: Mapped[int] = mapped_column(Integer)
    pending_event_id: Mapped[int | None] = mapped_column(ForeignKey("moyai_events.id"), unique=True)
    admitted_turn_id: Mapped[str | None] = mapped_column(ForeignKey("moyai_turns.id"), unique=True)
    next_admission_at: Mapped[str] = mapped_column(String(40), default=now, index=True)

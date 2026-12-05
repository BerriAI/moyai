"""Commitments and wake receipts; Temporal owns their durable timers."""

from sqlalchemy import ForeignKey, Integer, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from .models import Base, new_id, now


class BotPromise(Base):
    __tablename__ = "moyai_bot_promises"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    bot_id: Mapped[str] = mapped_column(ForeignKey("moyai_bots.id"), index=True)
    task_id: Mapped[str] = mapped_column(ForeignKey("moyai_bot_tasks.id"), index=True)
    outcome: Mapped[str] = mapped_column(Text)  # sealed
    owed_to: Mapped[str] = mapped_column(Text)  # sealed free text, never a recipient capability
    due_at: Mapped[str] = mapped_column(String(40))
    state: Mapped[str] = mapped_column(String(20), default="open")
    note: Mapped[str] = mapped_column(Text)  # sealed
    redates: Mapped[int] = mapped_column(Integer, default=0)
    version: Mapped[int] = mapped_column(Integer, default=1)
    schedule_revision: Mapped[int] = mapped_column(Integer, default=1)
    sync_revision: Mapped[int] = mapped_column(Integer, default=1)
    synced_revision: Mapped[int] = mapped_column(Integer, default=0)
    created_by: Mapped[str] = mapped_column(String(512), ForeignKey("moyai_users.id"))
    source_turn_id: Mapped[str] = mapped_column(ForeignKey("moyai_turns.id"))
    authority: Mapped[str] = mapped_column(Text)  # sealed original requester/source/resource ceiling
    last_wake_status: Mapped[str | None] = mapped_column(String(30), nullable=True)
    created_at: Mapped[str] = mapped_column(String(40), default=now)
    updated_at: Mapped[str] = mapped_column(String(40), default=now)


class BotPromiseChange(Base):
    __tablename__ = "moyai_bot_promise_changes"
    __table_args__ = (
        UniqueConstraint("bot_id", "actor_id", "operation_key", name="bot_promise_operation"),
        UniqueConstraint("promise_id", "version", name="bot_promise_change_version"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    bot_id: Mapped[str] = mapped_column(ForeignKey("moyai_bots.id"), index=True)
    promise_id: Mapped[str] = mapped_column(ForeignKey("moyai_bot_promises.id"), index=True)
    actor_id: Mapped[str] = mapped_column(ForeignKey("moyai_users.id"))
    operation_key: Mapped[str] = mapped_column(String(64))
    fingerprint: Mapped[str] = mapped_column(String(64))
    version: Mapped[int] = mapped_column(Integer)
    action: Mapped[str] = mapped_column(String(20))
    detail: Mapped[str] = mapped_column(Text)  # sealed
    created_at: Mapped[str] = mapped_column(String(40), default=now)


class BotPromiseWake(Base):
    __tablename__ = "moyai_bot_promise_wakes"
    __table_args__ = (UniqueConstraint("promise_id", "occurrence", name="bot_promise_occurrence"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    promise_id: Mapped[str] = mapped_column(ForeignKey("moyai_bot_promises.id"), index=True)
    occurrence: Mapped[str] = mapped_column(String(100))
    schedule_revision: Mapped[int] = mapped_column(Integer)
    reason: Mapped[str] = mapped_column(String(20))
    status: Mapped[str] = mapped_column(String(20), default="pending")
    turn_id: Mapped[str | None] = mapped_column(ForeignKey("moyai_turns.id"), nullable=True, unique=True)
    created_at: Mapped[str] = mapped_column(String(40), default=now)

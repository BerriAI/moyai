"""Bot-owned task records. Execution remains in native sessions and turns."""

from sqlalchemy import Boolean, ForeignKey, Integer, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from .models import Base, new_id, now


class BotTaskBoard(Base):
    __tablename__ = "moyai_bot_task_boards"

    bot_id: Mapped[str] = mapped_column(ForeignKey("moyai_bots.id"), primary_key=True)
    visibility: Mapped[str] = mapped_column(String(20), default="private")
    next_number: Mapped[int] = mapped_column(Integer, default=1)


class BotTask(Base):
    __tablename__ = "moyai_bot_tasks"
    __table_args__ = (UniqueConstraint("bot_id", "number", name="bot_task_number"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    bot_id: Mapped[str] = mapped_column(ForeignKey("moyai_bot_task_boards.bot_id"), index=True)
    number: Mapped[int] = mapped_column(Integer)
    title: Mapped[str] = mapped_column(String(200))
    description: Mapped[str] = mapped_column(Text)  # sealed user/agent reference content
    status: Mapped[str] = mapped_column(String(20), default="up_next")
    priority: Mapped[str] = mapped_column(String(20), default="normal")
    folder: Mapped[str] = mapped_column(String(100), default="")
    tags: Mapped[str] = mapped_column(Text)  # sealed JSON
    version: Mapped[int] = mapped_column(Integer, default=1)
    deleted: Mapped[bool] = mapped_column(Boolean, default=False)
    claimed_session_id: Mapped[str | None] = mapped_column(ForeignKey("moyai_sessions.id"), nullable=True)
    created_by: Mapped[str] = mapped_column(String(512), ForeignKey("moyai_users.id"))
    created_at: Mapped[str] = mapped_column(String(40), default=now)
    updated_at: Mapped[str] = mapped_column(String(40), default=now)


class BotTaskDependency(Base):
    __tablename__ = "moyai_bot_task_dependencies"

    task_id: Mapped[str] = mapped_column(ForeignKey("moyai_bot_tasks.id"), primary_key=True)
    depends_on_id: Mapped[str] = mapped_column(ForeignKey("moyai_bot_tasks.id"), primary_key=True)


class BotTaskAssignee(Base):
    """One responsible person; this is neither a membership nor a session claim."""

    __tablename__ = "moyai_bot_task_assignees"

    task_id: Mapped[str] = mapped_column(ForeignKey("moyai_bot_tasks.id"), primary_key=True)
    user_id: Mapped[str] = mapped_column(ForeignKey("moyai_users.id"), index=True)


class BotTaskChange(Base):
    """Atomic audit/idempotency receipt; returned views always use current access."""

    __tablename__ = "moyai_bot_task_changes"
    __table_args__ = (
        UniqueConstraint("bot_id", "actor_id", "operation_key", name="bot_task_operation"),
        UniqueConstraint("task_id", "version", name="bot_task_change_version"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    bot_id: Mapped[str] = mapped_column(ForeignKey("moyai_bot_task_boards.bot_id"), index=True)
    task_id: Mapped[str] = mapped_column(ForeignKey("moyai_bot_tasks.id"), index=True)
    version: Mapped[int] = mapped_column(Integer)
    actor_id: Mapped[str] = mapped_column(ForeignKey("moyai_users.id"))
    operation_key: Mapped[str] = mapped_column(String(64))
    fingerprint: Mapped[str] = mapped_column(String(64))
    action: Mapped[str] = mapped_column(String(20))
    source_session_id: Mapped[str | None] = mapped_column(ForeignKey("moyai_sessions.id"), nullable=True)
    detail: Mapped[str] = mapped_column(Text)  # sealed mutation evidence
    created_at: Mapped[str] = mapped_column(String(40), default=now)

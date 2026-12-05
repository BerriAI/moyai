"""Trusted guest incarnation and causal-operation bindings.

Temporal owns graph execution. These rows only constrain broker admission;
results remain in the existing encrypted object and effect stores.
"""

from typing import Literal

from sqlalchemy import ForeignKey, Integer, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from .models import Base, new_id, now


class GuestExecution(Base):
    __tablename__ = "moyai_guest_executions"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    turn_id: Mapped[str] = mapped_column(ForeignKey("moyai_turns.id"), unique=True)
    session_id: Mapped[str] = mapped_column(ForeignKey("moyai_sessions.id"), index=True)
    incarnation: Mapped[str] = mapped_column(String(36))
    token_hash: Mapped[str] = mapped_column(String(64))
    credential: Mapped[str] = mapped_column(Text)
    scope: Mapped[str] = mapped_column(Text)
    workspace: Mapped[str] = mapped_column(Text)
    expires_at: Mapped[str] = mapped_column(String(40))
    retired_at: Mapped[str | None] = mapped_column(String(40), nullable=True)
    protocol: Mapped[int] = mapped_column(Integer)
    created_at: Mapped[str] = mapped_column(String(40), default=now)


class GuestRun(Base):
    __tablename__ = "moyai_guest_runs"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    execution_id: Mapped[str] = mapped_column(ForeignKey("moyai_guest_executions.id"), index=True)
    # One root, then one child for each accepted delegate call. The empty root
    # key also gives SQLite/PostgreSQL identical uniqueness semantics.
    parent_operation_id: Mapped[str] = mapped_column(String(36), default="")
    depth: Mapped[int] = mapped_column(Integer)
    head_id: Mapped[str] = mapped_column(String(36))
    __table_args__ = (UniqueConstraint("execution_id", "parent_operation_id"),)


class GuestOperation(Base):
    __tablename__ = "moyai_guest_operations"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    run_id: Mapped[str] = mapped_column(ForeignKey("moyai_guest_runs.id"), index=True)
    # The parent is the accepted model response, or the prior model frontier.
    parent_id: Mapped[str] = mapped_column(String(36), default="")
    slot: Mapped[str] = mapped_column(String(250))
    kind: Mapped[Literal["model", "tool", "helper", "resume"]] = mapped_column(String(20))
    name: Mapped[str] = mapped_column(String(250))
    arguments: Mapped[str | None] = mapped_column(Text, nullable=True)
    fingerprint: Mapped[str | None] = mapped_column(String(64), nullable=True)
    result_object: Mapped[str | None] = mapped_column(String(64), nullable=True)
    __table_args__ = (UniqueConstraint("run_id", "parent_id", "slot"),)


class GuestNamespace(Base):
    """One history namespace for an execution, independent of its computer."""

    __tablename__ = "moyai_guest_namespaces"

    execution_id: Mapped[str] = mapped_column(ForeignKey("moyai_guest_executions.id"), primary_key=True)
    namespace: Mapped[str] = mapped_column(String(255), unique=True)
    namespace_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    retired_at: Mapped[str | None] = mapped_column(String(40), nullable=True)
    namespace_deleted_at: Mapped[str | None] = mapped_column(String(40), nullable=True)
    created_at: Mapped[str] = mapped_column(String(40), default=now)

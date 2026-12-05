"""Instruction-only template drafts and an attributable organization library."""

from typing import Literal

from sqlalchemy import ForeignKey, Integer, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from .models import Base, new_id, now


class BotTemplate(Base):
    __tablename__ = "moyai_bot_templates"
    __table_args__ = (UniqueConstraint("owner_id", "request_key", name="bot_template_request_identity"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    owner_id: Mapped[str] = mapped_column(ForeignKey("moyai_users.id"), index=True)
    source_bot_id: Mapped[str] = mapped_column(ForeignKey("moyai_bots.id"), index=True)
    turn_id: Mapped[str] = mapped_column(ForeignKey("moyai_turns.id"), unique=True)
    request_key: Mapped[str] = mapped_column(String(100))
    request_fingerprint: Mapped[str] = mapped_column(String(64))
    visibility: Mapped[Literal["private", "organization", "deleted"]] = mapped_column(
        String(20), default="private", index=True,
    )
    content: Mapped[str | None] = mapped_column(Text)  # encrypted BotTemplateContent, never resource grants
    generated_fingerprint: Mapped[str | None] = mapped_column(String(64))
    revision: Mapped[int] = mapped_column(Integer, default=1)
    created_at: Mapped[str] = mapped_column(String(40), default=now)
    updated_at: Mapped[str] = mapped_column(String(40), default=now, index=True)


class BotTemplateChange(Base):
    __tablename__ = "moyai_bot_template_changes"

    template_id: Mapped[str] = mapped_column(ForeignKey("moyai_bot_templates.id"), primary_key=True)
    revision: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=False)
    actor_id: Mapped[str] = mapped_column(ForeignKey("moyai_users.id"))
    action: Mapped[str] = mapped_column(String(30))
    detail: Mapped[str] = mapped_column(Text)  # encrypted review evidence, no public link tokens
    created_at: Mapped[str] = mapped_column(String(40), default=now)

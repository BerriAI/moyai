"""Per-bot Slack credentials and one-use installation consent."""

from sqlalchemy import ForeignKey, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from .models import Base, new_id, now


class BotSlackApp(Base):
    __tablename__ = "moyai_bot_slack_apps"

    bot_id: Mapped[str] = mapped_column(ForeignKey("moyai_bots.id"), primary_key=True)
    id: Mapped[str] = mapped_column(String(36), default=new_id, unique=True)
    app_id: Mapped[str] = mapped_column(String(100), unique=True)
    client_id: Mapped[str] = mapped_column(String(200))
    credentials: Mapped[str] = mapped_column(Text)
    installation: Mapped[str | None] = mapped_column(Text)
    team_id: Mapped[str | None] = mapped_column(String(100))
    bot_user_id: Mapped[str | None] = mapped_column(String(100))
    revision: Mapped[int] = mapped_column(Integer, default=1)
    generation: Mapped[int] = mapped_column(Integer, default=1)
    channels: Mapped[str] = mapped_column(Text, default="[]")
    updated_at: Mapped[str] = mapped_column(String(40), default=now)


class BotSlackAuthorization(Base):
    __tablename__ = "moyai_bot_slack_authorizations"

    state_hash: Mapped[str] = mapped_column(String(64), primary_key=True)
    bot_id: Mapped[str] = mapped_column(ForeignKey("moyai_bot_slack_apps.bot_id"), index=True)
    owner_id: Mapped[str] = mapped_column(ForeignKey("moyai_users.id"))
    auth_version: Mapped[int] = mapped_column(Integer)
    product_version: Mapped[str | None] = mapped_column(String(64))
    session_hash: Mapped[str] = mapped_column(String(64))
    app_revision: Mapped[int] = mapped_column(Integer)
    expires_at: Mapped[int] = mapped_column(Integer)

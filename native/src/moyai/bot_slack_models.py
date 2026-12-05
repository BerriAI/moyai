"""Per-bot Slack credentials and one-use installation consent."""

from sqlalchemy import ForeignKey, Integer, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from .models import Base, new_id, now


class BotSlackPolicy(Base):
    """Absent rows preserve the original People with access policy."""

    __tablename__ = "moyai_bot_slack_policies"

    bot_id: Mapped[str] = mapped_column(ForeignKey("moyai_bots.id"), primary_key=True)
    sender_policy: Mapped[str] = mapped_column(String(30))
    revision: Mapped[int] = mapped_column(Integer, default=1)
    updated_at: Mapped[str] = mapped_column(String(40), default=now)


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


class BotSlackThread(Base):
    __tablename__ = "moyai_bot_slack_threads"
    __table_args__ = (UniqueConstraint(
        "installation_id", "generation", "channel_id", "thread_ts", name="bot_slack_thread_identity",
    ),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    installation_id: Mapped[str] = mapped_column(ForeignKey("moyai_bot_slack_apps.id"), index=True)
    generation: Mapped[int] = mapped_column(Integer)
    app_id: Mapped[str] = mapped_column(String(100))
    team_id: Mapped[str] = mapped_column(String(100))
    channel_id: Mapped[str] = mapped_column(String(100))
    thread_ts: Mapped[str] = mapped_column(String(50))
    session_id: Mapped[str] = mapped_column(ForeignKey("moyai_sessions.id"), unique=True)
    created_at: Mapped[str] = mapped_column(String(40), default=now)


class BotSlackInboxSchedule(Base):
    """Fair input/profile retries, independent of an input's authority receipt."""

    __tablename__ = "moyai_bot_slack_inbox_schedule"
    inbox_id: Mapped[str] = mapped_column(ForeignKey("moyai_slack_inbox.id"), primary_key=True)
    checked_at: Mapped[str] = mapped_column(String(40), default="")
    next_attempt: Mapped[str] = mapped_column(String(40), default="", index=True)


class BotSlackSubscription(Base):
    """Slack reply/subscription identity, independent of the coordinator session."""

    __tablename__ = "moyai_bot_slack_subscriptions"
    __table_args__ = (UniqueConstraint(
        "installation_id", "generation", "channel_id", "thread_ts", name="bot_slack_subscription_identity",
    ),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    installation_id: Mapped[str] = mapped_column(ForeignKey("moyai_bot_slack_apps.id"), index=True)
    generation: Mapped[int] = mapped_column(Integer)
    app_id: Mapped[str] = mapped_column(String(100))
    team_id: Mapped[str] = mapped_column(String(100))
    channel_id: Mapped[str] = mapped_column(String(100))
    thread_ts: Mapped[str] = mapped_column(String(50))
    created_at: Mapped[str] = mapped_column(String(40), default=now)


class BotSlackTurnRoute(Base):
    """Queryable shared-thread routing; sealed authority is checked before use."""

    __tablename__ = "moyai_bot_slack_turn_routes"
    turn_id: Mapped[str] = mapped_column(ForeignKey("moyai_turns.id"), primary_key=True)
    subscription_id: Mapped[str] = mapped_column(ForeignKey("moyai_bot_slack_subscriptions.id"), index=True)


class BotSlackTurnSource(Base):
    """Queryable source for maintenance; sealed authority remains authoritative."""

    __tablename__ = "moyai_bot_slack_turn_sources"
    turn_id: Mapped[str] = mapped_column(ForeignKey("moyai_turns.id"), primary_key=True)
    inbox_id: Mapped[str] = mapped_column(ForeignKey("moyai_slack_inbox.id"), index=True)
    stage_checked_at: Mapped[str] = mapped_column(String(40), default="")
    stage_next_attempt: Mapped[str] = mapped_column(String(40), default="", index=True)

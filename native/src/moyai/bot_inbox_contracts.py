"""Inbox presentation never confers authority to answer or approve a task."""

from datetime import datetime
from typing import Literal

from pydantic import Field, model_validator

from .bot_clarifications import BotQuestionState
from .bot_contracts import BotInput, BotOutput
from .links import LinkInput

InboxState = Literal["open", "snoozed", "dismissed"]
InboxView = Literal["open", "snoozed", "dismissed", "closed", "all"]
NoticeKind = Literal["report", "fyi", "review_pr", "merge_pr"]
InboxKind = Literal["decision", "permission", "review_pr", "merge_pr", "report", "fyi"]


class BotNoticeInput(BotInput):
    kind: NoticeKind
    title: str = Field(min_length=1, max_length=200)
    summary: str = Field(min_length=1, max_length=8000)
    url: str | None = Field(default=None, max_length=2048)

    @model_validator(mode="after")
    def linked_review(self):
        if self.kind in ("review_pr", "merge_pr"):
            if self.url is None:
                raise ValueError("A PR request needs its attached pull request URL.")
            self.url = LinkInput(kind="pull_request", url=self.url).url
        elif self.url is not None:
            raise ValueError("Reports use the source conversation; only PR requests accept a URL.")
        return self


class BotNoticeCreated(BotOutput):
    id: str
    bot_id: str
    session_id: str


class BotConfigurationProposalLink(BotOutput):
    """Presentation only; each domain retains its own review and apply policy."""

    kind: Literal["schedule", "peer_request"]
    id: str
    bot_id: str
    state: Literal["pending", "applied", "declined", "cancelled", "stale"]
    reason: str


class BotInboxItem(BotOutput):
    id: str
    kind: InboxKind
    bot_id: str
    bot_name: str
    session_id: str
    session_title: str
    turn_id: str | None
    title: str
    summary: str
    url: str | None
    created_at: str
    state: InboxState
    revision: int
    snoozed_until: str | None
    question_state: BotQuestionState | None = None
    question_reason: str | None = None
    configuration_proposal: BotConfigurationProposalLink | None = None


class BotInbox(BotOutput):
    items: list[BotInboxItem]
    next_cursor: str | None


class BotInboxEdit(BotInput):
    revision: int = Field(ge=0)
    state: InboxState
    snoozed_until: datetime | None = None

    @model_validator(mode="after")
    def snooze(self):
        if self.state == "snoozed":
            if self.snoozed_until is None or self.snoozed_until.utcoffset() is None:
                raise ValueError("Choose a snooze time with its timezone.")
        elif self.snoozed_until is not None:
            raise ValueError("Only a snoozed item has a snooze time.")
        return self


class BotInboxChanged(BotOutput):
    id: str
    state: InboxState
    revision: int
    snoozed_until: str | None

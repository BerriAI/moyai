"""Requester receipts omit all target metadata; review requires Can share."""

from typing import Literal

from pydantic import Field

from .bot_contracts import BotInput, BotOutput


class BotAccessStatus(BotOutput):
    state: Literal["not_requested", "pending", "cancelled", "declined", "granted"]
    revision: int


class BotAccessEdit(BotInput):
    revision: int = Field(ge=0)
    action: Literal["request", "cancel"]
    reason: str = Field(default="", max_length=1000)


class BotAccessReview(BotOutput):
    id: str
    bot_id: str
    bot_name: str
    bot_revision: int
    requester_id: str
    requester_name: str
    requester_username: str
    reason: str
    revision: int
    created_at: str


class BotAccessRequests(BotOutput):
    items: list[BotAccessReview]
    next_cursor: str | None
    total: int


class BotAccessDecision(BotInput):
    revision: int = Field(ge=1)
    bot_revision: int = Field(ge=1)
    action: Literal["approve", "decline"]
    acknowledge_history: bool = False


class BotAccessDecided(BotOutput):
    id: str
    revision: int
    state: Literal["approved", "declined"]

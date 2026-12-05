"""Source receipts omit target metadata; target review discloses the source."""

from typing import Literal
from uuid import UUID

from pydantic import Field

from .bot_contracts import BotInput, BotOutput


class BotPeerRequestStatus(BotOutput):
    target_bot_id: str
    state: Literal["not_requested", "pending", "cancelled", "declined", "granted"]
    revision: int


class BotPeerRequestEdit(BotInput):
    revision: int = Field(ge=0)
    action: Literal["request", "cancel"]
    reason: str = Field(default="", max_length=1000)
    acknowledge_audience: bool = False


class BotPeerRequestCommand(BotPeerRequestEdit):
    target_bot_id: UUID


class BotPeerRequestsSent(BotOutput):
    items: list[BotPeerRequestStatus]
    next_cursor: str | None


class BotPeerRequestReview(BotOutput):
    id: str
    source_bot_id: str
    source_name: str
    source_revision: int
    target_bot_id: str
    target_name: str
    target_revision: int
    requester_id: str
    requester_name: str
    requester_username: str
    source_user_count: int
    source_bot_count: int
    reason: str
    revision: int
    created_at: str


class BotPeerRequestReviews(BotOutput):
    items: list[BotPeerRequestReview]
    next_cursor: str | None
    total: int


class BotPeerRequestDecision(BotInput):
    revision: int = Field(ge=1)
    source_revision: int = Field(ge=1)
    target_revision: int = Field(ge=1)
    action: Literal["approve", "decline"]
    acknowledge_audience: bool = False


class BotPeerRequestDecided(BotOutput):
    id: str
    revision: int
    state: Literal["approved", "declined"]

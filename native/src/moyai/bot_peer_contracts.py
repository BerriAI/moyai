"""Peer grants permit mediated reads and messages, never human membership."""

from typing import Literal
from uuid import UUID

from pydantic import Field

from .bot_contracts import BotAvatar, BotInput, BotOutput


class BotPeer(BotOutput):
    id: str
    source_bot_id: str
    source_name: str
    target_bot_id: str
    target_name: str
    revision: int
    state: Literal["available", "paused", "revoked"]
    can_revoke: bool


class BotPeerChoice(BotOutput):
    id: str
    name: str
    avatar: BotAvatar
    revision: int


class BotPeersView(BotOutput):
    bot_id: str
    revision: int
    outgoing: list[BotPeer]
    incoming: list[BotPeer]
    choices: list[BotPeerChoice]
    choices_truncated: bool
    can_add: bool


class BotPeerAdd(BotInput):
    target_bot_id: UUID
    revision: int = Field(ge=1)
    target_revision: int = Field(ge=1)
    acknowledge_audience: bool = False


class BotPeerRemove(BotInput):
    revision: int = Field(ge=1)


class BotPeerRemoved(BotOutput):
    id: str
    revision: int
    revoked: bool


class BotPeerInput(BotInput):
    target_bot_id: UUID
    message: str = Field(min_length=1, max_length=32000)


class BotPeerSubmitted(BotOutput):
    bot_id: str
    session_id: str
    turn_id: str
    status: str


class BotPeerMessage(BotOutput):
    id: int
    role: str
    content: str
    truncated: bool
    created_at: str


class BotPeerMessages(BotOutput):
    bot_id: str
    session_id: str
    messages: list[BotPeerMessage]
    next_after: int | None


class BotPeerAvailable(BotOutput):
    id: str
    name: str
    description: str
    state: Literal["active", "paused"]


class BotPrivatePeerChoices(BotOutput):
    items: list[BotPeerAvailable]
    truncated: bool


class BotPeerResult(BotOutput):
    bot_id: str
    session_id: str
    turn_id: str
    status: Literal["queued", "running", "waiting", "completed", "failed", "stopped"]
    output: str
    truncated: bool

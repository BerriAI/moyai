"""Typed connection consent/removal cards. No credential-bearing payloads."""

from typing import Annotated, Literal

from pydantic import ConfigDict, Field

from .bot_contracts import BotConnectionAccess, BotConnectionAdd, BotInput, BotOutput

BotAccountKind = Literal["github", "gitlab", "linear", "notion", "slack", "mcp", "litellm", "gmail", "google_calendar"]
BotConnectionDecisionState = Literal["pending", "ready", "applied", "declined", "stale"]


class BotConnectionGrantRequest(BotInput):
    model_config = ConfigDict(json_schema_serialization_defaults_required=True)
    action: Literal["grant"] = "grant"
    kind: BotAccountKind
    reason: str = Field(min_length=1, max_length=2000)
    # Optional exact account constraint; a provider name never resolves an account.
    connection_id: str | None = Field(default=None, min_length=1, max_length=36)


class BotConnectionRemoveRequest(BotInput):
    model_config = ConfigDict(json_schema_serialization_defaults_required=True)
    action: Literal["remove"] = "remove"
    grant_id: str = Field(min_length=1, max_length=36)
    grant_revision: int = Field(ge=1)
    reason: str = Field(min_length=1, max_length=2000)


BotConnectionRequest = Annotated[
    BotConnectionGrantRequest | BotConnectionRemoveRequest, Field(discriminator="action"),
]


class BotConnectionGiveDecision(BotConnectionAdd):
    action: Literal["grant"] = "grant"
    # Unlike Settings' BotConnectionAdd, revision is the card revision.
    bot_revision: int = Field(ge=1)


class BotConnectionRemoveDecision(BotInput):
    action: Literal["remove"] = "remove"
    revision: int = Field(ge=1)
    bot_revision: int = Field(ge=1)
    grant_id: str = Field(min_length=1, max_length=36)
    grant_revision: int = Field(ge=1)
    acknowledge_removal: bool


class BotConnectionDeclineDecision(BotInput):
    action: Literal["decline"] = "decline"
    revision: int = Field(ge=1)


BotConnectionDecision = Annotated[
    BotConnectionGiveDecision | BotConnectionRemoveDecision | BotConnectionDeclineDecision,
    Field(discriminator="action"),
]


class BotConnectionDecisionInput(BotInput):
    decision: BotConnectionDecision


class BotConnectionChoice(BotOutput):
    id: str
    revision: int
    name: str
    kind: BotAccountKind
    account: str
    endpoint: str | None
    read_only: bool
    require_approval: bool
    allowed_tools: list[str] | None


class BotConnectionDecisionView(BotOutput):
    id: int
    bot_id: str
    bot_name: str
    bot_revision: int
    revision: int
    request: BotConnectionRequest
    state: BotConnectionDecisionState
    status: str
    expires_at: str
    slack_required: bool
    can_decide: bool
    choices: list[BotConnectionChoice]
    choices_truncated: bool
    target: BotConnectionAccess | None


class BotConnectionDecisionPage(BotOutput):
    items: list[BotConnectionDecisionView]
    next_cursor: int | None

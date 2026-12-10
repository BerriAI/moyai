"""The model requests a provider; only a person can grant an exact account."""

from typing import Annotated, Literal

from pydantic import Field, ValidationError
from pydantic_ai import DeferredToolRequests

from .bot_contracts import BotInput, BotOutput, BotPersonalConnectionGrant

ACCOUNT_TOOL = "request_bot_account"
# The accounts a bot can be given, which a personal GitLab sign-in is not.
BotAccountProvider = Literal["github", "google_calendar", "gmail", "slack"]


class BotAccountRequest(BotInput):
    provider: BotAccountProvider
    reason: str = Field(min_length=1, max_length=500)
    connection_id: str | None = Field(default=None, min_length=1, max_length=36)


def account_request(pending: DeferredToolRequests | None) -> BotAccountRequest | None:
    if not pending or pending.approvals or len(pending.calls) != 1 or pending.calls[0].tool_name != ACCOUNT_TOOL:
        return None
    try:
        return BotAccountRequest.model_validate(pending.calls[0].args_as_dict())
    except (ValueError, ValidationError):
        return None


class BotAccountGrant(BotPersonalConnectionGrant):
    action: Literal["grant"]
    tool_call_id: str = Field(min_length=1, max_length=256)


class BotAccountDecline(BotInput):
    action: Literal["decline"]
    tool_call_id: str = Field(min_length=1, max_length=256)


BotAccountDecision = Annotated[BotAccountGrant | BotAccountDecline, Field(discriminator="action")]


class BotAccountResolution(BotOutput):
    status: Literal["granted", "declined"]
    turn_id: str | None

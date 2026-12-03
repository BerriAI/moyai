"""Public settings omit all Slack tokens and application secrets."""

from typing import Literal

from pydantic import ConfigDict, Field, SecretStr

from .bot_authority import BotSlackSenderPolicy
from .bot_contracts import BotInput, BotOutput


class BotSlackConfigure(BotInput):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True, hide_input_in_errors=True)
    revision: int = Field(ge=1)
    app_id: str = Field(pattern=r"^A[A-Z0-9]{5,99}$")
    client_id: str = Field(pattern=r"^[0-9]+\.[0-9]+$", max_length=200)
    client_secret: SecretStr = Field(min_length=1, max_length=200)
    signing_secret: SecretStr = Field(min_length=1, max_length=200)


class BotSlackAction(BotInput):
    revision: int = Field(ge=1)


class BotSlackChannelSelection(BotSlackAction):
    channel_ids: list[str] = Field(max_length=100)
    acknowledge_channel_readers: bool = False


class BotSlackPolicySelection(BotSlackAction):
    sender_policy: BotSlackSenderPolicy
    acknowledge_shared_context: bool = False


class BotSlackView(BotOutput):
    bot_id: str
    revision: int
    can_authorize: bool
    can_configure: bool
    setup_available: bool
    configured: bool
    connected: bool
    app_id: str | None
    team_id: str | None
    team_name: str | None
    bot_user_id: str | None
    selected_channels: list[str]
    channel_acceptance_required: bool = False
    accepted_channels: list[str] = Field(default_factory=list)
    sender_policy: BotSlackSenderPolicy = "people_with_access"
    organization_policy_available: bool = False
    provisioning: Literal["manifest_oauth"] = "manifest_oauth"


class BotSlackSetup(BotOutput):
    manifest: str
    create_url: str
    redirect_url: str
    events_url: str


class BotSlackOAuthStart(BotOutput):
    url: str


class BotSlackChannel(BotOutput):
    id: str
    name: str
    private: bool
    joined: bool
    selected: bool


class BotSlackChannels(BotOutput):
    items: list[BotSlackChannel]
    next_cursor: str | None


class BotSlackHookResponse(BotOutput):
    accepted: bool = False
    challenge: str | None = None

"""Typed explicit messages; credentials and execution identity are never inputs."""

import re
from typing import Literal

from pydantic import ConfigDict, Field

from .bot_authority import BotSlackDestinationAcceptance, BotSlackPolicyAuthority
from .bot_contracts import BotInput, BotOutput
from .product_identity import ProductGrant

DM_ID = re.compile(r"D[A-Z0-9]{5,99}")


class BotSlackMessageInput(BotInput):
    recipient: str = Field(min_length=1, max_length=320)
    text: str = Field(min_length=1, max_length=30_000)
    thread_ts: str | None = Field(default=None, pattern=r"^[0-9]+\.[0-9]{6}$")


class BotSlackRecipient(BotOutput):
    recipient: str
    kind: Literal["user", "channel"]
    name: str


class BotSlackOutboundDestination(BotOutput):
    """Server-resolved destination frozen in the ordinary delivery ledger."""

    model_config = ConfigDict(extra="forbid", frozen=True)
    kind: Literal["outbound"] = "outbound"
    bot_id: str
    installation_id: str
    generation: int
    team_id: str
    channel: str
    thread_ts: str | None = None
    part: Literal[0] = 0
    operation_id: str
    recipient_id: str | None = None
    recipient_link: str | None = None
    recipient_grant: ProductGrant | None = None
    policy: BotSlackPolicyAuthority
    destination_acceptance: BotSlackDestinationAcceptance | None = None

    def identity(self, turn_id: str, *, part: int | None = None) -> str:
        return f"bot-slack:outbound:{turn_id}:{self.operation_id}"


BotSlackMessageStatus = Literal["queued", "uncertain", "sent", "rejected", "suppressed"]


class BotSlackMessageReceipt(BotOutput):
    operation_id: str
    recipient: str
    status: BotSlackMessageStatus
    channel: str | None = None
    ts: str | None = None
    error: str | None = None
    replayed: bool = False

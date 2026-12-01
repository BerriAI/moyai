"""Serializable bot authority. Only admission may issue these references."""

import hashlib
import json
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Literal

from .product_identity import ProductGrant

if TYPE_CHECKING:
    from .contracts import Grant


BotMemoryScope = Literal["audience", "bot"]


@dataclass(frozen=True)
class BotConnectionAuthority:
    id: str
    revision: int


@dataclass(frozen=True)
class BotPeerAuthority:
    id: str
    revision: int


@dataclass(frozen=True)
class BotPeerSource:
    source_bot_id: str
    source_turn_id: str
    grant: BotPeerAuthority
    path: list[str]


def bot_grants_key(
    grants: list["Grant"], resources: list[BotConnectionAuthority],
    peers: list[BotPeerAuthority] | None = None,
) -> str:
    """One stable identity for runtime and human access to a bot's saved context."""
    identity = [
        sorted((grant.id, grant.revision) for grant in grants),
        sorted((grant.id, grant.revision) for grant in resources),
    ]
    # Keep old receipts and namespaces byte-for-byte stable without peer grants.
    if peers:
        identity.append(sorted(("peer:" + grant.id, grant.revision) for grant in peers))
    return hashlib.sha256(json.dumps(identity).encode()).hexdigest()


def bot_memory_namespace(
    bot_id: str, audience: str, grants_key: str, memory_scope: BotMemoryScope = "audience",
) -> str:
    identity = hashlib.sha256(bot_id.encode()).hexdigest()
    if memory_scope == "bot":
        return f"bots/{identity}/shared-v1"
    audience_key = hashlib.sha256(audience.encode()).hexdigest()
    return f"bots/{identity}/{audience_key}/{grants_key}"


@dataclass(frozen=True)
class BotSlackSource:
    """Original verified ingress, retained by children and resumed work."""

    inbox_id: str
    thread_id: str
    installation_id: str
    installation_generation: int
    app_id: str
    team_id: str
    channel_id: str
    thread_ts: str
    message_ts: str
    user_id: str
    sender_link: str


@dataclass(frozen=True)
class BotExecutionAuthority:
    bot_id: str
    input_id: str
    settings_revision: int
    authority_revision: int
    sender_auth_version: int
    payer_id: str
    payer_auth_version: int
    payer_product_grant: ProductGrant | None
    resources: list[BotConnectionAuthority]
    # The server assigns this boundary; a Slack channel is not the bot's web chat.
    audience: str = "web"
    slack: BotSlackSource | None = None
    # Frozen at admission. Older receipts inherit their original turn's model.
    child_model: str | None = None
    peers: list[BotPeerAuthority] = field(default_factory=list)
    peer: BotPeerSource | None = None
    # Frozen at admission; missing on historical receipts preserves isolation.
    memory_scope: BotMemoryScope = "audience"

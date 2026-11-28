"""Serializable bot authority. Only admission may issue these references."""

from dataclasses import dataclass

from .product_identity import ProductGrant


@dataclass(frozen=True)
class BotConnectionAuthority:
    id: str
    revision: int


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

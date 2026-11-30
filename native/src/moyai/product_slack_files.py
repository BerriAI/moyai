"""Canonical verified Slack reads, retained as native uploads before admission."""

from __future__ import annotations

from types import SimpleNamespace
from typing import TYPE_CHECKING, Any

from app.slack_files import SlackFiles

from .input_attachments import attachment_capability as attachment_capability  # noqa: PLC0414 -- compatibility export
from .slack_input_files import SlackInputFiles

if TYPE_CHECKING:
    from .product_slack import ProductSlack


class FileConnectors:
    def __init__(self, slack: ProductSlack):
        self.service = slack.connections
        self.app = slack.app

    def slack_installation(self, *, connection=None):
        if self.app == "dot":
            return self.service.connectors.slack_installation(connection=connection, app="dot")
        return self.service.connectors.slack_installation(connection=connection)

    async def slack_bot_token(self):
        if self.app == "dot":
            return await self.service.execution.call(lambda bound: bound.slack_bot_token(app="dot"))
        return await self.service.execution.call(lambda bound: bound.slack_bot_token())

    async def request(self, *args, **kwargs):
        return await self.service.execution.call(lambda bound: bound.request(*args, **kwargs))


class ProductSlackFiles(SlackInputFiles):
    def __init__(self, slack: ProductSlack):
        self.slack = slack
        reader = SlackFiles(SimpleNamespace(
            settings=slack.settings, connectors=FileConnectors(slack),
            status=lambda **_: {"enabled": slack.settings.slack_bot_enabled},
        ))
        super().__init__(slack.runtime, reader, storage_limit_bytes=slack.settings.attachment_storage_limit_mb * 1024 * 1024)

    async def prepare(self, actor, principal, event: dict, provenance: dict) -> dict[str, Any]:
        return await self.prepare_input(
            actor.id, event, provenance,
            authorize=lambda: self.slack.product.identity.require_current(principal.grant),
        )

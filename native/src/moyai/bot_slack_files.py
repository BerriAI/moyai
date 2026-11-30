"""Per-bot credentials and source authorization around the shared file pipeline."""

from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace
from typing import TYPE_CHECKING

from app.config import Settings as ProductSettings
from app.connector_errors import ConnectorError
from app.slack_files import SlackFileError, SlackFiles
from fastapi import HTTPException
from slack_sdk.errors import SlackApiError
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession

from .background_stop import finish
from .bot_slack_inputs import BotSlackAttachments, VerifiedBotSlackInput
from .models import SlackInbox
from .slack_input_files import SlackInputFiles

if TYPE_CHECKING:
    from .runtime import Runtime


class BotSlackFileSource:
    """A source-bound SDK reader, never a connected account of the sender."""

    def __init__(self, runtime: Runtime, inbox_id: str, original: VerifiedBotSlackInput):
        self.runtime, self.database = runtime, runtime.database
        self.inbox_id, self.original = inbox_id, original

    async def check(self, db: AsyncSession | None = None) -> VerifiedBotSlackInput:
        if db is None:
            async with self.database.sessions() as transaction:
                return await self.check(transaction)
        inbox = await db.get(SlackInbox, self.inbox_id, populate_existing=True)
        if inbox is None or inbox.status != "bot_pending":
            raise PermissionError("This Slack input no longer accepts attachment reads.")
        current = await self.database.bot_slack_inputs.inspect(db, inbox)
        if current is None or current.message.command is not None or (
            current.app.id != self.original.app.id or current.app.generation != self.original.app.generation
            or current.actor.id != self.original.actor.id or current.actor.auth_version != self.original.actor.auth_version
            or current.sender.link != self.original.sender.link or current.message != self.original.message
            or current.bot.authority_revision != self.original.bot.authority_revision
        ):
            raise PermissionError("The original Slack input authority changed during attachment preparation.")
        return current

    async def slack_bot_token(self) -> str:
        async def rotate():
            async with self.database.sessions.begin() as db:
                current = await self.check(db)
                app = await self.database.bot_slack._app(db, current.bot.id, lock=True)
                if app.generation != self.original.app.generation:
                    raise PermissionError("The Slack installation changed before reading its file.")
                return await self.database.bot_slack.token(db, app)
        try:
            return await finish(asyncio.create_task(rotate()))
        except HTTPException as error:
            raise ConnectorError(
                "The bot's Slack file authorization is unavailable.",
                code="credential_unavailable", status_code=error.status_code, dispatched=False,
            ) from None

    async def request(self, method, endpoint, *, headers, params, allowed_errors):
        if method != "GET" or endpoint != "https://slack.com/api/files.info":
            raise ValueError("The bot file adapter only reads Slack file metadata.")
        await self.check()
        token = headers["Authorization"].removeprefix("Bearer ")
        try:
            result = await self.database.bot_slack.client(token).files_info(file=params["file"])
        except SlackApiError as error:
            if error.response.get("error") in allowed_errors:
                return error.response.data
            raise ConnectorError(
                "The Slack file metadata could not be read.", code=error.response.get("error", "unavailable"),
                status_code=error.response.status_code, dispatched=True, rejected=True,
                retryable=error.response.status_code >= 500,
                retry_after=error.response.headers.get("Retry-After"),
            ) from None
        await self.check()
        return result.data


class BotSlackFileReader(SlackFiles):
    def __init__(self, source: BotSlackFileSource):
        self.source = source
        # Preview extraction is local. Keep audio originals, but do not invoke
        # the legacy unmetered transcription gateway on the creator's behalf.
        limit = (
            source.runtime.product.settings.attachment_storage_limit_mb if source.runtime.product is not None
            else ProductSettings.model_fields["attachment_storage_limit_mb"].default
        )
        super().__init__(SimpleNamespace(
            connectors=source, settings=SimpleNamespace(
                attachment_storage_limit_mb=limit,
                litellm_api_base="", litellm_api_key="", audio_transcription_model="", audio_transcription_prompt="",
            ),
        ))

    async def verify_access(self, team):
        try:
            current = await self.source.check()
            if current.message.origin["team_id"] != team:
                raise PermissionError("The Slack workspace changed.")
        except (HTTPException, PermissionError):
            raise SlackFileError("access_changed") from None


class BotSlackFiles:
    def __init__(self, runtime: Runtime):
        self.runtime, self.database = runtime, runtime.database

    async def prepare(self, inbox_id: str) -> None:
        async with self.database.sessions() as db:
            inbox = await db.get(SlackInbox, inbox_id)
            if inbox is None or inbox.status != "bot_pending":
                return
            original = await self.database.bot_slack_inputs.inspect(db, inbox)
            if original is None or original.message.command is not None or not original.message.event.get("files"):
                return
            saved = self.database.bot_slack_inputs.envelope(inbox)
            if saved.attachments is not None:
                saved.attachments.check(original)
                return
        source = BotSlackFileSource(self.runtime, inbox_id, original)
        reader = BotSlackFileReader(source)
        files = SlackInputFiles(
            self.runtime, reader, storage_limit_bytes=reader.owner.settings.attachment_storage_limit_mb * 1024 * 1024,
        )
        prepared = await files.prepare_input(
            original.actor.id, original.message.event, original.message.origin, authorize=source.check,
            namespace=json.dumps(["bot-slack-files", original.app.id, original.app.generation, original.sender.link]),
        )
        captured = BotSlackAttachments(
            actor_id=original.actor.id, auth_version=original.actor.auth_version, sender_link=original.sender.link,
            installation_id=original.app.id, generation=original.app.generation, message_key=original.message.key,
            **prepared,
        )
        async with self.database._admission_session(None) as db:
            inbox = await db.get(SlackInbox, inbox_id, with_for_update=True, populate_existing=True)
            if inbox is None:
                raise PermissionError("The original Slack inbox is unavailable.")
            await db.execute(update(SlackInbox).where(SlackInbox.id == inbox_id).values(status=SlackInbox.status))
            await source.check(db)
            current = self.database.bot_slack_inputs.envelope(inbox)
            if current.attachments is not None and current.attachments != captured:
                raise HTTPException(409, "This Slack attachment receipt already contains a different read result.")
            current.attachments = captured
            inbox.payload = self.database.security.seal(current.model_dump_json())

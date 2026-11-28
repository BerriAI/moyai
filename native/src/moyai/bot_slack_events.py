"""Signed per-application intake into the existing durable Slack inbox.

Bot records use a separate pending state so the ordinary Slack dispatcher
cannot admit them using a deployment-wide Slack identity or token.
"""

from __future__ import annotations

import json
from collections.abc import Mapping
from typing import TYPE_CHECKING

from fastapi import HTTPException
from slack_sdk.signature import SignatureVerifier
from sqlalchemy import select, update
from sqlalchemy.exc import IntegrityError

from .bot_models import Bot
from .bot_slack_contracts import BotSlackHookResponse
from .bot_slack_models import BotSlackApp
from .models import SlackInbox

if TYPE_CHECKING:
    from .database import Database


class BotSlackEvents:
    def __init__(self, database: Database):
        self.database = database

    async def receive(self, bot_id: str, raw: bytes, headers: Mapping[str, str]) -> BotSlackHookResponse:
        if len(raw) > 256 * 1024:
            raise HTTPException(413, "Slack event is too large.")
        async with self.database.sessions() as db:
            saved = await db.get(BotSlackApp, bot_id)
            if saved is None:
                raise HTTPException(404, "Slack application not found.")
            credentials = json.loads(self.database.security.unseal(saved.credentials))
        try:
            valid = SignatureVerifier(credentials["signing_secret"]).is_valid_request(raw, dict(headers))
        except (ValueError, UnicodeDecodeError):
            valid = False
        if not valid:
            raise HTTPException(401, "Invalid Slack signature.")
        try:
            body = json.loads(raw)
        except (ValueError, UnicodeDecodeError):
            raise HTTPException(400, "Invalid Slack event.") from None
        if not isinstance(body, dict):
            raise HTTPException(400, "Invalid Slack event.")
        if body.get("type") == "url_verification":
            challenge = body.get("challenge")
            if not isinstance(challenge, str) or not 1 <= len(challenge) <= 4000:
                raise HTTPException(400, "Invalid Slack challenge.")
            return BotSlackHookResponse(challenge=challenge)
        if body.get("type") != "event_callback":
            return BotSlackHookResponse()
        if (
            body.get("api_app_id") != saved.app_id or body.get("team_id") != saved.team_id
            or saved.installation is None
        ):
            raise HTTPException(403, "This event does not belong to the installed Slack app and workspace.")
        event_id = body.get("event_id")
        if not isinstance(event_id, str) or not 1 <= len(event_id) <= 200:
            raise HTTPException(422, "Missing Slack event identity.")
        identity = self.database.security.object_id(json.dumps([saved.id, saved.generation, event_id]).encode())
        try:
            async with self.database.sessions.begin() as db:
                bot = await db.scalar(select(Bot).where(Bot.id == bot_id).with_for_update())
                if bot is None or bot.state != "active":
                    return BotSlackHookResponse()
                # Keep the same Bot -> installation lock order as settings.
                await db.execute(update(Bot).where(Bot.id == bot_id).values(revision=Bot.revision))
                app = await self.database.bot_slack._app(db, bot_id, lock=True)
                if (
                    app.id != saved.id or app.generation != saved.generation or app.revision != saved.revision
                    or app.installation is None
                ):
                    raise HTTPException(409, "The Slack installation changed before the event was saved.")
                if await db.get(SlackInbox, identity) is None:
                    db.add(SlackInbox(id=identity, status="bot_pending", payload=self.database.security.seal({
                        "installation_id": app.id, "bot_id": bot.id, "generation": app.generation,
                        "envelope": body,
                    })))
        except IntegrityError:
            # A concurrent retry may have committed this exact envelope.
            async with self.database.sessions() as db:
                if await db.get(SlackInbox, identity) is None:
                    raise
        return BotSlackHookResponse(accepted=True)

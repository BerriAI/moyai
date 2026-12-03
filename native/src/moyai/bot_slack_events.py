"""Signed per-application intake into the existing durable Slack inbox.

Bot records use a separate pending state so the ordinary Slack dispatcher
cannot admit them using a deployment-wide Slack identity or token.
"""

from __future__ import annotations

import json
from collections.abc import Mapping
from dataclasses import asdict
from typing import TYPE_CHECKING

from fastapi import HTTPException
from slack_sdk.signature import SignatureVerifier
from sqlalchemy import delete
from sqlalchemy.exc import IntegrityError

from .bot_models import Bot
from .bot_slack_contracts import BotSlackHookResponse
from .bot_slack_models import BotSlackApp, BotSlackAuthorization
from .models import SlackInbox, now
from .slack_messages import interaction_payload, navigation_action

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
            if saved is None or not saved.credentials:
                raise HTTPException(404, "Slack application not found.")
            credentials = json.loads(self.database.security.unseal(saved.credentials))
        try:
            valid = SignatureVerifier(credentials["signing_secret"]).is_valid_request(raw, dict(headers))
        except (ValueError, UnicodeDecodeError):
            valid = False
        if not valid:
            raise HTTPException(401, "Invalid Slack signature.")
        if headers.get("content-type", "").split(";", 1)[0].strip().lower() == "application/x-www-form-urlencoded":
            if len(raw) > 65536:
                raise HTTPException(413, "Slack interaction is too large.")
            payload = interaction_payload(raw)
            team = payload.get("team")
            if (
                saved.installation is None or payload.get("api_app_id") != saved.app_id
                or not isinstance(team, dict) or team.get("id") != saved.team_id
            ):
                raise HTTPException(403, "This interaction does not belong to the installed Slack app and workspace.")
            if not navigation_action(payload):
                raise HTTPException(409, "Review this action in Moyai.")
            # A URL button only navigates. The destination requires the signed-in
            # requester; no consent, inbox record or agent turn is created here.
            return BotSlackHookResponse()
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
        event = body.get("event")
        if isinstance(event, dict) and event.get("type") in {"app_uninstalled", "tokens_revoked"}:
            return await self.lifecycle(saved, body)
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
                bot = await db.get(Bot, bot_id)
                if bot is None or bot.state != "active":
                    return BotSlackHookResponse()
                # Intake records provenance, not execution authority. Do not
                # wait for configuration/refresh row locks before acknowledging
                # Slack. Admission must recheck this exact installation epoch.
                app = await db.get(BotSlackApp, bot_id)
                if (
                    app is None or app.id != saved.id
                    or app.generation != saved.generation or app.revision != saved.revision
                    or app.installation is None
                ):
                    raise HTTPException(409, "The Slack installation changed before the event was saved.")
                if await db.get(SlackInbox, identity) is None:
                    acceptance = None
                    channel = event.get("channel") if isinstance(event, dict) else None
                    if isinstance(channel, str):
                        try:
                            acceptance = await self.database.bot_slack.destinations.current(db, app, channel)
                        except PermissionError:
                            pass  # Admission rejects it; a later consent cannot broaden this envelope.
                    db.add(SlackInbox(id=identity, status="bot_pending", payload=self.database.security.seal({
                        "installation_id": app.id, "bot_id": bot.id, "generation": app.generation,
                        "destination_acceptance": asdict(acceptance) if acceptance else None,
                        "envelope": body,
                    })))
        except IntegrityError:
            # A concurrent retry may have committed this exact envelope.
            async with self.database.sessions() as db:
                if await db.get(SlackInbox, identity) is None:
                    raise
        return BotSlackHookResponse(accepted=True)

    async def lifecycle(self, saved: BotSlackApp, body: dict) -> BotSlackHookResponse:
        """Only signed provider revocation can remove an installation here.

        Slack can deliver revocation/uninstall events in either order. Retain a
        receipt independent of generation so retries still acknowledge after
        credentials have been removed. Older events cannot revoke a later install.
        """
        event_id = body.get("event_id")
        if not isinstance(event_id, str) or not 1 <= len(event_id) <= 200 or body.get("api_app_id") != saved.app_id:
            raise HTTPException(422, "Invalid Slack lifecycle event.")
        identity = self.database.security.object_id(json.dumps([saved.id, "lifecycle", event_id]).encode())
        async with self.database.sessions.begin() as db:
            app = await self.database.bot_slack._app(db, saved.bot_id, lock=True)
            if await db.get(SlackInbox, identity):
                return BotSlackHookResponse(accepted=True)
            if (
                app.id != saved.id or app.generation != saved.generation or app.revision != saved.revision
                or app.credentials != saved.credentials
            ):
                raise HTTPException(409, "The Slack installation changed before revocation was saved.")
            event = body["event"]
            if app.installation is None:
                return BotSlackHookResponse()
            if body.get("team_id") != app.team_id or body.get("api_app_id") != app.app_id:
                raise HTTPException(403, "This lifecycle event belongs to another Slack installation.")
            installation = self.database.bot_slack.installed(app)
            stamp = body.get("event_time")
            if type(stamp) is not int or stamp < int(installation.installed_at):
                return BotSlackHookResponse()
            if event["type"] == "tokens_revoked":
                revoked = event.get("tokens")
                if not isinstance(revoked, dict) or not isinstance(revoked.get("bot"), list):
                    return BotSlackHookResponse()
                if app.bot_user_id not in revoked["bot"]:
                    return BotSlackHookResponse()
            # The signed provider event is the audit source. Do not attribute
            # provider revocation to the creator's interactive sign-in.
            db.add(SlackInbox(id=identity, status="bot_disconnected", payload=self.database.security.seal({
                "installation_id": app.id, "bot_id": app.bot_id, "generation": app.generation, "envelope": body,
            })))
            app.installation, app.team_id, app.bot_user_id = None, None, None
            app.generation += 1
            app.revision += 1
            app.channels, app.updated_at = "[]", now()
            await db.execute(delete(BotSlackAuthorization).where(BotSlackAuthorization.bot_id == app.bot_id))
        return BotSlackHookResponse(accepted=True)

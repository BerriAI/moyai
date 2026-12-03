"""Slack SDK OAuth and tokens behind bot-owned, revocable installation records.

This module owns installation, not agent execution or personal tool accounts.
The SDK owns OAuth URL construction, token shapes, rotation, and Web API calls.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import secrets
import time
from typing import TYPE_CHECKING
from urllib.parse import urlencode, urlsplit

from aiohttp import ClientError
from app.public_url import app_path, origin
from fastapi import HTTPException
from slack_sdk.errors import SlackApiError, SlackTokenRotationError
from slack_sdk.oauth import AuthorizeUrlGenerator
from slack_sdk.oauth.installation_store import Installation
from slack_sdk.oauth.token_rotation.async_rotator import AsyncTokenRotator
from slack_sdk.web.async_client import AsyncWebClient
from sqlalchemy import delete, select, update
from sqlalchemy.exc import IntegrityError

from .background_stop import finish
from .bot_models import Bot
from .bot_slack_contracts import (
    BotSlackAction,
    BotSlackChannel,
    BotSlackChannels,
    BotSlackChannelSelection,
    BotSlackConfigure,
    BotSlackPolicySelection,
    BotSlackSetup,
    BotSlackView,
)
from .bot_slack_destinations import BotSlackDestinations
from .bot_slack_models import BotSlackApp, BotSlackAuthorization
from .bot_slack_policy import BotSlackPolicies
from .models import User, now

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

    from .database import Database

SCOPES = (
    "app_mentions:read", "chat:write", "channels:read", "channels:join",
    "channels:history", "groups:read", "groups:history", "im:history", "im:read",
    "users:read", "users:read.email",
    "files:read",
)
STATE_PREFIX = "bot-slack:"
CALLBACK = "/oauth/bots/slack/callback"


def digest(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


class BotSlackInstallations:
    def __init__(self, database: Database):
        self.database = database
        self.policies = BotSlackPolicies(database)
        self.destinations = BotSlackDestinations(database)

    def client(self, token: str | None = None) -> AsyncWebClient:
        # Writes can succeed even if their response is lost. Do not replay them.
        return AsyncWebClient(token=token, timeout=15, retry_handlers=[])

    def public_url(self) -> str:
        value = self.database.settings.public_url
        parsed = urlsplit(value)
        if parsed.scheme != "https" or not parsed.netloc or parsed.username or parsed.query or parsed.fragment:
            raise HTTPException(409, "Set this deployment's public HTTPS URL before connecting a Slack bot.")
        return value

    def configured_url(self) -> bool:
        try:
            self.public_url()
            return True
        except HTTPException:
            return False

    async def _require(
        self, db: AsyncSession, actor: User, bot_id: str, *, owner: bool = False, lock: bool = False,
    ) -> Bot:
        bot = await self.database.bots.require(db, actor, bot_id, "configure", lock=lock)
        if owner and actor.id != bot.owner_id:
            raise HTTPException(403, "Only the bot's creator can authorize its Slack application.")
        return bot

    async def _app(self, db: AsyncSession, bot_id: str, *, lock: bool = False) -> BotSlackApp:
        query = select(BotSlackApp).where(BotSlackApp.bot_id == bot_id).execution_options(populate_existing=True)
        app = await db.scalar(query.with_for_update() if lock else query)
        if app is None:
            raise HTTPException(409, "Configure this bot's Slack app first.")
        if lock:
            await db.execute(update(BotSlackApp).where(
                BotSlackApp.bot_id == bot_id,
            ).values(revision=BotSlackApp.revision))
            await db.refresh(app)
        return app

    def installed(self, app: BotSlackApp) -> Installation:
        if not app.installation:
            raise HTTPException(409, "Add this bot to Slack first.")
        value = Installation(**json.loads(self.database.security.unseal(app.installation)))
        if (
            value.app_id != app.app_id or value.team_id != app.team_id
            or value.bot_user_id != app.bot_user_id or not value.bot_token
        ):
            raise PermissionError("The bot's Slack installation identity changed.")
        return value

    async def _view(self, db: AsyncSession, actor: User, bot: Bot, app: BotSlackApp | None) -> BotSlackView:
        installation = self.installed(app) if app and app.installation else None
        required = await self.destinations.required(db, bot.id)
        channels = json.loads(app.channels) if app else []
        accepted = []
        if app and required:
            for channel in channels:
                try:
                    if await self.destinations.current(db, app, channel) is not None:
                        accepted.append(channel)
                except PermissionError:
                    pass
        return BotSlackView(
            bot_id=bot.id, revision=bot.revision,
            can_authorize=actor.id == bot.owner_id, can_configure=True,
            setup_available=self.configured_url(), configured=app is not None,
            connected=installation is not None, app_id=app.app_id if app else None,
            team_id=app.team_id if app else None,
            team_name=installation.team_name if installation else None,
            bot_user_id=app.bot_user_id if app else None,
            selected_channels=channels,
            channel_acceptance_required=required, accepted_channels=accepted,
            sender_policy=(await self.policies.current(db, bot.id)).sender_policy,
            organization_policy_available=self.policies.organization_enabled,
        )

    async def view(self, actor: User, bot_id: str) -> BotSlackView:
        async with self.database.sessions.begin() as db:
            bot = await self._require(db, actor, bot_id)
            return await self._view(db, actor, bot, await db.get(BotSlackApp, bot.id))

    async def select_policy(self, actor: User, bot_id: str, body: BotSlackPolicySelection) -> BotSlackView:
        async with self.database.sessions.begin() as db:
            bot = await self._require(db, actor, bot_id, lock=True)
            if bot.state == "archived":
                raise HTTPException(409, "Unarchive this bot before changing Slack access.")
            await self.policies.select(db, actor, bot, body)
            return await self._view(db, actor, bot, await db.get(BotSlackApp, bot.id))

    async def setup(self, actor: User, bot_id: str) -> BotSlackSetup:
        url = self.public_url()
        async with self.database.sessions.begin() as db:
            bot = await self._require(db, actor, bot_id, owner=True)
            redirect = origin(url) + app_path(url, CALLBACK)
            events = origin(url) + app_path(url, f"/hooks/bots/{bot.id}/slack")
            manifest = json.dumps({
                "display_information": {"name": bot.name[:35], "description": bot.description[:140] or "A Moyai bot"},
                "features": {
                    "bot_user": {"display_name": bot.name[:80], "always_online": False},
                    "app_home": {"messages_tab_enabled": True, "messages_tab_read_only_enabled": False},
                },
                "oauth_config": {"redirect_urls": [redirect], "scopes": {"bot": list(SCOPES)}},
                "settings": {
                    "interactivity": {"is_enabled": True, "request_url": events},
                    # Slack supplies the signing secret after app creation.
                    # Configure event subscriptions only after saving it here,
                    # when this endpoint can verify Slack's signed challenge.
                    "org_deploy_enabled": False, "socket_mode_enabled": False,
                    "token_rotation_enabled": True,
                },
            }, ensure_ascii=False, indent=2)
            return BotSlackSetup(
                manifest=manifest, create_url="https://api.slack.com/apps?" + urlencode({"new_app": 1, "manifest_json": manifest}),
                redirect_url=redirect, events_url=events,
            )

    async def configure(self, actor: User, bot_id: str, body: BotSlackConfigure) -> BotSlackView:
        self.public_url()
        try:
            async with self.database.sessions.begin() as db:
                bot = await self._require(db, actor, bot_id, owner=True, lock=True)
                app = await db.get(BotSlackApp, bot.id)
                if app and app.installation:
                    raise HTTPException(409, "Disconnect the installed Slack app before replacing its credentials.")
                if await db.scalar(select(BotSlackApp.bot_id).where(
                    BotSlackApp.app_id == body.app_id, BotSlackApp.bot_id != bot.id,
                )):
                    raise HTTPException(409, "This Slack app already belongs to another bot. Create a distinct app.")
                await self.database.bots._advance(db, bot, body.revision, authority=True)
                if app is None:
                    app = BotSlackApp(bot_id=bot.id)
                    db.add(app)
                else:
                    app.revision += 1
                    app.generation += 1
                app.app_id, app.client_id = body.app_id, body.client_id
                app.credentials = self.database.security.seal({
                    "client_secret": body.client_secret.get_secret_value(),
                    "signing_secret": body.signing_secret.get_secret_value(),
                })
                app.updated_at = now()
                await db.execute(delete(BotSlackAuthorization).where(BotSlackAuthorization.bot_id == bot.id))
                self.database.bots._change(db, actor, bot, "slack_configure", json.dumps({"app_id": app.app_id}))
                await db.flush()
                return await self._view(db, actor, bot, app)
        except IntegrityError:
            raise HTTPException(409, "This Slack app already belongs to another bot.") from None

    async def start(self, actor: User, bot_id: str, body: BotSlackAction, browser_session: str) -> str:
        url = self.public_url()
        redirect = origin(url) + app_path(url, CALLBACK)
        if not browser_session:
            raise HTTPException(401, "Sign in again before authorizing Slack.")
        async with self.database.sessions.begin() as db:
            bot = await self._require(db, actor, bot_id, owner=True, lock=True)
            if bot.state == "archived":
                raise HTTPException(409, "Unarchive this bot before connecting Slack.")
            if bot.revision != body.revision:
                raise HTTPException(409, "This bot changed. Refresh before authorizing Slack.")
            app = await self._app(db, bot.id, lock=True)
            # Fence parallel starts on SQLite as well as PostgreSQL.
            await db.execute(update(BotSlackApp).where(BotSlackApp.bot_id == bot.id).values(revision=BotSlackApp.revision))
            state = STATE_PREFIX + secrets.token_urlsafe(32)
            grant = await self.database._actor_product_grant(db, actor)
            await db.execute(delete(BotSlackAuthorization).where(
                (BotSlackAuthorization.bot_id == bot.id) | (BotSlackAuthorization.expires_at < int(time.time())),
            ))
            db.add(BotSlackAuthorization(
                state_hash=digest(state), bot_id=bot.id, owner_id=actor.id, auth_version=actor.auth_version,
                product_version=grant.authority_version if grant else None,
                session_hash=digest(browser_session), app_revision=app.revision, expires_at=int(time.time()) + 600,
            ))
            return AuthorizeUrlGenerator(client_id=app.client_id, scopes=SCOPES, redirect_uri=redirect).generate(state)

    async def complete(
        self, actor: User, state: str, code: str, error: str, browser_session: str,
    ) -> tuple[str | None, str]:
        async with self.database.sessions.begin() as db:
            await self.database.bots._actor(db, actor, lock=True)
            grant = await self.database._actor_product_grant(db, actor)
            pending = (await db.execute(delete(BotSlackAuthorization).where(
                BotSlackAuthorization.state_hash == digest(state),
                BotSlackAuthorization.owner_id == actor.id,
                BotSlackAuthorization.auth_version == actor.auth_version,
                BotSlackAuthorization.session_hash == digest(browser_session),
                BotSlackAuthorization.expires_at > int(time.time()),
            ).returning(BotSlackAuthorization))).scalar_one_or_none()
            if pending is None:
                return None, "expired"
            if pending.product_version != (grant.authority_version if grant else None):
                return pending.bot_id, "expired"
            bot = await self._require(db, actor, pending.bot_id, owner=True)
            app = await self._app(db, bot.id)
            if bot.state == "archived" or app.revision != pending.app_revision:
                return bot.id, "expired"
            credentials = json.loads(self.database.security.unseal(app.credentials))
        if error or not code:
            return bot.id, "cancelled"
        try:
            result = await self.client().oauth_v2_access(
                client_id=app.client_id, client_secret=credentials["client_secret"],
                code=code, redirect_uri=origin(self.public_url()) + app_path(self.public_url(), CALLBACK),
            )
            team = result.get("team") or {}
            scopes = set((result.get("scope") or "").split(","))
            if (
                result.get("app_id") != app.app_id or result.get("token_type") != "bot"
                or result.get("is_enterprise_install") or not team.get("id")
                or not result.get("bot_user_id") or not result.get("access_token")
                or not set(SCOPES).issubset(scopes)
            ):
                return bot.id, "invalid_installation"
            auth = await self.client(result["access_token"]).auth_test()
            if (
                auth.get("team_id") != team["id"] or auth.get("user_id") != result["bot_user_id"]
                or not auth.get("bot_id")
            ):
                return bot.id, "invalid_installation"
            installation = Installation(
                app_id=app.app_id, team_id=team["id"], team_name=team.get("name"),
                enterprise_id=(result.get("enterprise") or {}).get("id"),
                bot_token=result["access_token"], bot_user_id=result["bot_user_id"], bot_id=auth["bot_id"],
                bot_scopes=list(scopes), bot_refresh_token=result.get("refresh_token"),
                bot_token_expires_in=result.get("expires_in"), user_id=(result.get("authed_user") or {})["id"],
                token_type="bot", is_enterprise_install=False,
            )
        except (SlackApiError, ClientError, TimeoutError, OSError, KeyError, TypeError, ValueError):
            return bot.id, "failed"
        async with self.database.sessions.begin() as db:
            bot = await self._require(db, actor, bot.id, owner=True, lock=True)
            app = await self._app(db, bot.id, lock=True)
            grant = await self.database._actor_product_grant(db, actor)
            if (
                bot.state == "archived" or app.revision != pending.app_revision
                or pending.product_version != (grant.authority_version if grant else None)
            ):
                return bot.id, "expired"
            await self.database.bots._advance(db, bot, bot.revision, authority=True)
            runtime_state = await self.database.bot_execution.initialize(db, actor, bot)
            await self.database.bot_execution.payer(db, runtime_state)
            # Match the SDK's file store serialization (numeric expiry times).
            app.installation = self.database.security.seal(vars(installation))
            app.team_id, app.bot_user_id = installation.team_id, installation.bot_user_id
            app.revision += 1
            app.generation += 1
            app.channels, app.updated_at = "[]", now()
            self.database.bots._change(db, actor, bot, "slack_install", json.dumps({
                "app_id": app.app_id, "team_id": app.team_id, "generation": app.generation,
            }))
            return bot.id, "connected"

    async def token(self, db: AsyncSession, app: BotSlackApp) -> str:
        """Caller holds the installation row lock through refresh and persistence."""
        installation = self.installed(app)
        credentials = json.loads(self.database.security.unseal(app.credentials))
        try:
            rotated = await AsyncTokenRotator(
                client_id=app.client_id, client_secret=credentials["client_secret"], client=self.client(),
            ).perform_token_rotation(installation=installation, minutes_before_expiration=5)
        except (SlackApiError, SlackTokenRotationError) as error:
            response = error.api_error.response if isinstance(error, SlackTokenRotationError) else error.response
            if response.status_code >= 500 or response.status_code == 429 or response.get("error") == "ratelimited":
                raise HTTPException(
                    503, "Slack authorization is temporarily unavailable. Try again.",
                    headers={"Retry-After": str(response.headers.get("Retry-After", "30"))},
                ) from None
            raise HTTPException(409, "Slack authorization needs attention. Reinstall this bot's app.") from None
        except (ClientError, TimeoutError, OSError):
            raise HTTPException(503, "Slack authorization is temporarily unavailable. Try again.") from None
        if rotated is not None:
            installation = rotated
            app.installation = self.database.security.seal(vars(installation))
            await db.flush()
        if not installation.bot_token or (
            installation.bot_token_expires_at is not None and installation.bot_token_expires_at <= time.time()
        ):
            raise HTTPException(409, "Slack authorization expired. Reinstall this bot's app.")
        return installation.bot_token

    async def connected(
        self, actor: User, bot_id: str, *, revision: int | None = None,
    ) -> tuple[BotSlackApp, str]:
        # Rotating refresh tokens are consumed once. Finish committing their
        # replacement even when the requesting browser disconnects.
        return await finish(asyncio.create_task(self._connected(actor, bot_id, revision=revision)))

    async def _connected(
        self, actor: User, bot_id: str, *, revision: int | None,
    ) -> tuple[BotSlackApp, str]:
        async with self.database.sessions.begin() as db:
            bot = await self._require(db, actor, bot_id, lock=True)
            if bot.state == "archived" or (revision is not None and bot.revision != revision):
                raise HTTPException(409, "This bot changed. Refresh before configuring Slack.")
            app = await self._app(db, bot_id, lock=True)
            token = await self.token(db, app)
        return app, token

    async def channels(self, actor: User, bot_id: str, cursor: str = "") -> BotSlackChannels:
        app, token = await self.connected(actor, bot_id)
        selected = set(json.loads(app.channels))
        try:
            result = await self.client(token).conversations_list(
                cursor=cursor, limit=200, exclude_archived=True, types="public_channel,private_channel",
            )
        except (SlackApiError, ClientError, TimeoutError, OSError):
            raise HTTPException(502, "Slack channels could not be loaded. Try again.") from None
        async with self.database.sessions.begin() as db:
            await self._require(db, actor, bot_id)
            if (await self._app(db, bot_id)).generation != app.generation:
                raise HTTPException(409, "This Slack installation changed. Refresh its channels.")
        return BotSlackChannels(items=[
            BotSlackChannel(
                id=row["id"], name=row["name"], private=bool(row.get("is_private")),
                joined=bool(row.get("is_member")), selected=row["id"] in selected,
            ) for row in result.get("channels", [])
        ], next_cursor=(result.get("response_metadata") or {}).get("next_cursor") or None)

    async def select_channels(self, actor: User, bot_id: str, body: BotSlackChannelSelection) -> BotSlackView:
        import re

        if len(set(body.channel_ids)) != len(body.channel_ids) or any(
            not re.fullmatch(r"[CG][A-Z0-9]{5,99}", value) for value in body.channel_ids
        ):
            raise HTTPException(422, "Select distinct Slack channel IDs.")
        async def current(db: AsyncSession, *, expected: BotSlackApp | None = None) -> tuple[Bot, BotSlackApp]:
            bot = await self._require(db, actor, bot_id, lock=True)
            app = await self._app(db, bot_id, lock=True)
            if (
                bot.revision != body.revision or bot.state == "archived" or app.installation is None
                or (expected is not None and (
                    app.id != expected.id or app.generation != expected.generation or app.revision != expected.revision
                ))
            ):
                raise HTTPException(409, "This Slack installation changed. Refresh before saving channels.")
            if (
                body.channel_ids and await self.destinations.required(db, bot_id)
                and not body.acknowledge_channel_readers
            ):
                raise HTTPException(422, "Confirm that shared bot context may reach these channels' current and future readers.")
            return bot, app

        # Check acknowledgement before any provider operation. Token rotation
        # remains owned by the existing credential adapter.
        async with self.database.sessions.begin() as db:
            await current(db)
        app, token = await self.connected(actor, bot_id, revision=body.revision)
        client = self.client(token)
        try:
            for identity in body.channel_ids:
                async with self.database.sessions.begin() as db:
                    await current(db, expected=app)
                result = await client.conversations_info(channel=identity)
                channel = result.get("channel") or {}
                if channel.get("id") != identity:
                    raise HTTPException(502, "Slack did not return the selected channel.")
                if channel.get("is_archived"):
                    raise HTTPException(409, "Choose an active Slack channel.")
                if any(channel.get(key) for key in ("is_shared", "is_ext_shared", "is_org_shared", "is_pending_ext_shared")):
                    raise HTTPException(409, "Shared Slack channels are not supported for bot destinations.")
                if not channel.get("is_member"):
                    if channel.get("is_private"):
                        raise HTTPException(409, "Invite the bot to private channels in Slack before selecting them.")
                    async with self.database.sessions.begin() as db:
                        await current(db, expected=app)
                    # Revocation fences subsequent dispatch, not a join already
                    # sent. No database lock spans Slack I/O.
                    result = await client.conversations_join(channel=identity)
                    if (result.get("channel") or {}).get("id") != identity:
                        raise HTTPException(409, "Slack did not confirm the selected channel.")
        except (SlackApiError, ClientError, TimeoutError, OSError):
            raise HTTPException(502, "Slack could not confirm all channels. Check its membership and try again.") from None
        async with self.database.sessions.begin() as db:
            bot, app = await current(db, expected=app)
            await self.database.bots._advance(db, bot, body.revision, authority=True)
            app.channels = json.dumps(body.channel_ids)
            app.updated_at = now()
            self.database.bots._change(db, actor, bot, "slack_channels", json.dumps(
                self.destinations.configuration(app, body.channel_ids, accepted=body.acknowledge_channel_readers),
            ))
            await db.flush()
            return await self._view(db, actor, bot, app)

    async def disconnect(self, actor: User, bot_id: str, body: BotSlackAction) -> BotSlackView:
        # This removes local credentials and authority. Remote uninstallation is
        # a separate Slack action, never claimed by a successful local update.
        async with self.database.sessions.begin() as db:
            bot = await self._require(db, actor, bot_id, lock=True)
            app = await self._app(db, bot_id, lock=True)
            await self.database.bots._advance(db, bot, body.revision, authority=True)
            app.installation, app.team_id, app.bot_user_id = None, None, None
            app.generation += 1
            app.revision += 1
            app.channels, app.updated_at = "[]", now()
            await db.execute(delete(BotSlackAuthorization).where(BotSlackAuthorization.bot_id == bot_id))
            self.database.bots._change(db, actor, bot, "slack_disconnect", json.dumps({"app_id": app.app_id}))
            return await self._view(db, actor, bot, app)

"""Per-installation profile observations using the canonical identity policy."""

from __future__ import annotations

import asyncio
import re
import time
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import TYPE_CHECKING, Any, cast

from aiohttp import ClientError
from app.database import Row
from app.db import Store
from app.identities import PROFILE_REFRESH_SECONDS, profile_fields, record_profile_in
from fastapi import HTTPException
from slack_sdk.errors import SlackApiError
from sqlalchemy import select, text, update

from .background_stop import finish
from .bot_models import Bot
from .bot_slack_models import BotSlackApp, BotSlackInboxSchedule
from .gateway_login import FLOW_SECONDS, chat_link, signed_in
from .models import SlackInbox, now

if TYPE_CHECKING:
    from .database import Database
    from .product_identity import ProductIdentityAdapter


class ProfileConnection:
    """Finite canonical profile/link queries on the existing native transaction."""

    def __init__(self, session: Any, identity: ProductIdentityAdapter):
        self.session, self.identity = session, identity

    def execute(self, statement: str, parameters=()):
        # These policy helpers use only users and the link audit. Preserve all
        # literals, bind values and query logic in their canonical implementation.
        from app.database import SQL_PARTS
        parts, index, values = SQL_PARTS.split(statement), 0, {}
        for position in range(0, len(parts), 2):
            part = re.sub(r"\b(users|identity_audit)\b", lambda m: self.identity._table(m[0]), parts[position])
            chunks = part.split("?")
            bound = chunks[0]
            for chunk in chunks[1:]:
                values[f"p{index}"] = parameters[index]
                bound += f":p{index}" + chunk
                index += 1
            parts[position] = bound
        if index != len(parameters):
            raise ValueError("The canonical profile query parameters changed.")
        result = self.session.execute(text("".join(parts)), values)
        if not result.returns_rows:
            return result
        rows = [Row(list(result.keys()), tuple(row)) for row in result]
        return SimpleNamespace(fetchone=lambda: rows[0] if rows else None, fetchall=lambda: rows)


def sender_of(envelope: dict[str, Any]) -> str:
    return f"slack:{envelope.get('team_id')}:{(envelope.get('event') or {}).get('user')}"


class BotSlackProfiles:
    def __init__(self, database: Database):
        self.database = database

    async def refresh(self, inbox_id: str, *, force: bool = False) -> None:
        identity = self.database._identity()
        gateway = identity.settings.gateway_only()
        if not gateway and not identity.settings.slack_identity_linking_enabled:
            raise HTTPException(403, "Slack identity linking is disabled.")
        async with self.database.sessions() as db:
            inbox = await db.get(SlackInbox, inbox_id)
            if inbox is None or inbox.status not in {"bot_pending", "bot_admitted", "bot_controlled"}:
                return
            saved = self.database.bot_slack_inputs.envelope(inbox)
            app = await db.get(BotSlackApp, saved.bot_id)
            if app is None:
                raise PermissionError("The bot Slack installation is unavailable.")
            host, message = self.database.bot_slack_inputs.message(saved, app)
            if message is None:
                return
            self.database.bot_slack_inputs.channel(app, message)
            bot = await db.get(Bot, saved.bot_id)
            thread = await self.database.bot_slack_inputs.thread(db, app, message)
            if bot is None or bot.state != "active" or not host.accepts(message.source, subscribed=thread is not None):
                return
        if gateway:  # No profile is read: a sender is whoever signed in from the bot's link.
            return await self.sign_in(inbox_id, saved, message) if inbox.status == "bot_pending" else None
        await self.refresh_user(
            saved.bot_id, saved.installation_id, saved.generation,
            message.origin["team_id"], message.origin["user_id"], force=force,
        )

    async def sign_in(self, inbox_id: str, saved: Any, message: Any) -> None:
        """A sender who has not signed in from the bot's link is shown it, where nobody else sees it.

        Their message is then held (``bot_held``), which nothing reads again by itself. Only that sign-in brings it
        back (release), and only until ten minutes after it was sent. A message that did not address the bot gets
        no link and is not held.
        """
        identity, origin = self.database._identity(), message.origin
        sender_id, until = sender_of(saved.envelope), float(origin["message_ts"]) + FLOW_SECONDS
        latest = text(f"SELECT COALESCE(MAX(id),0) FROM {identity._table('identity_audit')} WHERE source_id=:id")
        async with self.database.sessions() as db:
            # The audit row is read first: a sign-in before this read shows in the account, and one after it moves the row.
            audit = await db.scalar(latest, {"id": sender_id})
            account = await identity.gateway_account(db, sender_id)
        if account and await signed_in(self.database, account):
            return
        # Slack delivers a mention in a channel as a message and as a mention; the link goes out for one of them.
        if until <= time.time() or not (message.direct or message.event.get("type") == "app_mention"):
            raise HTTPException(403, "This Slack sender has not signed in.")

        async def token() -> str:
            async with self.database.sessions.begin() as db:
                app = await self.database.bot_slack._app(db, saved.bot_id, lock=True)
                if app.id != saved.installation_id or app.generation != saved.generation:
                    raise PermissionError("The Slack installation changed before the sign-in link was sent.")
                return await self.database.bot_slack.token(db, app)

        # A rotating refresh token must commit even if its caller is cancelled. When Slack does not take the link,
        # the input stays as it is and is read again while a link can still work.
        await self.database.bot_slack.client(await finish(asyncio.create_task(token()))).chat_postEphemeral(
            channel=origin["channel_id"], user=origin["user_id"],
            # Slack shows a private reply in a thread only once that thread exists.
            thread_ts=origin["thread_ts"] if origin["thread_ts"] != origin["message_ts"] else None,
            text=f"<{chat_link(self.database, sender_id, audit)}|Sign in with LiteLLM Gateway> to use this bot from "
                 "Slack. Open the link within ten minutes; it works once. I then answer what you sent.",
        )
        async with self.database.sessions.begin() as db:
            await db.execute(update(SlackInbox).where(SlackInbox.id == inbox_id, SlackInbox.status == "bot_pending").values(status="bot_held"))
            await db.execute(update(BotSlackInboxSchedule).where(BotSlackInboxSchedule.inbox_id == inbox_id).values(
                next_attempt=datetime.fromtimestamp(until, UTC).isoformat(),
            ))
        # The link works only while the sender's latest audit row is the one it was made after. A sign-in or sign-out
        # that moved the row while this message was being read found nothing of it held, and the link just sent is
        # dead. So the message is brought back here and read again: taken up, or shown a link that works.
        async with self.database.sessions() as db:
            moved = audit != await db.scalar(latest, {"id": sender_id})
        if moved:
            await self.release(sender_id)
            await self.sign_in(inbox_id, saved, message)

    async def release(self, sender_id: str) -> int:
        """Bring back now the inputs held for this sender's sign-in whose wait is not over. The answer is how many."""
        async with self.database.sessions.begin() as db:
            # Locked, so that every input counted here does come back: nothing else can finish one meanwhile.
            held = await db.scalars(select(SlackInbox).join(
                BotSlackInboxSchedule, BotSlackInboxSchedule.inbox_id == SlackInbox.id,
            ).where(SlackInbox.status == "bot_held", BotSlackInboxSchedule.next_attempt > now()).with_for_update(of=SlackInbox))
            waiting = [row.id for row in held if sender_of(self.database.bot_slack_inputs.envelope(row).envelope) == sender_id]
            await db.execute(update(SlackInbox).where(SlackInbox.id.in_(waiting)).values(status="bot_pending"))
            await db.execute(update(BotSlackInboxSchedule).where(BotSlackInboxSchedule.inbox_id.in_(waiting)).values(next_attempt=""))
        return len(waiting)

    async def refresh_user(
        self, bot_id: str, installation_id: str, generation: int, team_id: str, user_id: str,
        *, force: bool = False,
    ) -> None:
        """Refresh one identity through this bot's installation, without fabricating ingress.

        Callers own input/output authorization. This only records a provider
        observation through the canonical identity writer; it grants no access.
        """
        identity = self.database._identity()
        if not identity.settings.slack_identity_linking_enabled:
            raise HTTPException(403, "Slack identity linking is disabled.")
        async with self.database.sessions() as db:
            source_id = f"slack:{team_id}:{user_id}"
            row = (await db.execute(text(
                f"SELECT * FROM {identity._table('users')} WHERE id=:id AND kind='slack'",
            ), {"id": source_id})).mappings().first()
            before = (datetime.now(UTC) - timedelta(seconds=PROFILE_REFRESH_SECONDS)).isoformat()
            if (
                row is not None and not force
                and row.get("profile_next_check", 0) > time.time() and row.get("profile_checked_at", "") > before
            ):
                return
            previous = dict(row) if row is not None else None

        async def credentials():
            async with self.database.sessions.begin() as db:
                current = await self.database.bot_slack._app(db, bot_id, lock=True)
                if current.id != installation_id or current.generation != generation:
                    raise PermissionError("The Slack installation changed before profile refresh.")
                token = await self.database.bot_slack.token(db, current)
                installed = self.database.bot_slack.installed(current)
                if not {"users:read", "users:read.email"}.issubset(installed.bot_scopes or []):
                    raise HTTPException(409, "Reconnect this bot's Slack app with profile verification scopes.")
                return token

        token = await finish(asyncio.create_task(credentials()))
        checked = datetime.now(UTC).isoformat()
        try:
            result = await self.database.bot_slack.client(token).users_info(user=user_id)
        except SlackApiError as error:
            if (
                error.response.status_code >= 500 or error.response.status_code == 429
                or error.response.get("error") == "ratelimited"
            ):
                raise HTTPException(
                    503, "Slack profile verification is temporarily unavailable.",
                    headers={"Retry-After": str(error.response.headers.get("Retry-After", "30"))},
                ) from None
            if error.response.get("error") != "user_not_found":
                raise HTTPException(409, "This bot's Slack profile authorization needs attention.") from None
            result = error.response
        except (ClientError, TimeoutError, OSError):
            raise HTTPException(503, "Slack profile verification is temporarily unavailable.") from None
        fallback_name = previous["name"] if previous else f"Slack {user_id}"
        try:
            email, eligible, name = profile_fields(
                result, team_id, user_id,
                identity.settings.identity_domains(), fallback_name,
            )
        except (ValueError, TypeError, AttributeError):
            email, eligible, name = previous["email"] if previous else "", False, fallback_name

        async with self.database.sessions.begin() as db:
            # The same writer gate used by admission and canonical profile writes
            # precedes the app lock; reinstallation cannot accept an old lookup.
            await identity.admission_gate(db)
            current = await self.database.bot_slack._app(db, bot_id, lock=True)
            bot = await db.get(Bot, bot_id)
            if (
                current.id != installation_id or current.generation != generation
                or current.installation is None or bot is None or bot.state != "active"
                or not identity.settings.slack_identity_linking_enabled
            ):
                raise PermissionError("The Slack installation changed during profile verification.")
            existing = (await db.execute(text(
                f"SELECT * FROM {identity._table('users')} WHERE id=:id AND kind='slack'",
            ), {"id": source_id})).mappings().first()
            if previous is None:
                if existing is not None:
                    # Another source observation won. Never overwrite an
                    # identity/link that this lookup did not observe.
                    return
                if not eligible:
                    raise HTTPException(403, "An eligible, verified Slack profile is required.")

                def register(session):
                    # Creates only a Slack source, never a sign-in or a grant.
                    # The canonical writer below can match an existing
                    # individual by verified email; bot ACLs still admit work.
                    Store.slack_identity_in(
                        ProfileConnection(session, identity), team_id, user_id,
                    )
                await db.run_sync(register)
                existing = (await db.execute(text(
                    f"SELECT * FROM {identity._table('users')} WHERE id=:id AND kind='slack'",
                ), {"id": source_id})).mappings().one()
            elif existing is None or existing["created_at"] != previous["created_at"]:
                raise PermissionError("The original Slack identity was removed during verification.")
            if existing.get("profile_checked_at", "") > checked:
                return  # A newer lookup won; stale observations cannot overwrite it.

            def record(session):
                connection = ProfileConnection(session, identity)
                policy = SimpleNamespace(auto_link_identities=True)
                record_profile_in(
                    connection, existing, email, eligible, checked, name,
                    lambda conn, address: Store.reconcile_email_in(cast(Any, policy), conn, address),
                )
            await db.run_sync(record)

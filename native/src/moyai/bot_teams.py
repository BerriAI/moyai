"""A bot's own Microsoft Teams app: personal chat, and @mentions in group chats and channels.

AgentChat's Teams adapter owns the Microsoft protocol: request authentication,
activity normalization (only a message addressed to the bot comes back) and the
reply route. This module saves each message before acknowledging it, resolves
the sender's Microsoft sign-in to a Moyai individual and passes the text through
the bot's ordinary chat admission. The person's access, the bot's state and its
budget are checked there, as for web.
"""

from __future__ import annotations

import base64
import io
import json
import logging
import zipfile
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Any
from urllib.parse import urlsplit

from aiohttp import ClientConnectorError, ClientResponseError
from app.public_url import app_path, origin
from fastapi import APIRouter, Depends, HTTPException, Request
from PIL import Image, ImageDraw
from pydantic import ConfigDict, Field, SecretStr
from pydantic_ai_harness.ask_user import AskUserRequest
from sqlalchemy import ForeignKey, Integer, String, Text, delete, select, text, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import Mapped, mapped_column

from .bot_contracts import BotInput, BotOutput
from .bot_models import Bot
from .contracts import NewMessage
from .models import Base, Turn, User, now
from .questions import can_reply_with_text, pending_questions

if TYPE_CHECKING:
    from agentchat.channels.teams import Teams
    from agentchat.models import Message

    from .database import Database

logger = logging.getLogger(__name__)
MAX_ACTIVITY_BYTES = 262_144
PART_BYTES = 24_000  # AgentChat's limit for one Teams text reply.
KEPT = timedelta(days=30)  # Long enough to recognize a redelivery and to answer a waiting task.
UNSHARED = "You don't have access to this bot. Ask its creator to share it with you in Moyai."
RETRIED = {412, 429, 502, 504}  # The statuses Microsoft documents as safe to send again.


class BotTeamsApp(Base):
    __tablename__ = "moyai_bot_teams_apps"

    bot_id: Mapped[str] = mapped_column(ForeignKey("moyai_bots.id"), primary_key=True)
    app_id: Mapped[str] = mapped_column(String(36), unique=True)
    credentials: Mapped[str] = mapped_column(Text)
    updated_at: Mapped[str] = mapped_column(String(40), default=now)


class BotTeamsMessage(Base):
    """One saved Teams message and the one reply it gets."""

    __tablename__ = "moyai_bot_teams_messages"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    bot_id: Mapped[str] = mapped_column(ForeignKey("moyai_bots.id"), index=True)
    payload: Mapped[str] = mapped_column(Text)
    # received -> admitted -> ready -> sending -> sent, or failed. A row left in
    # sending has an unknown outcome and is never sent again.
    status: Mapped[str] = mapped_column(String(20), default="received", index=True)
    turn_id: Mapped[str | None] = mapped_column(ForeignKey("moyai_turns.id"), nullable=True, index=True)
    reply: Mapped[str | None] = mapped_column(Text, nullable=True)
    sent_parts: Mapped[int] = mapped_column(Integer, default=0)
    next_attempt: Mapped[str] = mapped_column(String(40), default="")
    created_at: Mapped[str] = mapped_column(String(40), default=now)


class BotTeamsConfigure(BotInput):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True, hide_input_in_errors=True)
    revision: int = Field(ge=1)
    app_id: str = Field(pattern=r"^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$")
    client_secret: SecretStr = Field(min_length=1, max_length=400)


class BotTeamsDisconnect(BotInput):
    revision: int = Field(ge=1)


class BotTeamsView(BotOutput):
    bot_id: str
    revision: int
    can_configure: bool
    setup_available: bool
    app_id: str | None
    tenant_id: str | None
    messaging_url: str | None


class BotTeamsPackage(BotOutput):
    archive: str = Field(description="The Teams app package, a base64-encoded zip file.")


class BotTeamsHookResponse(BotOutput):
    accepted: bool = False


def parts(content: str) -> list[str]:
    """Split so every part fits one Teams reply, at a line break where one is near."""
    result, rest = [], content.encode()
    while len(rest) > PART_BYTES:
        cut = rest.rfind(b"\n", PART_BYTES // 2, PART_BYTES) + 1 or PART_BYTES
        while rest[cut] & 0xC0 == 0x80:  # Never inside a UTF-8 character.
            cut -= 1
        result.append(rest[:cut].decode())
        rest = rest[cut:]
    return [*result, rest.decode()] if rest.strip() or not result else result


def icon(size: int, *, outline: bool) -> bytes:
    image = Image.new("RGBA", (size, size), (0, 0, 0, 0) if outline else (50, 77, 154, 255))
    ImageDraw.Draw(image).ellipse(
        (size // 4, size // 4, size - size // 4, size - size // 4), outline=(255, 255, 255, 255), width=max(2, size // 12),
    )
    data = io.BytesIO()
    image.save(data, "PNG")
    return data.getvalue()


class BotTeams:
    def __init__(self, database: Database):
        self.database = database
        self.adapters: dict[str, tuple[str, Teams]] = {}

    @property
    def settings(self) -> Any:
        return self.database._identity().settings

    def public_url(self) -> str | None:
        value = self.database.settings.public_url
        parsed = urlsplit(value)
        usable = parsed.scheme == "https" and parsed.netloc and not (parsed.username or parsed.query or parsed.fragment)
        # A sender is recognized by the Microsoft sign-in this deployment already trusts.
        return value if usable and self.settings.entra_enabled() else None

    def adapter(self, app: BotTeamsApp) -> Teams:
        from agentchat.channels.teams import Teams

        cached = self.adapters.get(app.bot_id)
        if cached is None or cached[0] != app.credentials:
            secret = json.loads(self.database.security.unseal(app.credentials))["client_secret"]
            cached = app.credentials, Teams(
                app_id=app.app_id, app_password=secret, tenant_id=self.settings.entra_tenant_id.lower(),
            )
            self.adapters[app.bot_id] = cached
        return cached[1]

    def view(self, actor: User, bot: Bot, app: BotTeamsApp | None) -> BotTeamsView:
        url = self.public_url()
        return BotTeamsView(
            bot_id=bot.id, revision=bot.revision, can_configure=actor.id == bot.owner_id,
            setup_available=url is not None, app_id=app.app_id if app else None,
            tenant_id=self.settings.entra_tenant_id.lower() if url else None,
            messaging_url=origin(url) + app_path(url, f"/hooks/bots/{bot.id}/teams") if url else None,
        )

    async def read(self, actor: User, bot_id: str) -> BotTeamsView:
        async with self.database.sessions.begin() as db:
            bot = await self.database.bots.require(db, actor, bot_id, "configure")
            return self.view(actor, bot, await db.get(BotTeamsApp, bot.id))

    async def configure(self, actor: User, bot_id: str, body: BotTeamsConfigure | BotTeamsDisconnect) -> BotTeamsView:
        if isinstance(body, BotTeamsConfigure) and self.public_url() is None:
            raise HTTPException(409, "Teams needs this deployment's public HTTPS URL and Microsoft sign-in.")
        try:
            async with self.database.sessions.begin() as db:
                bot = await self.database.bots.require(db, actor, bot_id, "configure", lock=True)
                if actor.id != bot.owner_id:
                    raise HTTPException(403, "Only the bot's creator can connect its Teams application.")
                await self.database.bots._advance(db, bot, body.revision)
                await db.execute(delete(BotTeamsApp).where(BotTeamsApp.bot_id == bot.id))
                app = None
                if isinstance(body, BotTeamsConfigure):
                    app = BotTeamsApp(bot_id=bot.id, app_id=body.app_id, credentials=self.database.security.seal({
                        "client_secret": body.client_secret.get_secret_value(),
                    }))
                    db.add(app)
                self.database.bots._change(
                    db, actor, bot, "teams_configure" if app else "teams_disconnect",
                    json.dumps({"app_id": app.app_id} if app else {}),
                )
                await db.flush()
                return self.view(actor, bot, app)
        except IntegrityError:
            raise HTTPException(409, "This Teams application already belongs to another bot.") from None

    async def package(self, actor: User, bot_id: str) -> BotTeamsPackage:
        """The app package a Teams administrator or user uploads to install the bot."""
        async with self.database.sessions.begin() as db:
            bot = await self.database.bots.require(db, actor, bot_id, "configure")
            app = await db.get(BotTeamsApp, bot.id)
        url = self.public_url()
        if app is None or url is None:
            raise HTTPException(409, "Connect this bot's Teams application first.")
        home, about = origin(url) + app_path(url, "/"), bot.description or "A Moyai bot"
        manifest = {
            "$schema": "https://developer.microsoft.com/json-schemas/teams/v1.31/MicrosoftTeams.schema.json",
            "manifestVersion": "1.31", "version": "1.0.0", "id": app.app_id,
            "developer": {"name": "Moyai", "websiteUrl": home, "privacyUrl": home, "termsOfUseUrl": home},
            "name": {"short": bot.name[:30], "full": bot.name},
            "description": {"short": about[:80], "full": about},
            "icons": {"color": "color.png", "outline": "outline.png"}, "accentColor": "#324D9A",
            "bots": [{
                "botId": app.app_id, "scopes": ["personal", "team", "groupChat"],
                "supportsFiles": False, "isNotificationOnly": False,
            }],
            "validDomains": [],
        }
        data = io.BytesIO()
        with zipfile.ZipFile(data, "w", zipfile.ZIP_DEFLATED) as archive:
            archive.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2))
            archive.writestr("color.png", icon(192, outline=False))
            archive.writestr("outline.png", icon(32, outline=True))
        return BotTeamsPackage(archive=base64.b64encode(data.getvalue()).decode())

    async def receive(self, bot_id: str, authorization: str | None, raw: bytes) -> BotTeamsHookResponse:
        async with self.database.sessions() as db:
            app = await db.get(BotTeamsApp, bot_id)
        if app is None:
            raise HTTPException(404, "Teams application not found.")
        try:
            message = await self.adapter(app).accept(authorization, json.loads(raw))
        except PermissionError:
            raise HTTPException(401, "Invalid Teams authorization.") from None
        except (ValueError, TypeError):
            raise HTTPException(400, "Invalid Teams activity.") from None
        if message is None:
            return BotTeamsHookResponse()
        identity = self.database.security.object_id(json.dumps([bot_id, message.id]).encode())
        async with self.database.sessions.begin() as db:
            # The app row orders this against a redelivery of the same activity
            # and against disconnecting or deleting the bot.
            if await db.get(BotTeamsApp, bot_id, with_for_update=True) is None:
                raise HTTPException(404, "Teams application not found.")
            if await db.get(BotTeamsMessage, identity) is None:
                db.add(BotTeamsMessage(id=identity, bot_id=bot_id, payload=self.database.security.seal({
                    "id": message.id, "conversation_id": message.conversation_id, "text": message.text,
                    "sender": [message.sender.id, message.sender.display_name], "metadata": dict(message.metadata),
                })))
        return BotTeamsHookResponse(accepted=True)

    def message(self, row: BotTeamsMessage) -> Message:
        from agentchat.models import Message, Sender

        saved = json.loads(self.database.security.unseal(row.payload))
        return Message(
            id=saved["id"], conversation_id=saved["conversation_id"], channel="teams",
            sender=Sender(*saved["sender"]), text=saved["text"], role="user", metadata=saved["metadata"],
        )

    async def sender(self, db: AsyncSession, message: Message) -> User:
        """The Moyai individual who signs in with the Microsoft account that sent this message."""
        identity = self.database._identity()
        # The adapter already bound this message to the deployment's Microsoft tenant.
        user_id = await db.scalar(text(
            f"SELECT user_id FROM {identity._table('entra_identities')} WHERE issuer=:issuer AND object_id=:subject",
        ), {"issuer": self.settings.entra_issuer, "subject": str(message.metadata.get("sender_object_id")).lower()})
        if user_id is None:
            raise HTTPException(403, (
                "I couldn't match your Microsoft account to a Moyai account. Sign in with Microsoft at "
                f"{self.database.settings.public_url}, or link Microsoft in your Moyai settings, then message me again."
            ))
        principal = await identity.current_for_admission(db, user_id)
        if not principal.individual:
            raise HTTPException(403, "Your Moyai account is not an individual account.")
        return await identity.project_native_user(db, principal)

    async def admit(self, row: BotTeamsMessage) -> None:
        """Start the bot's turn and mark the message admitted in one transaction."""
        message = self.message(row)
        unanswered = BotTeamsMessage.id == row.id, BotTeamsMessage.status == "received"
        try:
            if not message.text.strip():
                raise HTTPException(422, "I can only read text messages for now.")
            async with self.database.sessions.begin() as db:
                actor = await self.sender(db, message)
                asked = (await db.execute(select(BotTeamsMessage, Turn).join(
                    Turn, Turn.id == BotTeamsMessage.turn_id,
                ).where(
                    BotTeamsMessage.bot_id == row.bot_id, Turn.actor_id == actor.id, Turn.status == "waiting",
                ).order_by(Turn.created_at.desc()).limit(20))).all()
                # Text answers the question the bot asked this person in this same chat or thread.
                waiting = next((turn.id for saved, turn in asked if (
                    self.message(saved).conversation_id == message.conversation_id
                    and can_reply_with_text(pending_questions(self.database, turn))
                )), None)
                turn = await self.database.bot_execution.submit(actor, row.bot_id, NewMessage(
                    prompt=message.text, request_key="teams:" + row.id, reply_to=waiting,
                ), transaction=db)
                await db.execute(update(BotTeamsMessage).where(*unanswered).values(status="admitted", turn_id=turn.id))
            return
        except HTTPException as error:
            if error.status_code >= 500 or error.status_code == 429:
                raise
            # In Teams the person already sees the bot, so say why it will not answer them.
            notice = UNSHARED if error.status_code == 404 else str(error.detail)
        except PermissionError:
            notice = "I can't start this for you right now. Open this bot in Moyai to check its access."
        async with self.database.sessions.begin() as db:
            await db.execute(update(BotTeamsMessage).where(*unanswered).values(
                status="ready", reply=self.database.security.seal(notice),
            ))

    def answer(self, turn: Turn, bot_id: str) -> str | None:
        if turn.status == "completed":
            if not turn.result_accepted:
                return None  # Stop won the race; the result was not published.
            return (self.database.security.unseal(turn.result).decode() if turn.result else "").strip() or (
                "This task completed without a text answer."
            )
        if turn.status == "failed":
            return "This task could not complete. Send a new message to try again."
        if turn.status == "stopped":
            return "This task was stopped."
        pending = pending_questions(self.database, turn)
        if pending and can_reply_with_text(pending):
            question = AskUserRequest.from_tool_call(pending.calls[0]).questions[0]
            return "\n".join([question.question, *(f"- {option.label}" for option in question.options)])
        url = self.database.settings.public_url
        return f"This task is waiting for you in Moyai: {origin(url)}{app_path(url, '/')}#bots/{bot_id}"

    async def stage(self) -> None:
        """Copy each finished or waiting turn's answer onto the message that started it."""
        async with self.database.sessions.begin() as db:
            rows = (await db.execute(select(BotTeamsMessage, Turn).join(
                Turn, Turn.id == BotTeamsMessage.turn_id,
            ).where(
                BotTeamsMessage.status == "admitted", Turn.status.in_(["completed", "failed", "stopped", "waiting"]),
            ).limit(50).with_for_update(of=BotTeamsMessage, skip_locked=True))).all()
            for row, turn in rows:
                try:
                    # The check every bot delivery makes: the bot's access and lifecycle are unchanged.
                    await self.database.bot_execution.authorize(db, turn)
                    content = self.answer(turn, row.bot_id)
                except (PermissionError, HTTPException) as error:
                    if isinstance(error, HTTPException) and error.status_code >= 500:
                        continue
                    content = None
                row.status = "ready" if content else "failed"
                row.reply = self.database.security.seal(content) if content else None

    async def deliver(self, row_id: str) -> bool:
        """Send the next part of one reply and report whether more parts remain."""
        async with self.database.sessions.begin() as db:
            row = await db.get(BotTeamsMessage, row_id, with_for_update=True)
            if row is None or row.status != "ready" or not row.reply:
                return False
            app = await db.get(BotTeamsApp, row.bot_id)
            # Committed before the request, so a crash or a lost response can never send a part twice.
            row.status = "sending" if app is not None else "failed"
            if app is None:
                return False
            content = parts(self.database.security.unseal(row.reply).decode())
            sent = row.sent_parts
        status, wait = "failed", 0.0
        try:
            await self.adapter(app).reply(self.message(row), content[sent])
            sent, status = sent + 1, "sent" if sent + 1 == len(content) else "ready"
        except ClientResponseError as error:
            if error.status in RETRIED:
                after = (error.headers or {}).get("Retry-After", "")
                status, wait = "ready", max(1.0, float(after)) if after.isdigit() else 30.0
        except ClientConnectorError:
            status, wait = "ready", 30.0  # The request never reached Microsoft.
        except ValueError:
            pass  # The Teams application changed, or the saved reply route is no longer valid.
        async with self.database.sessions.begin() as db:
            await db.execute(update(BotTeamsMessage).where(BotTeamsMessage.id == row_id).values(
                status=status, sent_parts=sent,
                next_attempt=(datetime.now(UTC) + timedelta(seconds=wait)).isoformat() if wait else "",
            ))
        return status == "ready" and not wait

    async def pump(self) -> None:
        """One pass over the saved messages, run by the bot transport lifecycle."""
        async with self.database.sessions.begin() as db:
            await db.execute(delete(BotTeamsMessage).where(
                BotTeamsMessage.created_at < (datetime.now(UTC) - KEPT).isoformat(),
            ))
            received = list(await db.scalars(select(BotTeamsMessage).where(
                BotTeamsMessage.status == "received", BotTeamsMessage.next_attempt <= now(),
            ).order_by(BotTeamsMessage.created_at).limit(20)))
        for row in received:
            try:
                await self.admit(row)
            except Exception as error:  # noqa: BLE001 - one message's failure must not hold back the others
                logger.warning("A Teams message could not be admitted (%s).", type(error).__name__)
                later = datetime.now(UTC) + timedelta(seconds=30)
                # Retried for an hour, then dropped: a stale request must not start work much later.
                stale = row.created_at < (later - timedelta(hours=1)).isoformat()
                async with self.database.sessions.begin() as db:
                    await db.execute(update(BotTeamsMessage).where(BotTeamsMessage.id == row.id).values(
                        {"status": "failed"} if stale else {"next_attempt": later.isoformat()},
                    ))
        await self.stage()
        async with self.database.sessions() as db:
            ready = list(await db.scalars(select(BotTeamsMessage.id).where(
                BotTeamsMessage.status == "ready", BotTeamsMessage.next_attempt <= now(),
            ).order_by(BotTeamsMessage.created_at).limit(20)))
        for row_id in ready:
            try:
                while await self.deliver(row_id):
                    pass
            except Exception as error:  # noqa: BLE001 - the outcome is unknown, so the reply stays claimed
                logger.warning("A Teams reply was not confirmed and will not be repeated (%s).", type(error).__name__)


def routes(runtime, actor) -> APIRouter:
    router = APIRouter()
    teams: BotTeams = runtime.database.bot_teams

    @router.post("/hooks/bots/{bot_id}/teams", operation_id="receiveBotTeamsActivity")
    async def receive(bot_id: str, request: Request) -> BotTeamsHookResponse:
        body = bytearray()
        async for chunk in request.stream():
            body.extend(chunk)
            if len(body) > MAX_ACTIVITY_BYTES:
                raise HTTPException(413, "Teams activity is too large.")
        return await teams.receive(bot_id, request.headers.get("authorization"), bytes(body))

    @router.get("/api/bots/{bot_id}/teams", operation_id="getBotTeams")
    async def view(bot_id: str, user: User = Depends(actor)) -> BotTeamsView:
        return await teams.read(user, bot_id)

    @router.put("/api/bots/{bot_id}/teams", operation_id="configureBotTeams")
    async def configure(bot_id: str, body: BotTeamsConfigure, user: User = Depends(actor)) -> BotTeamsView:
        return await teams.configure(user, bot_id, body)

    @router.post("/api/bots/{bot_id}/teams/disconnect", operation_id="disconnectBotTeams")
    async def disconnect(bot_id: str, body: BotTeamsDisconnect, user: User = Depends(actor)) -> BotTeamsView:
        return await teams.configure(user, bot_id, body)

    @router.get("/api/bots/{bot_id}/teams/package", operation_id="getBotTeamsPackage")
    async def package(bot_id: str, user: User = Depends(actor)) -> BotTeamsPackage:
        return await teams.package(user, bot_id)

    return router

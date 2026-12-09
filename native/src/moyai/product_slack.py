"""Signed canonical Slack ingress around native admission and durable delivery.

The API only verifies/persists hooks. Parent CoordinatorHandoff owns HookInbox
and delivery pump lifetimes, including drain. This module elects no coordinator
and starts no old agent runtime. Existing source Slack rows remain historical.
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import html
import json
import logging
import time
from typing import TYPE_CHECKING, Any
from typing import cast as typing_cast
from urllib.parse import parse_qs, urlsplit
from uuid import NAMESPACE_URL, uuid5

import httpx
from agentchat.channels.slack.rendering import message_request, rich_payload
from agentchat.models import RichReply
from app.db import database as source_database
from app.slack_apps import SlackApp, saved_slack_app, slack_provider
from app.slack_format import ID, STAMP
from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict
from pydantic_ai import ConversationTypeAdapter
from sqlalchemy import String, cast, func, or_, select, text, update
from sqlalchemy.exc import IntegrityError

from .background_stop import finish, pause
from .failure_report import FailureReport
from .models import (
    Artifact,
    Delivery,
    DeliverySchedule,
    Message,
    MessageSource,
    ProductTurnAuthority,
    Session,
    SlackThread,
    Turn,
    User,
    new_id,
    now,
)
from .product_connections import ProductConnections
from .product_identity import ProductGrant, ProductPrincipal
from .product_slack_events import SlackEvents
from .product_slack_files import ProductSlackFiles
from .product_slack_models import ProductSlackBinding, SlackWebLink
from .slack_file_delivery import SlackFileDelivery
from .slack_messages import navigation_action, pr_cards, session_url, thread_message
from .slack_questions import CHOICE_ACTION, SUBMIT_ACTION, SlackQuestions

if TYPE_CHECKING:
    from .product_identity import ProductIdentityAdapter
    from .runtime import Runtime

logger = logging.getLogger(__name__)
DELIVERY_POLL_SECONDS = 3.0
MIN_DELIVERY_INTERVAL = 1.0


class SlackDotHookResponse(BaseModel):
    model_config = ConfigDict(json_schema_serialization_defaults_required=True)

    ok: bool | None = None
    challenge: str | None = None


def interaction_key(action: dict[str, Any], message_ts: str) -> str:
    action_ts = action.get("action_ts")
    return action_ts if isinstance(action_ts, str) and action_ts else message_ts


class SlackInstallationUnavailable(HTTPException):
    """The saved bot connection is absent or disabled, not a transient read failure."""

    def __init__(self):
        super().__init__(503, "The canonical Slack bot is unavailable.")


class ProductSlackAuthority:
    """Narrow identity hook for source users enrolled by signed Slack intake.

    Parent wires ``identity.slack_authority`` and delegates only row.kind=slack
    from _current. Browser authenticate still rejects the method. The canonical
    writer lock and native enabled/auth_version controls remain with identity.
    """

    def __init__(self, identity: ProductIdentityAdapter):
        self.identity = identity

    async def current(self, db: Any, row: Any, controls: tuple[bool, int]) -> ProductPrincipal:
        from app.connection_authority import authority

        identity, settings = self.identity, self.identity.settings
        parts = row["id"].split(":")
        if len(parts) != 3 or parts[0] != "slack" or not all(ID.fullmatch(x) for x in parts[1:]):
            raise HTTPException(401, "Invalid canonical Slack identity.")
        _, team, user = parts
        allowed = {value.strip() for value in settings.slack_session_users.split(",")}
        if (
            not controls[0] or not settings.slack_bot_enabled or not settings.slack_signing_secret
            or not ("*" in allowed or user in allowed)
        ):
            raise HTTPException(403, "This Slack sender is no longer authorized.")
        connection = (await db.execute(text(
            f"SELECT * FROM {identity._table('connections')} WHERE provider='slack'",
        ))).mappings().first()
        policy = (await db.execute(text(
            f"SELECT * FROM {identity._table('connection_policies')} WHERE provider='slack'",
        ))).mappings().first()
        if not connection or (policy and not policy["enabled"]):
            raise HTTPException(403, "The Slack bot connection is unavailable.")
        credentials = json.loads(identity.legacy_security.decrypt(connection["encrypted"]))
        bot = credentials.get("bot") or {}
        if not bot.get("access_token") or (bot.get("team") or {}).get("id") != team:
            raise HTTPException(403, "The Slack workspace changed.")
        # While the gateway is the only sign-in, its link says who a sender is, not their Slack profile's email.
        profile = ("linked_user_id",) if settings.gateway_only() else (
            "email", "linked_user_id", "profile_eligible", "profile_conflict", "link_status",
        )
        if any(row.get(key) for key in ("disabled", "disabled_at", "deleted_at", "revoked_at")) or (
            "profile_conflict" in profile and row.get("profile_conflict")
        ):
            raise HTTPException(403, "The Slack account requires review.")
        if "link_status" in profile and row.get("link_status") in {"ineligible", "email_changed", "review"}:
            raise HTTPException(403, "The Slack identity is no longer eligible.")
        email = row.get("email", "") or ""
        # A verified Slack sender is a member, not an administrator merely
        # because its profile/email happens to match a web administrator.
        state = {
            "id": row["id"], "created_at": row["created_at"],
            "connection": authority(credentials, connection["encrypted"]),
            "bot_user_id": bot.get("bot_user_id"), "team": team,
            "native_auth_version": controls[1], "allowed_users": sorted(allowed),
            "enabled": settings.slack_bot_enabled, "thread_chat": settings.slack_thread_chat_enabled,
            "dm": settings.slack_dm_enabled,
            "read_only": bool(policy and policy["read_only"]),
            "signature_version": hashlib.sha256(settings.slack_signing_secret.encode()).hexdigest(),
            "profile": {key: row.get(key) for key in profile},
        }
        revision = hmac.new(
            identity.legacy_security.secret.encode(), json.dumps(state, sort_keys=True).encode(), hashlib.sha256,
        ).hexdigest()
        return ProductPrincipal(
            id=row["id"], kind="slack", method="slack", email=email, name=row["name"] or user,
            role="member", enabled=True, authority_version=revision,
            linked_user_id=row.get("linked_user_id"),
            account_created_at=row["created_at"], native_auth_version=controls[1],
        )


class ProductSlack:
    """Compose intake services with shared identity and durable Slack delivery."""

    def __init__(self, runtime: Runtime, *, coordinator: ProductSlack | None = None):
        from app.coordinator_handoff import HookInbox

        self.app: SlackApp = "dev" if coordinator is None else "dot"
        self.runtime = runtime
        product = runtime.product
        assert product is not None
        self.product = product
        self.store, self.settings = product.store_proxy, product.settings
        connections = getattr(runtime, "product_connections", None)
        if connections is None:
            raise RuntimeError("Product Slack requires canonical connection services.")
        self.connections: ProductConnections = connections
        self.connectors = self.connections.connectors
        self.files = ProductSlackFiles(self)
        self.events = SlackEvents(self)
        from .slack_web import SlackWeb
        self.web = SlackWeb(self)
        from .slack_mentions import SlackMentionNames
        self.mention_names = SlackMentionNames(self)
        if coordinator is not None:
            self.stopping = coordinator.stopping
            self.delivery_wakeup = coordinator.delivery_wakeup
            return
        runtime.database.slack_mentions = self.mention_names.decorate
        from .slack_audience import (
            can_read,
            historical_access,
            historical_messages,
            prefetch_historical,
            prefetch_sessions,
        )
        runtime.database.slack_access = lambda db, session, actor: can_read(self, db, session, actor)
        runtime.database.slack_prefetch = lambda actor, ids, deleted=False: prefetch_sessions(
            self, actor, ids, deleted=deleted,
        )
        runtime.product_history.slack_prefetch = lambda principal, ids: prefetch_historical(self, principal, ids)
        runtime.product_history.slack_access = lambda conn, principal, ids, **options: historical_access(
            self, conn, principal, ids, **options,
        )
        runtime.product_history.decorate_messages = lambda conn, principal, run, rows: historical_messages(self, conn, principal, run, rows)
        self.inbox = HookInbox(self.store, self, list, security=self.product.security)
        self.delivery_task: asyncio.Task[None] | None = None
        self.activity_task: asyncio.Task[None] | None = None
        self.delivery_wakeup = asyncio.Event()
        self.profile_task: asyncio.Task[None] | None = None
        self.stopping = asyncio.Event()
        self.dot = ProductSlack(runtime, coordinator=self)
        runtime.database.slack_dot_installation = self.dot.installation_in

    def start(self) -> None:
        """Owned by CoordinatorHandoff, or the exclusive loopback rehearsal."""
        if self.delivery_task is not None or self.stopping.is_set():
            raise RuntimeError("Product Slack background lifecycle already started.")
        self.inbox.start()
        self.delivery_task = asyncio.create_task(self.watch(), name="product-slack-delivery")
        self.activity_task = asyncio.create_task(
            self.runtime.slack_activity.watch(stop=self.stopping), name="product-slack-activity",
        )
        from .slack_profile_refresh import watch
        self.profile_task = asyncio.create_task(watch(self, stop=self.stopping), name="product-slack-profiles")

    def stop_admitting(self) -> None:
        """Keep accepted sends and their receipts inside the existing leader fence."""
        self.stopping.set()
        self.inbox.stop_admitting()

    async def close(self) -> None:
        """Parent retains its coordinator lock until this drain returns."""
        if self.stopping.is_set():
            tasks = [task for task in (
                self.inbox.task, self.profile_task, self.activity_task, self.delivery_task,
            ) if task is not None]

            async def drain():
                results = await asyncio.gather(*tasks, return_exceptions=True)
                for result in results:
                    if isinstance(result, BaseException):
                        raise result

            await finish(asyncio.create_task(drain(), name="product-slack-drain"))
            self.profile_task = self.activity_task = self.delivery_task = None
            return
        await self.inbox.close()
        if self.profile_task is not None:
            self.profile_task.cancel()
            await asyncio.gather(self.profile_task, return_exceptions=True)
            self.profile_task = None
        if self.activity_task is not None:
            self.activity_task.cancel()
            await asyncio.gather(self.activity_task, return_exceptions=True)
            self.activity_task = None
        if self.delivery_task is not None:
            self.delivery_task.cancel()
            await asyncio.gather(self.delivery_task, return_exceptions=True)
            self.delivery_task = None

    async def watch(self) -> None:
        while not self.stopping.is_set():
            # Clear before scanning so a commit during the pump cannot get lost
            # between deciding to wait and beginning the wait.
            self.delivery_wakeup.clear()
            try:
                await self.pump()
            except asyncio.CancelledError:
                raise
            except Exception as error:  # noqa: BLE001 - preserve the durable queue across provider/store outages
                logger.warning("Product Slack delivery remains saved (%s).", type(error).__name__)
            finished = time.monotonic()
            await pause(DELIVERY_POLL_SECONDS, self.stopping, wake=self.delivery_wakeup)
            # Pump sends at most one update per channel. Even a burst of commit
            # hints must respect Slack's per-channel pacing; missed hints and
            # disconnected listeners retain the existing three-second fallback.
            remaining = MIN_DELIVERY_INTERVAL - (time.monotonic() - finished)
            if remaining > 0:
                await pause(remaining, self.stopping)

    def verify_signature(self, body: bytes, headers: Any) -> None:
        stamp = headers.get("x-slack-request-timestamp", "")
        try:
            recent = abs(time.time() - int(stamp)) <= 300
        except ValueError:
            recent = False
        secret = self.settings.slack_dot_signing_secret if self.app == "dot" else self.settings.slack_signing_secret
        if self.settings.slack_dot_signing_secret and self.settings.slack_dot_signing_secret == self.settings.slack_signing_secret:
            raise HTTPException(401, "Invalid Slack request.")
        expected = "v0=" + hmac.new(
            secret.encode(), b"v0:" + stamp.encode() + b":" + body, hashlib.sha256,
        ).hexdigest()
        if not secret or not recent or not hmac.compare_digest(expected, headers.get("x-slack-signature", "")):
            raise HTTPException(401, "Invalid Slack request.")

    def installation(self) -> dict[str, Any]:
        return self._installation(self.store, self.connectors)

    def _installation(self, store, connectors) -> dict[str, Any]:
        from app.connection_authority import authority

        provider = slack_provider(self.app)
        rows = store.rows("SELECT * FROM connections WHERE provider=?", (provider,))
        bot = connectors.slack_installation(app="dot") if self.app == "dot" else connectors.slack_installation()
        policy = connectors.policy(provider)
        if not rows or not bot.get("installed") or not policy["enabled"]:
            raise SlackInstallationUnavailable()
        value = json.loads(self.product.security.decrypt(rows[0]["encrypted"]))
        state = {
            "epoch": authority(value, rows[0]["encrypted"]),
            "team": bot.get("team_id"), "bot": bot.get("user_id"),
        }
        if self.app == "dot":
            dev = connectors.slack_installation()
            secret = self.settings.slack_dot_signing_secret
            if (not secret or secret == self.settings.slack_signing_secret
                    or not bot.get("app_id") or not dev.get("app_id") or bot["app_id"] == dev["app_id"]
                    or not bot.get("user_id") or bot["user_id"] == dev.get("user_id")
                    or bot.get("team_id") != dev.get("team_id")):
                raise SlackInstallationUnavailable()
            state.update(
                app_id=bot["app_id"], read_only=policy["read_only"],
                signature_version=hashlib.sha256(secret.encode()).hexdigest(),
            )
        bot["authority"] = hashlib.sha256(json.dumps(state, sort_keys=True).encode()).hexdigest()
        return bot

    async def bot_token(self) -> str:
        if self.app == "dot":
            return await self.connectors.slack_bot_token(app="dot")
        return await self.connectors.slack_bot_token()

    def for_app(self, app: str | None) -> ProductSlack:
        selected = saved_slack_app(app)
        if self.app == selected:
            return self
        if selected == "dot":
            return self.dot
        raise ValueError("The Dot transport cannot select the Dev app.")

    async def verify_envelope(self, payload: dict[str, Any], team: Any) -> None:
        installed = await source_database(self.installation)
        if team != installed["team_id"] or payload.get("api_app_id") != installed["app_id"]:
            raise HTTPException(403, "This Slack request belongs to another installation.")

    async def installation_in(self, db) -> dict[str, Any]:
        """Use the caller's canonical snapshot without borrowing another pool slot."""
        from app.connectors import Connectors

        from .product_connection_store import ConnectionSnapshot

        def snapshot(session):
            source = ConnectionSnapshot(session, self.product.identity.schema)
            connectors = Connectors(typing_cast(Any, source), self.product.security, self.settings)
            return self._installation(source, connectors)

        return await db.run_sync(snapshot)

    async def actor(self, team: str, user: str, *, refresh_profile: bool = False) -> tuple[User, ProductPrincipal]:
        dot_installation = None
        if self.app == "dot":
            installed = await source_database(self.installation)
            if installed["team_id"] != team:
                raise HTTPException(403, "This Slack sender belongs to another workspace.")
            dot_installation = installed["authority"]

        def enroll():
            with self.store.connect() as conn:
                conn.begin_write()
                return self.store.slack_identity_in(conn, team, user)

        identity = await source_database(enroll)
        if self.settings.slack_identity_linking_enabled:
            rows = await source_database(self.store.rows, "SELECT * FROM users WHERE id=?", (identity,))
            if rows and (refresh_profile or rows[0].get("profile_next_check", 0) <= time.time()):
                if self.app == "dot":
                    await self.connections.identities.resolve(rows[0], team, app="dot")
                else:
                    await self.connections.identities.resolve(rows[0], team)
        principal = await self.product.identity.current(identity)
        async with self.runtime.database.sessions.begin() as db:
            if dot_installation is not None:
                principal = await self.product.identity.authorize_admission(db, principal)
                installed = await self.installation_in(db)
                if installed["authority"] != dot_installation:
                    raise HTTPException(403, "The Dot Slack installation changed.")
            actor = await self.product.identity.project_native_user(db, principal)
        return actor, principal

    async def receive_payload(self, payload: dict[str, Any], _missing_cloud: Any = None) -> dict[str, Any]:
        """Only HookInbox's authenticated durable drain calls this method."""
        interaction = payload.get("type") == "native_interaction"
        envelope = payload["payload"] if interaction else payload
        if self.app == "dot" or "api_app_id" in envelope:
            team = envelope.get("team") if interaction else envelope.get("team_id")
            if interaction:
                team = team.get("id") if isinstance(team, dict) else None
            await self.verify_envelope(envelope, team)
        return await self.events.receive(payload)

    async def automation_channel_allowed(self, channel_id: str, installed: dict[str, Any]) -> bool:
        """A G-prefixed reaction can be an MPIM; signed IDs aren't channel kinds."""
        from app.connector_errors import ConnectorError

        if not ID.fullmatch(channel_id) or channel_id[0] not in "CG":
            return False
        try:
            token = await self.connectors.slack_bot_token()
            result = await self.connectors.request(
                "GET", "https://slack.com/api/conversations.info",
                headers={"Authorization": "Bearer " + token}, params={"channel": channel_id},
            )
        except ConnectorError:
            logger.warning("Slack automation event withheld: conversation privacy could not be verified.")
            return False
        if not isinstance(result, dict):
            return False
        current = await source_database(self.installation)
        value = result.get("channel")
        return bool(
            current["authority"] == installed["authority"] and result.get("ok") is True
            and isinstance(value, dict) and value.get("id") == channel_id
            and value.get("is_im") is False and value.get("is_mpim") is False
            and value.get("is_ext_shared") is False
            and (value.get("is_channel") is True or value.get("is_group") is True)
        )

    async def source_review_notice(self, source, provenance, principal, bot):
        """Use the existing outbox FK for a historical-session review notice."""
        key = hashlib.sha256(json.dumps(provenance, sort_keys=True).encode()).hexdigest()
        message = (
            "This existing conversation needs a continuation review in Moyai. "
            "Its saved history and computer have been kept. "
            "Open " + self.settings.public_url.rstrip("/") + "/#run=" + source["run_id"]
        )
        metadata = json.dumps({
            "actor_id": principal.id, "authority_version": principal.authority_version,
            "connection_authority": bot["authority"],
        })

        def queue():
            with self.store.connect() as conn:
                conn.begin_write()
                row = conn.execute("SELECT private_owner_id,deleted_at,deletion_requested_at FROM runs WHERE id=?",
                                   (source["run_id"],)).fetchone()
                if row is None or row["private_owner_id"] or row["deleted_at"] or row["deletion_requested_at"]:
                    raise HTTPException(403, "This historical session cannot export to Slack.")
                conn.execute(
                    """INSERT INTO slack_outbox(run_id,dedupe_key,kind,text,metadata,status,created_at)
                       VALUES(?,?,'native_review',?,?,'pending',?) ON CONFLICT DO NOTHING""",
                    (source["run_id"], "native-review:" + key, message, metadata, now()),
                )
        await source_database(queue)

    async def set_paused(self, session_id: str, paused: bool) -> None:
        async with self.runtime.database.sessions.begin() as db:
            await db.execute(update(ProductSlackBinding).where(
                ProductSlackBinding.session_id == session_id,
            ).values(paused=paused, delivery_after=now()))
            # Neither wake nor deployment backfills answers completed asleep.
            # Control confirmations remain deliverable while paused, including
            # when Slack's message and app_mention events repeat one command.
            await db.execute(update(Delivery).where(
                Delivery.session_id == session_id, Delivery.status == "pending",
                Delivery.turn_id.in_(select(Turn.id).where(
                    Turn.session_id == session_id,
                    ~Turn.workflow_id.startswith("moyai-slack-control-"),
                )),
            ).values(status="suppressed"))

    async def command(self, actor: User, thread: SlackThread, binding: ProductSlackBinding, command: str, key: str):
        if command in {"stop", "sleep"}:
            await self.runtime.database.stop(actor, thread.session_id)
        if command in {"sleep", "wake"}:
            await self.set_paused(thread.session_id, command == "sleep")
        messages = {
            "sleep": "Paused this thread and requested a stop. Say wake or mention Moyai to continue.",
            "wake": "Listening again. Send your next message here.",
            "stop": "Requested a stop and cleared queued follow-ups.",
            "status": "This thread is paused." if binding.paused else "This thread is listening.",
        }
        await self.notice(actor, thread, "command:" + key, messages[command])

    async def notice(self, actor: User, thread: SlackThread, key: str, message: str):
        # Control-plane responses are terminal evidence, never agent jobs.
        # Reserving a completed turn gives both web history and the outbox a
        # stable FK without invoking a model just to explain a control/refusal.
        identity = str(uuid5(NAMESPACE_URL, f"moyai/slack-control/{thread.session_id}/{actor.id}/{key}"))
        try:
            async with self.runtime.database.sessions.begin() as db:
                await self.runtime.database.allowed_session(db, thread.session_id, actor)
                grant = await self.runtime.database._actor_product_grant(db, actor)
                turn = await db.get(Turn, identity)
                if turn is None:
                    turn = Turn(
                        id=identity, session_id=thread.session_id, actor_id=actor.id,
                        request_key=key, request_fingerprint=hashlib.sha256(key.encode()).hexdigest(),
                        prompt=self.runtime.security.seal("Slack control"),
                        model=self.runtime.settings.default_model, status="completed",
                        result=self.runtime.security.seal(message), finished_at=now(),
                        workflow_id=f"moyai-slack-control-{identity}",
                    )
                    db.add(turn)
                    await db.flush()
                    from .performance import admission
                    admission(db, turn, turn.created_at, source="control", surface="slack")
                    self.runtime.database._bind_product_grant(db, turn, grant)
                    db.add(Message(
                        session_id=thread.session_id, turn_id=turn.id, role="assistant",
                        content=self.runtime.security.seal(message), identity="slack-control:" + identity,
                    ))
        except IntegrityError:
            async with self.runtime.database.sessions() as db:
                turn = await db.get(Turn, identity)
                if turn is None:
                    raise
        await self.queue(turn, thread, "control", {"text": message}, control=True)

    async def queue(
        self, turn: Turn, thread: SlackThread, key: str, content: dict[str, Any], *, control: bool = False,
    ):
        await self.queue_batch(turn, thread, [(key, content)], control=control)

    async def queue_batch(
        self, turn: Turn, thread: SlackThread, parts: list[tuple[str, dict[str, Any]]], *, control: bool = False,
    ):
        try:
            async with self.runtime.database.sessions.begin() as db:
                from .slack_progress import latest_segment
                binding = await db.get(ProductSlackBinding, thread.session_id)
                segment = await latest_segment(db, turn)
                suppressed = bool(binding and not control and (
                    binding.paused or (turn.finished_at and turn.finished_at <= binding.delivery_after)
                ))
                for key, content in parts:
                    db.add(Delivery(
                        id=new_id(), identity=f"product-slack:{turn.id}:{key}",
                        session_id=thread.session_id, turn_id=turn.id, slack_app=saved_slack_app(thread.slack_app),
                        destination=json.dumps({
                            "channel": thread.channel_id, "thread_ts": thread.thread_ts, "control": control,
                            **({"input": True, "input_message": key.removeprefix("web-input:").rsplit(":", 2)[0],
                                "input_revision": int(key.rsplit(":", 2)[1])} if key.startswith("web-input:") else {}),
                            "segment_id": turn.id if control else segment.id,
                        }),
                        content=self.runtime.security.seal(content),
                        status="suppressed" if suppressed else "pending",
                    ))
        except IntegrityError:
            pass

    async def stage(self):
        from .slack_mentions import format_reply

        await self.stage_web_inputs()

        async with self.runtime.database.sessions() as db:
            pairs = (await db.execute(select(Turn, SlackThread, ProductSlackBinding).join(
                SlackThread, SlackThread.session_id == Turn.session_id,
            ).join(ProductSlackBinding, ProductSlackBinding.session_id == Turn.session_id).where(
                ~Turn.workflow_id.startswith("moyai-slack-control-"),
                Turn.status.in_(["waiting", "completed", "failed", "stopped"]),
                ~select(Delivery.id).where(
                    Delivery.identity == ("product-slack:" + Turn.id + ":" + Turn.status + ":0"),
                ).exists(),
            ).order_by(Turn.created_at).limit(100))).all()
        for turn, thread, binding in pairs:
            failure_report = (
                await FailureReport.for_turn(self.runtime, turn) if turn.status == "failed" else None
            )
            text_value = {
                "waiting": "Moyai needs your response.",
                "failed": failure_report.text if failure_report is not None else "",
                "stopped": "The task stopped.",
            }.get(turn.status, "")
            artifacts = []
            if turn.status == "completed":
                text_value = self.runtime.security.unseal(turn.result).decode() if turn.result else "Task completed."
                async with self.runtime.database.sessions() as db:
                    artifacts = list(await db.scalars(
                        select(Artifact).where(Artifact.turn_id == turn.id).order_by(
                            Artifact.created_at, Artifact.id,
                        ),
                    ))
                text_value = SlackFileDelivery.strip_links(
                    text_value, (artifact.id for artifact in artifacts), self.settings.public_url,
                )
                if not text_value.strip():
                    text_value = "Task completed."
            url = session_url(self.settings.public_url, turn.session_id, binding.source_run_id or "")
            cards = pr_cards(text_value, url) if turn.status == "completed" else []
            content: dict[str, Any] = {
                "text": await format_reply(self.runtime, thread, text_value, product=self.for_app(thread.slack_app)),
            }
            controls = []
            question_blocks: list[dict[str, Any]] | None = None
            if turn.status == "waiting" and turn.conversation:
                conversation = ConversationTypeAdapter.validate_json(self.runtime.security.unseal(turn.conversation))
                pending = conversation.deferred_tool_requests
                requests = SlackQuestions.requests(pending)
                if pending and pending.approvals:
                    content["text"] += "\nRequested actions: " + ", ".join(
                        html.escape(call.tool_name, quote=False) for call in pending.approvals
                    ) + ". Review arguments in Moyai before approving."
                    controls = [
                            {"type": "button", "action_id": "moyai_native_approve", "value": turn.id,
                             "text": {"type": "plain_text", "text": "Approve"}},
                            {"type": "button", "action_id": "moyai_native_deny", "value": turn.id,
                             "text": {"type": "plain_text", "text": "Decline"}},
                    ]
                if pending and pending.calls:
                    for call in pending.calls:
                        if call.tool_name == "credentials_request":
                            content["text"] += "\nProvide organization access through the secure form in Moyai. Never post secret values in Slack."
                if requests:
                    question_blocks = SlackQuestions.blocks(requests)
                    controls.append(SlackQuestions.submit(turn.id))
            parts = [(
                f"{turn.status}:0",
                thread_message(content["text"], url, cards=cards, controls=controls, questions=question_blocks),
            )]
            parts.extend(
                (
                    f"completed:artifact:{artifact.id}",
                    SlackFileDelivery.artifact(
                        artifact, after=f"product-slack:{turn.id}:completed:0",
                    ),
                )
                for artifact in artifacts
            )
            if failure_report is not None:
                parts.append(("failed:debug", SlackFileDelivery.content(
                    failure_report.debug_log,
                    after=f"product-slack:{turn.id}:failed:0",
                )))
            await self.queue_batch(turn, thread, parts)

    async def stage_web_inputs(self):
        """Mirror only new, authored web input, with a durable per-message identity."""
        from .skill_mentions import display_text
        from .slack_mentions import format_reply

        async with self.runtime.database.sessions() as db:
            rows = (await db.execute(select(Message, MessageSource, Turn, SlackThread, User).join(
                MessageSource, MessageSource.message_identity == Message.identity,
            ).join(Turn, Turn.id == Message.turn_id).join(SlackThread, SlackThread.session_id == Message.session_id).join(
                User, User.id == Message.author_id,
            ).outerjoin(SlackWebLink, SlackWebLink.session_id == Message.session_id).where(
                or_(SlackWebLink.session_id.is_(None), Message.created_at > SlackWebLink.created_at),
                Message.role == "user", MessageSource.mirror.is_(True), ~select(Delivery.id).where(
                Delivery.identity == "product-slack:" + Turn.id + ":web-input:" + Message.identity
                + ":" + cast(MessageSource.revision, String) + ":0",
            ).exists()).order_by(Message.id).limit(100))).all()
        if not rows:
            return
        scopes_by_app: dict[SlackApp, set[str]] = {}
        for message, source, turn, thread, author in rows:
            ingress = self.for_app(thread.slack_app)
            if ingress.app not in scopes_by_app:
                try:
                    bot = await source_database(ingress.installation)
                except SlackInstallationUnavailable:
                    bot = {}
                scopes_by_app[ingress.app] = set(bot.get("scopes", []))
            scopes = scopes_by_app[ingress.app]
            post_as_author = "chat:write.customize" in scopes
            origin = json.loads(self.runtime.security.unseal(source.data))
            if origin.get("kind") != "web" and origin.get("edited_in") != "web":
                continue
            content = await format_reply(
                self.runtime, thread, display_text(self.runtime.security.unseal(message.content).decode()), product=ingress,
            )
            from app.slack_format import split_reply
            async with self.runtime.database.sessions() as db:
                from .models import TurnImage, Upload
                for upload in await db.scalars(select(Upload).join(TurnImage, TurnImage.upload_id == Upload.id).where(
                    TurnImage.turn_id == turn.id,
                ).order_by(TurnImage.position)):
                    content += f"\n<{self.settings.public_url.rstrip('/')}/api/uploads/{upload.id}|{html.escape(upload.name).replace('|', '¦')}>"
            segments = split_reply(content, limit=2800) or ["Attached files"]
            avatar_url = await ingress._slack_avatar_url(author, scopes) if post_as_author else None
            staged = []
            for index, part in enumerate(segments):
                if post_as_author:
                    value = {
                        "text": part + (" (edited)" if source.revision > 0 and index == 0 else ""),
                        "username": author.display_name,
                    }
                    if avatar_url is not None:
                        value["icon_url"] = avatar_url
                else:
                    value = {
                        "text": f"*{html.escape(author.display_name, quote=False)} "
                        f"({'edited in' if source.revision else 'from'} Moyai)*\n{part}",
                    }
                staged.append((f"web-input:{message.identity}:{source.revision}:{index}", value))
            await self.queue_batch(turn, thread, staged)

    async def _slack_avatar_url(self, author: User, scopes: set[str]) -> str | None:
        if not author.slack_user_id or "users:read" not in scopes:
            return None
        try:
            async with asyncio.timeout(8):
                token = await self.bot_token()
                result = await self.connectors.request(
                    "GET",
                    "https://slack.com/api/users.info",
                    headers={"Authorization": "Bearer " + token},
                    params={"user": author.slack_user_id},
                    allowed_errors=("user_not_found", "missing_scope", "ratelimited"),
                )
        except Exception as error:  # noqa: BLE001 - Avatar failures must not block message staging.
            logger.debug("Slack sender avatar lookup failed (%s).", type(error).__name__)
            return None
        user = result.get("user") if isinstance(result, dict) else None
        profile = user.get("profile") if isinstance(user, dict) else None
        if (
            not isinstance(result, dict) or result.get("ok") is not True
            or not isinstance(user, dict) or user.get("id") != author.slack_user_id
            or not isinstance(profile, dict)
        ):
            return None
        for value in (profile.get("image_192"), profile.get("image_72")):
            if not isinstance(value, str) or not value or len(value) > 2048 or any(char.isspace() for char in value):
                continue
            try:
                parsed = urlsplit(value)
                if (
                    parsed.scheme == "https" and parsed.hostname
                    and parsed.username is None and parsed.password is None
                ):
                    return value
            except ValueError:
                continue
        return None

    async def interact(self, payload: dict[str, Any]):
        bot = await source_database(self.installation)
        if any(payload.get(key) is not None and not isinstance(payload[key], dict)
               for key in ("team", "user", "channel", "message")):
            raise HTTPException(400, "Invalid Slack interaction fields.")
        team = (payload.get("team") or {}).get("id")
        user = (payload.get("user") or {}).get("id")
        channel = (payload.get("channel") or {}).get("id")
        actions = payload.get("actions")
        if not isinstance(team, str) or team != bot["team_id"] or not isinstance(user, str) or not ID.fullmatch(user):
            raise HTTPException(403, "Invalid Slack interaction identity.")
        if navigation_action(payload):
            return
        if not isinstance(actions, list) or len(actions) != 1 or not isinstance(actions[0], dict):
            raise HTTPException(422, "Choose one current approval.")
        action, turn_id = actions[0].get("action_id"), actions[0].get("value")
        if action == CHOICE_ACTION:
            return
        if action not in {"moyai_native_approve", "moyai_native_deny", SUBMIT_ACTION} or not isinstance(turn_id, str):
            raise HTTPException(409, "This Slack action requires the Moyai session.")
        message_ts = (payload.get("message") or {}).get("ts")
        if not isinstance(message_ts, str) or not STAMP.fullmatch(message_ts):
            raise HTTPException(403, "This action has no confirmed Slack message.")
        actor, _ = await self.actor(team, user)
        async with self.runtime.database.sessions() as db:
            turn = await db.get(Turn, turn_id)
            thread = await db.scalar(select(SlackThread).where(SlackThread.session_id == turn.session_id)) if turn else None
            binding = await db.get(ProductSlackBinding, turn.session_id) if turn else None
            if (
                turn is None or turn.status != "waiting" or not turn.conversation
                or thread is None or thread.team_id != team or thread.channel_id != channel
                or saved_slack_app(thread.slack_app) != self.app
                or (payload.get("message") or {}).get("thread_ts") != thread.thread_ts
                or binding is None or binding.paused or binding.connection_authority != bot["authority"]
                or saved_slack_app(binding.slack_app) != self.app
                or (self.app == "dot" and not thread.channel_id.startswith("D"))
            ):
                raise HTTPException(403, "This approval is unavailable to this Slack sender.")
            delivery = await db.scalar(select(Delivery).where(
                Delivery.identity == f"product-slack:{turn.id}:waiting:0",
                Delivery.session_id == turn.session_id, Delivery.status == "sent",
            ))
            receipt = json.loads(self.runtime.security.unseal(delivery.receipt)) if delivery and delivery.receipt else {}
            destination = json.loads(delivery.destination) if delivery else {}
            delivered = json.loads(self.runtime.security.unseal(delivery.content)) if delivery else {}
            actions_sent = [
                element for block in delivered.get("blocks", []) if block.get("type") == "actions"
                for element in block.get("elements", [])
            ]
            if (
                delivery is None or saved_slack_app(delivery.slack_app) != self.app
                or receipt.get("ts") != message_ts or destination.get("channel") != channel
                or destination.get("thread_ts") != thread.thread_ts
                or not any(item.get("action_id") == action and item.get("value") == turn.id for item in actions_sent)
            ):
                raise HTTPException(403, "This action does not belong to the confirmed request message.")
            pending = ConversationTypeAdapter.validate_json(
                self.runtime.security.unseal(turn.conversation),
            ).deferred_tool_requests
            approval_calls = pending.approvals if pending is not None else []
            if action in {"moyai_native_approve", "moyai_native_deny"} and not approval_calls:
                raise HTTPException(409, "Answer the current request in Moyai.")
        actor = await self.web.input_actor(actor, turn.session_id)
        from .product_requester import answer_actor
        from .product_slack_controls import record_replies, resume_replies, submit_choices
        if action == SUBMIT_ACTION:
            text = await submit_choices(self.runtime, actor, turn, pending, payload.get("state") or {})
            if text:
                await self.notice(actor, thread, "answer:" + interaction_key(actions[0], message_ts), text)
            return
        resumed_actor = await answer_actor(self.runtime, actor, turn)
        await record_replies(self.runtime, resumed_actor, turn, approvals={
            call.tool_call_id: action == "moyai_native_approve" for call in approval_calls
        })
        await resume_replies(self.runtime, resumed_actor, turn)

    async def delivery_allowed(self, delivery: Delivery) -> bool:
        from .bot_slack_delivery import is_bot_delivery
        if is_bot_delivery(delivery):
            return False
        from .dot_notifications import allowed, is_dot_delivery
        if saved_slack_app(delivery.slack_app) != self.app:
            return False
        if is_dot_delivery(delivery):
            return await allowed(self, delivery)
        bot = await source_database(self.installation)
        async with self.runtime.database.sessions() as db:
            binding = await db.get(ProductSlackBinding, delivery.session_id)
            session = await db.get(Session, delivery.session_id)
            turn = await db.get(Turn, delivery.turn_id)
            actor = await db.get(User, turn.actor_id) if turn else None
            admitted = await db.get(ProductTurnAuthority, delivery.turn_id)
            web_allowed = False
            if session and session.surface == "web":
                link = await db.get(SlackWebLink, session.id)
                if link is not None and link.status == "linked":
                    try:
                        await self.web.current(db, link)
                        web_allowed = True
                    except HTTPException as error:
                        if error.status_code >= 500:
                            raise
            destination = json.loads(delivery.destination)
            if destination.get("input"):
                source = await db.get(MessageSource, destination.get("input_message", ""))
                if (source is None or source.revision != destination.get("input_revision")
                        or not source.mirror or turn is None or turn.status == "stopped"):
                    return False
        control = destination.get("control") is True
        if (
            binding is None or binding.connection_authority != bot["authority"]
            or saved_slack_app(binding.slack_app) != self.app
            or (binding.paused and not control) or session is None or session.deleted
            or not (web_allowed or (self.app == "dev" and session.visibility == "shared" and session.surface == "slack"))
            or actor is None or not actor.enabled or admitted is None
            or (not control and turn and turn.finished_at and turn.finished_at <= binding.delivery_after)
        ):
            return False
        try:
            await self.product.identity.require_current(ProductGrant(admitted.actor_id, admitted.authority_version))
        except HTTPException as error:
            if error.status_code >= 500:
                raise
            return False
        return True

    async def _claim(self, delivery: Delivery) -> str | None:
        from .slack_progress import claim_delivery

        if self.stopping.is_set():
            return None
        from .dot_notifications import is_dot_delivery
        if is_dot_delivery(delivery):
            from .dot_slack_threads import refresh_recipient
            await refresh_recipient(self, delivery)
        token = await self.bot_token()
        if not await self.delivery_allowed(delivery):
            return None
        if self.stopping.is_set():
            return None
        if not await claim_delivery(self.runtime, delivery, product=True):
            return None
        try:
            still_allowed = await self.delivery_allowed(delivery)
        except BaseException:
            await self._settle(delivery.id, "pending")
            raise
        if not still_allowed:
            await self._settle(delivery.id, "suppressed")
            return None
        return token

    async def deliver(self, client: httpx.AsyncClient, delivery: Delivery):
        if self.stopping.is_set():
            return
        if not await self.delivery_allowed(delivery):
            async with self.runtime.database.sessions.begin() as db:
                await db.execute(update(Delivery).where(
                    Delivery.id == delivery.id, Delivery.status == "pending",
                ).values(status="suppressed"))
            return

        destination = json.loads(delivery.destination)
        content = json.loads(self.runtime.security.unseal(delivery.content))
        from .dot_notifications import is_dot_delivery, slack_content
        if is_dot_delivery(delivery):
            content = slack_content(content, self.settings.public_url, delivery.session_id)
        if SlackFileDelivery.is_content(content):
            if not await SlackFileDelivery.ready(self.runtime, content):
                return
            token = await self._claim(delivery)
            if token is None:
                return

            async def before_send():
                if not await self.delivery_allowed(delivery):
                    raise PermissionError("Slack file delivery is no longer authorized.")

            try:
                receipt = await SlackFileDelivery.send(
                    client,
                    content,
                    destination,
                    objects=self.runtime.objects,
                    headers={"Authorization": "Bearer " + token},
                    before_send=before_send,
                )
            except asyncio.CancelledError as exc:
                await self._settle(delivery.id, "rejected", {"error": str(exc)})
                raise
            except Exception as exc:  # noqa: BLE001  # [BLE001] Failed uploads must settle rejected.
                await self._settle(delivery.id, "rejected", {"error": str(exc)})
                return
            await self._settle(delivery.id, "sent", receipt)
            return

        from .slack_progress import reply_target
        ready, reply_ts = await reply_target(self.runtime, delivery, product=True)
        if not ready:
            return
        reply = RichReply(
            text=content["text"], blocks=tuple(content.get("blocks") or ()),
            attachments=tuple(content.get("attachments") or ()),
        )
        metadata = {"event_type": "moyai_delivery", "event_payload": {"id": delivery.id}}
        # AgentChat's thread renderer requires a root. A new Dot conversation
        # uses its same rich payload in Slack's native top-level post operation.
        request = {
            "method": "chat.postMessage",
            "payload": {**rich_payload(reply), "channel": destination["channel"], "metadata": metadata},
        } if is_dot_delivery(delivery) else message_request(
            reply,
            channel_id=destination["channel"], thread_ts=destination["thread_ts"], message_ts=reply_ts,
            metadata=metadata,
            username=content.get("username"),
            icon_url=content.get("icon_url"),
            fallback_blocks=False,
        )
        # Refresh only the installation bot. Never use personal/shared user OAuth.
        token = await self._claim(delivery)
        if token is None:
            return
        try:
            # AgentChat owns provider rendering/routing; this durable host owns
            # the one-attempt effect and reconciliation after an uncertain send.
            response = await client.post(
                request["method"], headers={"Authorization": "Bearer " + token}, json=request["payload"],
            )
            if response.status_code == 429:
                await self._retry_rejected(delivery.id, response.headers.get("Retry-After", "30"))
                return
            response.raise_for_status()
            result = response.json()
            if not isinstance(result, dict):
                return
        except (httpx.HTTPError, ValueError):
            # Sending survives lost response/process death/cancellation. There
            # is no timeout-based replay; reconciliation reads Slack metadata.
            return
        status = (
            "sent" if result.get("ok") and result.get("ts")
            else "rejected" if result.get("ok") is False else "sending"
        )
        if is_dot_delivery(delivery) and status == "sent" and (
            result.get("channel") != destination["channel"]
            or not isinstance(result.get("ts"), str) or not STAMP.fullmatch(result["ts"])
        ):
            status = "sending"
        if result.get("ok") is False and result.get("error") == "ratelimited":
            await self._retry_rejected(delivery.id, result.get("retry_after", 30))
            return
        await self._settle(delivery.id, status, result)

    async def _schedule(self, identity: str, delay: float):
        async with self.runtime.database.sessions.begin() as db:
            row = await db.get(DeliverySchedule, identity)
            if row is None:
                row = DeliverySchedule(delivery_id=identity)
                db.add(row)
            row.checked_at = time.time()
            row.next_attempt = row.checked_at + delay

    async def _retry_rejected(self, identity: str, retry_after: Any):
        try:
            delay = max(5, min(3600, float(retry_after)))
        except (ValueError, TypeError):
            delay = 30
        await self._schedule(identity, delay)
        await self._settle(identity, "pending", {"ok": False, "error": "ratelimited", "retry_after": delay})

    async def _settle(self, identity: str, status: str, receipt: dict[str, Any] | None = None):
        async def write():
            async with self.runtime.database.sessions.begin() as db:
                from .dot_notifications import is_dot_delivery
                from .dot_slack_threads import finalize
                delivery = await db.get(Delivery, identity, with_for_update=True)
                if delivery is None or delivery.status != "sending":
                    return
                if status == "sent" and is_dot_delivery(delivery):
                    await finalize(self.runtime.database, db, delivery, receipt or {})
                values: dict[str, Any] = {"status": status}
                if receipt is not None:
                    values["receipt"] = self.runtime.security.seal(receipt)
                await db.execute(update(Delivery).where(
                    Delivery.id == identity, Delivery.status == "sending",
                ).values(**values))

        task = asyncio.create_task(write())
        cancelled = None
        while True:
            try:
                await asyncio.shield(task)
                break
            except asyncio.CancelledError as error:
                if task.cancelled():
                    raise
                cancelled = error
        if cancelled is not None:
            raise cancelled

    async def pump(self, client: httpx.AsyncClient | None = None):
        await self.stage()
        from .slack_progress import stage_progress
        await stage_progress(self.runtime, product=True)
        async with self.runtime.database.sessions() as db:
            deliveries = []
            for status in ("pending", "sending"):
                deliveries.extend(await db.scalars(select(Delivery).outerjoin(
                    DeliverySchedule, DeliverySchedule.delivery_id == Delivery.id,
                ).where(
                    Delivery.identity.startswith("product-slack:"), Delivery.status == status,
                    func.coalesce(DeliverySchedule.next_attempt, 0) <= time.time(),
                ).order_by(func.coalesce(DeliverySchedule.checked_at, 0), Delivery.created_at).limit(10)))
        if client is None:
            async with httpx.AsyncClient(base_url="https://slack.com/api/", timeout=20) as own:
                channels = await self._deliver_batch(own, deliveries)
                await self.source_notices(own, channels)
        else:
            channels = await self._deliver_batch(client, deliveries)
            await self.source_notices(client, channels)

    async def _deliver_batch(self, client: httpx.AsyncClient, deliveries: list[Delivery]):
        from .slack import reconcile_one
        from .slack_progress import skip_obsolete

        channels: set[str] = set()
        for delivery in deliveries:
            if self.stopping.is_set():
                break
            ingress = self.for_app(delivery.slack_app)
            # Rotate even entries blocked behind another message in the same
            # channel. Unknown sends never occupy the entire pending-send lane.
            await self._schedule(delivery.id, 30 if delivery.status == "sending" else 3)
            if delivery.status == "pending":
                if await skip_obsolete(self.runtime, delivery, product=True):
                    continue
                channel = json.loads(delivery.destination)["channel"]
                if channel in channels:
                    continue
                channels.add(channel)
                try:
                    await ingress.deliver(client, delivery)
                except SlackInstallationUnavailable:
                    continue
            else:
                from .dot_notifications import allowed, is_dot_delivery
                try:
                    permitted = (
                        await allowed(ingress, delivery, reconcile=True) if is_dot_delivery(delivery)
                        else await ingress.delivery_allowed(delivery)
                    )
                    if not permitted:
                        continue
                    token = await ingress.bot_token()
                except SlackInstallationUnavailable:
                    continue
                # Reconciliation is a read and may retry; never post again.
                await reconcile_one(
                    self.runtime, client, delivery, headers={"Authorization": "Bearer " + token},
                )
        return channels

    async def source_notices(self, client: httpx.AsyncClient, channels: set[str]):
        """Only our review notices use the old run-bound outbox; no old answers."""
        rows = await source_database(
            self.store.rows,
            """SELECT o.*,t.channel,t.thread_ts,t.team_id FROM slack_outbox o
               JOIN slack_threads t ON t.run_id=o.run_id JOIN runs r ON r.id=o.run_id
               WHERE o.kind='native_review' AND o.status='pending'
                 AND r.private_owner_id='' AND r.deleted_at='' AND r.deletion_requested_at=''
               ORDER BY o.id LIMIT 10""",
        )
        for row in rows:
            if self.stopping.is_set():
                break
            if row["channel"] in channels:
                continue
            channels.add(row["channel"])
            metadata = json.loads(row["metadata"])

            async def authorized(row=row, metadata=metadata):
                bot = await source_database(self.installation)
                if bot["team_id"] != row["team_id"] or bot["authority"] != metadata["connection_authority"]:
                    raise HTTPException(403, "The historical Slack destination changed.")
                await self.product.identity.require_current(ProductGrant(
                    metadata["actor_id"], metadata["authority_version"],
                ))

            try:
                await authorized()
            except HTTPException as error:
                if error.status_code >= 500:
                    raise
                await source_database(self.store.execute,
                                      "UPDATE slack_outbox SET status='skipped' WHERE id=? AND status='pending'", (row["id"],))
                continue
            request = message_request(
                RichReply(row["text"]), channel_id=row["channel"], thread_ts=row["thread_ts"],
                metadata={"event_type": "moyai_delivery", "event_payload": {"id": "source:" + str(row["id"])}},
                fallback_blocks=False,
            )
            token = await self.connectors.slack_bot_token()
            claim = {"owned": False}

            def reserve(row=row, claim=claim):
                claim["owned"] = bool(self.store.execute(
                    """UPDATE slack_outbox SET status='sending' WHERE id=? AND status='pending'
                       AND EXISTS(SELECT 1 FROM runs r WHERE r.id=slack_outbox.run_id
                         AND r.private_owner_id='' AND r.deleted_at='' AND r.deletion_requested_at='')""",
                    (row["id"],),
                ))

            if self.stopping.is_set():
                return
            try:
                await source_database(reserve)
            except asyncio.CancelledError:
                # database() drained the actual CAS. Only its successful owner
                # can return this proven-unsent row to pending.
                if claim["owned"]:
                    await source_database(self.store.execute,
                                          "UPDATE slack_outbox SET status='pending' WHERE id=? AND status='sending'", (row["id"],))
                raise
            if not claim["owned"]:
                continue
            try:
                await authorized()
            except BaseException:
                await source_database(self.store.execute,
                                      "UPDATE slack_outbox SET status='pending' WHERE id=? AND status='sending'", (row["id"],))
                raise
            try:
                response = await client.post(
                    request["method"], headers={"Authorization": "Bearer " + token}, json=request["payload"],
                )
                response.raise_for_status()
                result = response.json()
                if not isinstance(result, dict) or not result.get("ok") or not result.get("ts"):
                    raise ValueError("Slack did not confirm the review notice.")
            except (httpx.HTTPError, ValueError, asyncio.CancelledError) as error:
                await source_database(self.store.execute,
                                      "UPDATE slack_outbox SET status='uncertain' WHERE id=? AND status='sending'", (row["id"],))
                if isinstance(error, asyncio.CancelledError):
                    raise
                continue
            # Confirmed receipt persistence is outside the ambiguous-send catch.
            await source_database(self.store.execute,
                                  "UPDATE slack_outbox SET status='sent',slack_ts=? WHERE id=? AND status='sending'",
                                  (result["ts"], row["id"]))

    def routes(self) -> APIRouter:
        from app.coordinator_handoff import bounded_body
        from app.db import database

        router = APIRouter()

        @router.post("/hooks/slack")
        @router.post("/hooks/slack/events")
        async def event(request: Request):
            return await self.inbox.receive_event(request)

        @router.post("/hooks/slack/dot/events", operation_id="receiveSlackDotEvent", response_model_exclude_none=True)
        async def dot_event(request: Request) -> SlackDotHookResponse:
            return SlackDotHookResponse.model_validate(await self.inbox.receive_event(request, dot=True))

        @router.post("/hooks/slack/interactions")
        async def interaction(request: Request):
            return await enqueue_interaction(request, self)

        @router.post("/hooks/slack/dot/interactions", operation_id="receiveSlackDotInteraction", response_model_exclude_none=True)
        async def dot_interaction(request: Request) -> SlackDotHookResponse:
            return SlackDotHookResponse.model_validate(await enqueue_interaction(request, self.dot))

        async def enqueue_interaction(request: Request, ingress: ProductSlack):
            raw = await bounded_body(request, 65536)
            ingress.verify_signature(raw, request.headers)
            try:
                values = parse_qs(raw.decode(), strict_parsing=True)
                if len(values["payload"]) != 1:
                    raise ValueError()
                payload = json.loads(values["payload"][0])
                if not isinstance(payload, dict):
                    raise TypeError()
            except (ValueError, TypeError, KeyError, UnicodeDecodeError):
                raise HTTPException(400, "Invalid Slack interaction.") from None
            prefix = "native-interaction:"
            if ingress.app == "dot" or "api_app_id" in payload:
                team = payload.get("team")
                await ingress.verify_envelope(payload, team.get("id") if isinstance(team, dict) else None)
            if ingress.app == "dot":
                prefix = "dot:native-interaction:"
            key = prefix + hashlib.sha256(raw).hexdigest()
            await database(self.inbox.enqueue, key, self.inbox.envelope(
                {"type": "native_interaction", "payload": payload}, dot=ingress.app == "dot",
            ))
            self.inbox.wake.set()
            return {"ok": True}

        return router

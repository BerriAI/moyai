"""Owned bot transport loops around native admission and the shared outbox.

The existing coordinator fence (or exclusive standalone process) owns this
lifetime. Scheduling is durable; receipts, source checks and exactly-once native
admission remain in their existing modules. No model work runs in the webhook.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING

from app.coordinator_handoff import HookInbox
from fastapi import HTTPException
from sqlalchemy import and_, func, or_, select, update

from .background_stop import finish, pause
from .bot_execution import AUTHORITY
from .bot_execution_models import BotSession, BotTurnAuthority
from .bot_slack_controls import BotSlackControls
from .bot_slack_delivery import PREFIX, BotSlackDelivery, parse_destination
from .bot_slack_files import BotSlackFiles
from .bot_slack_models import BotSlackInboxSchedule, BotSlackTurnSource
from .bot_slack_profiles import BotSlackProfiles
from .models import Delivery, Event, SlackInbox, Turn, now

if TYPE_CHECKING:
    from .runtime import Runtime

logger = logging.getLogger(__name__)
RETRY_SECONDS = 30
PROFILE_POLL_SECONDS = 60


class BotSlackRuntime:
    def __init__(self, runtime: Runtime):
        self.runtime, self.database = runtime, runtime.database
        self.files = BotSlackFiles(runtime)
        self.profiles = BotSlackProfiles(self.database)
        self.controls = BotSlackControls(self.database)
        self.delivery = BotSlackDelivery(runtime)
        self.stopping = asyncio.Event()
        self.tasks: list[asyncio.Task[None]] = []

    def start(self) -> None:
        if self.tasks or self.stopping.is_set():
            raise RuntimeError("Bot Slack background lifecycle already started.")
        self.tasks = [
            asyncio.create_task(self.watch(self.inputs, 2), name="bot-slack-inputs"),
            asyncio.create_task(self.watch(self.refresh, 10), name="bot-slack-profiles"),
            asyncio.create_task(self.watch(self.outputs, 2), name="bot-slack-delivery"),
            asyncio.create_task(self.watch(self.database.bot_teams.pump, 2), name="bot-teams"),
        ]

    def stop_admitting(self) -> None:
        self.stopping.set()

    async def close(self) -> None:
        self.stop_admitting()

        async def drain():
            results = await asyncio.gather(*self.tasks, return_exceptions=True)
            self.tasks.clear()
            for result in results:
                if isinstance(result, BaseException):
                    raise result
        await finish(asyncio.create_task(drain(), name="bot-slack-drain"))

    async def watch(self, operation: Callable[[], Awaitable[None]], seconds: float) -> None:
        while not self.stopping.is_set():
            try:
                await operation()
            except asyncio.CancelledError:
                raise
            except Exception as error:  # noqa: BLE001 - durable retry, without logging private input or credentials
                logger.warning("Bot Slack or Teams work remains saved (%s).", type(error).__name__)
            await pause(seconds, self.stopping)

    async def schedule(self, inbox_id: str, delay: float) -> None:
        async with self.database.sessions.begin() as db:
            # Serialize both input and profile scheduling on their retained source.
            await db.execute(update(SlackInbox).where(
                SlackInbox.id == inbox_id,
            ).values(status=SlackInbox.status))
            saved = await db.get(BotSlackInboxSchedule, inbox_id)
            if saved is None:
                saved = BotSlackInboxSchedule(inbox_id=inbox_id)
                db.add(saved)
            saved.checked_at = now()
            saved.next_attempt = (datetime.now(UTC) + timedelta(seconds=delay)).isoformat()

    async def pending(self, *, profiles: bool = False) -> list[str]:
        async with self.database.sessions() as db:
            query = select(SlackInbox.id).outerjoin(
                BotSlackInboxSchedule, BotSlackInboxSchedule.inbox_id == SlackInbox.id,
            ).where(func.coalesce(BotSlackInboxSchedule.next_attempt, "") <= now())
            if profiles:
                from .product_drain import TERMINAL_TURNS

                unfinished = select(BotSlackTurnSource.turn_id).join(
                    Turn, Turn.id == BotSlackTurnSource.turn_id,
                ).join(BotSession, BotSession.session_id == Turn.session_id).where(
                    BotSlackTurnSource.inbox_id == SlackInbox.id,
                    or_(
                        Turn.status.not_in(TERMINAL_TURNS),
                        and_(
                            BotSession.role.in_(["slack", "coordinator"]), Turn.status.in_(["completed", "failed", "stopped"]),
                            ~select(Event.id).where(
                                Event.identity == (PREFIX + Turn.id + ":" + Turn.status + ":staged"),
                            ).exists(),
                        ),
                        select(Delivery.id).where(
                            Delivery.turn_id == Turn.id, Delivery.slack_app == "bot",
                            Delivery.status.in_(["pending", "sending"]),
                        ).exists(),
                    ),
                )
                query = query.where(SlackInbox.status == "bot_admitted", unfinished.exists())
            else:
                query = query.where(SlackInbox.status == "bot_pending")
            return list(await db.scalars(query.order_by(
                func.coalesce(BotSlackInboxSchedule.checked_at, ""), SlackInbox.created_at, SlackInbox.id,
            ).limit(20)))

    async def inputs(self) -> None:
        for inbox_id in await self.pending():
            if self.stopping.is_set():
                break
            # Commit before network reads/admission, including on process loss.
            await self.schedule(inbox_id, RETRY_SECONDS)
            try:
                await self.profiles.refresh(inbox_id)
                await self.files.prepare(inbox_id)
                await self.database.bot_slack_inputs.admit(inbox_id)
            except (PermissionError, HTTPException) as error:
                if isinstance(error, HTTPException) and (error.status_code >= 500 or error.status_code == 429):
                    await self.schedule(inbox_id, HookInbox.retry_delay(error))
                    continue
                try:
                    await self.controls.reject(inbox_id)
                except (PermissionError, HTTPException) as denied:
                    if isinstance(denied, HTTPException) and (denied.status_code >= 500 or denied.status_code == 429):
                        await self.schedule(inbox_id, HookInbox.retry_delay(denied))
                        continue
                async with self.database.sessions.begin() as db:
                    await db.execute(update(SlackInbox).where(
                        SlackInbox.id == inbox_id, SlackInbox.status == "bot_pending",
                    ).values(status="bot_rejected"))
            except Exception as error:  # noqa: BLE001 - one unavailable input cannot starve other senders
                logger.warning("Bot Slack input remains saved (%s).", type(error).__name__)

    async def refresh(self) -> None:
        await self.recover_sources()
        for inbox_id in await self.pending(profiles=True):
            if self.stopping.is_set():
                break
            await self.schedule(inbox_id, PROFILE_POLL_SECONDS)
            try:
                await self.profiles.refresh(inbox_id)
            except Exception as error:  # noqa: BLE001 - preserve last observation and retry the original source
                logger.warning("Bot Slack profile refresh remains pending (%s).", type(error).__name__)
                if isinstance(error, HTTPException):
                    await self.schedule(inbox_id, HookInbox.retry_delay(error))

    async def recover_sources(self) -> None:
        """Rebuild maintenance indexes for turns admitted before schema v42.

        This copies only source IDs from sealed existing authority. It neither
        admits work nor changes the retained source or execution permissions.
        """
        async with self.database.sessions.begin() as db:
            rows = list(await db.scalars(select(BotTurnAuthority).join(
                Turn, Turn.id == BotTurnAuthority.turn_id,
            ).join(BotSession, BotSession.session_id == Turn.session_id).where(
                BotSession.audience != "web",
                ~select(BotSlackTurnSource.turn_id).where(
                    BotSlackTurnSource.turn_id == BotTurnAuthority.turn_id,
                ).exists(),
            ).order_by(BotTurnAuthority.created_at, BotTurnAuthority.turn_id).limit(100)))
            for row in rows:
                authority = AUTHORITY.validate_json(self.database.security.unseal(row.authority))
                if authority.slack is not None:
                    db.add(BotSlackTurnSource(turn_id=row.turn_id, inbox_id=authority.slack.inbox_id))

    async def outputs(self) -> None:
        await self.delivery.stage(stop=self.stopping)
        seen = set()
        for delivery in await self.delivery.pending():
            if self.stopping.is_set():
                break
            # Persist a check for every candidate, including parts waiting for
            # a predecessor. Uncertain sends retain their original send claim.
            async with self.database.sessions.begin() as db:
                await self.delivery.schedule(db, delivery.id, RETRY_SECONDS if delivery.status == "sending" else 2)
            try:
                target = parse_destination(delivery.destination)
                channel = (target.installation_id, target.generation, target.channel)
                if channel in seen:
                    continue
                seen.add(channel)
                if delivery.status == "sending":
                    await self.delivery.reconcile(delivery)
                else:
                    await self.delivery.deliver(delivery)
            except Exception as error:  # noqa: BLE001 - ledger owns retry/uncertain-send recovery
                logger.warning("Bot Slack delivery remains saved (%s).", type(error).__name__)
                async with self.database.sessions.begin() as db:
                    await self.delivery.schedule(
                        db, delivery.id, HookInbox.retry_delay(error) if isinstance(error, HTTPException) else RETRY_SECONDS,
                    )

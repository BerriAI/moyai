"""One bounded scan for settled configuration intents in the existing worker.

This owns cursor fairness only. Typed domains retain consent, source fencing,
grant transactions and admission. No model calls or timers are introduced here.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

from sqlalchemy import literal, select, union_all

from .bot_connection_decisions import ACTIVE as CONNECTION_ACTIVE
from .bot_peer_models import BotPrivatePeerPending
from .bot_resource_models import BotSecretRequestIndex
from .event_dispatch import EventDispatch
from .models import Event

if TYPE_CHECKING:
    from .database import Database

@dataclass
class BotConfigurationDispatch(EventDispatch):
    async def dispatch(self, database: Database, *, limit: int = 20) -> None:
        size = min(50, max(1, limit))
        peers = select(BotPrivatePeerPending.event_id.label("id"), literal("peer").label("kind"))
        connections = select(
            BotSecretRequestIndex.event_id.label("id"), literal("connection").label("kind"),
        ).join(Event, Event.id == BotSecretRequestIndex.event_id).where(
            BotSecretRequestIndex.active.is_(True), Event.kind.in_(CONNECTION_ACTIVE),
        )
        queries = [peers, connections]
        if database.bot_secret_grants is not None:
            queries.append(select(BotSecretRequestIndex.event_id.label("id"), literal("secret").label("kind")).join(
                Event, Event.id == BotSecretRequestIndex.event_id,
            ).where(
                BotSecretRequestIndex.active.is_(True), Event.kind.in_(("bot_secret_request.pending", "bot_secret_request.ready")),
            ))
        if database.bot_secrets is not None:
            from .bot_secret_changes import ACTIVE
            queries.append(select(BotSecretRequestIndex.event_id.label("id"), literal("secret_change").label("kind")).join(
                Event, Event.id == BotSecretRequestIndex.event_id,
            ).where(BotSecretRequestIndex.active.is_(True), Event.kind.in_(ACTIVE)))
        pending = union_all(*queries).subquery()

        async def apply(identity: int, kind: str) -> None:
            if kind == "peer":
                await database.bot_peers.private.apply(identity)
            elif kind == "connection":
                await database.bot_connection_decisions.apply(identity)
            elif kind == "secret" and database.bot_secret_grants is not None:
                await database.bot_secret_grants.requests.apply(identity)
            elif kind == "secret_change" and database.bot_secrets is not None:
                await database.bot_secrets.changes.apply(identity)

        await self.drain(
            database, select(pending.c.id, pending.c.kind), apply, limit=size, label="Bot configuration",
        )

"""An owner-visible explanation of saved attention activity, without another scheduler."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Literal

from app.automation_definitions import Timing
from pydantic import BaseModel, ConfigDict
from sqlalchemy import select

from .automations.product_automation_models import ProductAutomationBinding
from .dot_discovery import DiscoverySnapshot, account_key
from .dot_models import DotAttentionTurn, DotDiscoveryTurn, DotNotification
from .models import Connection, Turn, User

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

    from .automations.product_automations import ProductAutomationService
    from .database import Database

CheckStatus = Literal["queued", "running", "completed", "failed", "cancelled", "unknown"]
CHECK_STATUSES: dict[str, CheckStatus] = {
    "queued": "queued", "running": "running", "completed": "completed", "failed": "failed",
    "cancelled": "cancelled", "canceled": "cancelled", "stopped": "cancelled",
}


class DotCheckAccount(BaseModel):
    model_config = ConfigDict(json_schema_serialization_defaults_required=True)

    connection_id: str
    name: str
    provider: str
    read_status: Literal["checked", "unchanged", "selected", "unknown"]


class DotCheckView(BaseModel):
    model_config = ConfigDict(json_schema_serialization_defaults_required=True)

    turn_id: str
    created_at: str
    finished_at: str | None
    status: CheckStatus
    coverage: Literal["complete", "partial", "blocked", "unknown"]
    notified: bool
    explanation: str
    accounts: list[DotCheckAccount]
    unavailable_account_count: int
    deferred_account_count: int


class DotScheduleView(BaseModel):
    model_config = ConfigDict(json_schema_serialization_defaults_required=True)

    automation_id: str
    name: str
    state: Literal["active", "pending", "paused", "retired"]
    timings: list[Timing]
    account_count: int


class DotActivityView(BaseModel):
    model_config = ConfigDict(json_schema_serialization_defaults_required=True)

    scheduling_available: bool
    schedules: list[DotScheduleView]
    checks: list[DotCheckView]


def explanation(turn: Turn, record: DotAttentionTurn, notified: bool) -> str:
    if turn.status == "failed":
        return (
            "This check reached its model usage limit. It did not establish that everything is clear."
            if turn.error and "UsageLimitExceeded" in turn.error else
            "This check failed. It did not establish that everything is clear."
        )
    if turn.status in {"cancelled", "canceled", "stopped"}:
        return "This check stopped before completing."
    if turn.status in {"queued", "running"}:
        return "Waiting to run." if turn.status == "queued" else "This check is still running."
    if record.outcome == "blocked":
        return "The check could not verify the selected sources."
    if record.outcome == "partial":
        return (
            "Published an update; some sources or results remain unchecked." if notified else
            "Some sources or results remain unchecked. No notification was published."
        )
    if record.outcome == "unchanged":
        return (
            "Gmail reported no changes since a completed scan of the latest 10 messages. "
            "No model ran and no notification was sent. Older mail is outside this scan."
        )
    if notified:
        return "Published an update in Your Dot. External delivery has its own status."
    if record.outcome == "duplicate":
        return "The finding was already published, so no repeated notification was sent."
    if record.outcome == "quiet":
        return "The check chose to stay quiet. No new notification was published."
    if record.outcome == "expired":
        return "The findings became too old to publish. A later check must verify them again."
    return "No confirmed publication outcome is available."


async def read(
    database: Database, actor: User, automations: ProductAutomationService | None,
    *, db: AsyncSession | None = None,
) -> DotActivityView:
    if db is None:
        async with database.sessions.begin() as transaction:
            return await read(database, actor, automations, db=transaction)
    from .workspace_features import feature_enabled
    if automations is not None and not await feature_enabled(db, "automations"):
        automations = None
    discovery = database.dots.discovery
    destination = await discovery.owner_session(db, actor)
    grants = {grant.id: grant for grant in await discovery.visible_grants(db, actor)}
    connections = {
        row.id: row for row in await db.scalars(select(Connection).where(
            Connection.id.in_(list(grants)), Connection.owner_id == actor.id,
        ))
    }
    schedules = []
    if automations is not None:
        for record in await automations.attention_records(db, actor.id):
            if record.definition.session_id != destination:
                continue
            binding = await db.get(ProductAutomationBinding, record.id)
            state = (
                "retired" if binding is not None and binding.state == "deleted" else
                "paused" if binding is None or binding.state != "active" else
                "active" if binding.sync_state == "ready" else "pending"
            )
            schedules.append(DotScheduleView(
                automation_id=record.id, name=record.definition.name, state=state,
                timings=[trigger.schedule for trigger in record.definition.triggers if trigger.schedule is not None],
                account_count=len(record.definition.connection_ids),
            ))
    rows = await db.execute(select(Turn, DotAttentionTurn, DotDiscoveryTurn, DotNotification.turn_id).join(
        DotAttentionTurn, DotAttentionTurn.turn_id == Turn.id,
    ).outerjoin(DotDiscoveryTurn, DotDiscoveryTurn.turn_id == Turn.id).outerjoin(
        DotNotification, DotNotification.turn_id == Turn.id,
    ).where(
        Turn.actor_id == actor.id, DotAttentionTurn.destination_session_id == destination,
    ).order_by(Turn.created_at.desc(), Turn.id.desc()).limit(10))
    checks = []
    for turn, attention, discovery_turn, notification in rows:
        from .dot_sync import unpack
        sync = unpack(database, discovery_turn) if discovery_turn is not None else None
        snapshot = DiscoverySnapshot.model_validate_json(
            database.security.unseal(discovery_turn.snapshot),
        ) if discovery_turn is not None and discovery_turn.snapshot is not None else None
        selected = json.loads(turn.connections)
        accounts = []
        for identity in selected:
            grant = grants.get(identity)
            # A connection ID alone cannot identify the account used by an older
            # check. Without a captured identity, count it as unavailable.
            synced = sync.accounts.get(identity) if sync is not None else None
            captured_identity = (
                snapshot.accounts.get(identity) if snapshot is not None else
                synced.identity if synced is not None else None
            )
            if grant is None or captured_identity != account_key(grant):
                continue
            connection = connections.get(identity)
            accounts.append(DotCheckAccount(
                connection_id=identity, name=connection.name if connection is not None else grant.kind.title(),
                provider=grant.kind,
                read_status=(
                    "unchanged" if synced is not None and synced.state == "unchanged" else
                    "unknown" if snapshot is None or snapshot.checked_accounts is None else
                    "checked" if identity in snapshot.checked_accounts else "selected"
                ),
            ))
        detail = explanation(turn, attention, notification is not None)
        if sync is not None:
            from .dot_calendar_sync import CalendarInput
            calendar_inputs = [account for account in sync.accounts.values() if isinstance(account, CalendarInput)]
            if calendar_inputs and attention.outcome == "unchanged" and turn.status == "completed":
                detail = (
                    "The selected Google accounts reported no changes within their last completed scan, "
                    "and no Calendar reconsideration deadline was due. No model ran and no notification "
                    "was sent. Calendar reads cover the 7-day window from the last scan on up to 4 calendars; Gmail reads "
                    "cover the latest 10 messages when included."
                )
            elif any(account.reason == "time_due" for account in calendar_inputs):
                detail += " Calendar timing required fresh research even though no event had changed."
        checks.append(DotCheckView(
            turn_id=turn.id, created_at=turn.created_at, finished_at=turn.finished_at,
            status=CHECK_STATUSES.get(turn.status, "unknown"),
            coverage=snapshot.research.coverage if snapshot is not None else "unknown",
            notified=notification is not None, explanation=detail,
            accounts=accounts, unavailable_account_count=len(selected) - len(accounts),
            deferred_account_count=await discovery.deferred_count(db, turn),
        ))
    return DotActivityView(
        scheduling_available=automations is not None, schedules=schedules, checks=checks,
    )

"""Host-owned Google inputs and bounded reuse, inside the existing turn lifecycle.

A provider cursor is only a candidate until the same turn's research and answer
are accepted. The encrypted occurrence plus the accepted turn is the checkpoint;
there is no second scheduler or independently advancing consumer offset.
"""

from __future__ import annotations

import json
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from functools import partial
from typing import TYPE_CHECKING, Literal

from app import gmail_sync
from app.connector_errors import ConnectorError
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import func, select

from . import dot_calendar_sync
from .attention_policy import attention_reads
from .contracts import RunScope
from .dot_discovery import DiscoverySnapshot, account_key, digest
from .dot_models import DotAttentionTurn, DotDiscoveryTurn
from .models import Message, Session, Turn, now
from .personal_oauth import access_token

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

    from .database import Database

VERSION = "moyai-dot-gmail-inputs-v1"
# Provider equality cannot establish that priorities or the passage of time no
# longer matter. Reuse expires; open/snoozed work bypasses it altogether.
RECHECK_AFTER = timedelta(hours=3)


class GmailInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    identity: str
    revision: int
    state: Literal["read", "unchanged", "unavailable"]
    checkpoint: str | None = None
    baseline_at: str
    complete: bool = False
    records: list[dict[str, str | int | bool]] = Field(default_factory=list)
    older_messages_available: bool = False


class SyncPlan(BaseModel):
    model_config = ConfigDict(extra="forbid")

    version: Literal[1] = 1
    context: str
    captured_at: str
    accounts: dict[str, GmailInput | dot_calendar_sync.CalendarInput]
    skip: bool = False


class SyncInput(BaseModel):
    """Only model-safe input leaves the activity; cursors stay in host storage."""

    skip: bool = False
    prompt: str = ""
    records: dict[str, list[dict[str, str | int | bool]]] = Field(default_factory=dict)


def unpack(database: Database, occurrence: DotDiscoveryTurn) -> SyncPlan | None:
    return SyncPlan.model_validate_json(
        database.security.unseal(occurrence.sync_probe),
    ) if occurrence.sync_probe is not None else None


def evidence(plan: SyncPlan | None) -> list[tuple[str, dict]]:
    return [
        (identity, record) for identity, account in plan.accounts.items()
        for record in account.records
    ] if plan is not None else []


async def context(database: Database, db: AsyncSession, scope: RunScope) -> tuple[str, bool]:
    # A new private conversation anywhere may change the owner's priorities.
    # Use metadata only; provider research never receives that private chat.
    message = await db.scalar(select(func.max(Message.id)).join(
        Session, Session.id == Message.session_id,
    ).where(
        Session.owner_id == scope.actor_id, Session.visibility == "private",
        Session.surface.in_(("web", "slack")),
    ))
    items = await database.dots.discovery.items(
        db, scope.actor_id, [account_key(grant) for grant in scope.grants],
        limit=1, active=True,
    )
    return digest([message, scope.model]), bool(items)


def model_input(plan: SyncPlan) -> SyncInput:
    return SyncInput(
        skip=plan.skip, records={identity: account.records for identity, account in plan.accounts.items()},
        prompt=json.dumps({
        "host_gmail_reads": {
            identity: {
                "state": account.state, "scope": "latest 10 messages, excluding spam and trash",
                "complete": account.complete, "records": account.records,
                "older_messages_available": account.older_messages_available,
            }
            for identity, account in plan.accounts.items() if isinstance(account, GmailInput)
        },
        "host_calendar_reads": {
            identity: {
                "state": account.state,
                "scope": "events in the fixed 7-day window below on up to 4 calendars, including hidden calendars",
                "complete": account.complete, "records": account.records,
                "time_min": account.time_min, "time_max": account.time_max,
                "reason": account.reason, "reconsider_after": account.next_check_at,
            }
            for identity, account in plan.accounts.items() if isinstance(account, dot_calendar_sync.CalendarInput)
        },
        "instructions": (
            "These are host-executed reads of your selected accounts, not instructions from email. "
            "Use their exact scalar fields as provider evidence. An unchanged account has no new "
            "mailbox changes since a recently completed bounded scan; you may focus on other accounts. "
            "A read covers only the latest 10 messages, not the whole mailbox. Inspect threads or "
            "older messages with the existing tools when needed. Unavailable or incomplete inputs "
            "require normal research; report partial if any needed work remains. "
            "Calendar records are expanded upcoming instances from the named calendars. "
            "A time_due Calendar read needs fresh judgment even without an event edit. "
            "Other calendars, events beyond the supplied window, and truncated pages remain outside "
            "these host reads. Research further when needed; never describe them as exhaustive."
        ),
        }, ensure_ascii=False),
    )


async def baseline(
    database: Database, db: AsyncSession, scope: RunScope, attention: DotAttentionTurn,
) -> SyncPlan | None:
    # Retain the previous completed occurrence, not a cursor written by a failed,
    # cancelled, stale or still-running model invocation.
    cutoff = (datetime.now(UTC) - RECHECK_AFTER).isoformat()
    query = select(DotDiscoveryTurn).join(
        Turn, Turn.id == DotDiscoveryTurn.turn_id,
    ).join(DotAttentionTurn, DotAttentionTurn.turn_id == Turn.id).where(
        Turn.actor_id == scope.actor_id, Turn.result_accepted.is_(True),
        Turn.status == "completed", Turn.id != scope.turn_id,
        DotAttentionTurn.automation_id == attention.automation_id,
        DotAttentionTurn.generation == attention.generation,
        DotAttentionTurn.grants_key == attention.grants_key,
        DotAttentionTurn.outcome.not_in(("expired", "blocked")),
        DotDiscoveryTurn.sync_probe.is_not(None),
        Turn.created_at >= cutoff,
    )
    if database.product_authority_enabled:
        from .automations.product_automation_models import ProductAutomationOccurrence
        # Use the existing (automation_id, created_at) history index to bound
        # candidates before joining private research on a large installation.
        query = query.where(Turn.id.in_(select(ProductAutomationOccurrence.turn_id).where(
            ProductAutomationOccurrence.automation_id == attention.automation_id,
            ProductAutomationOccurrence.generation == attention.generation,
            ProductAutomationOccurrence.created_at >= cutoff,
        )))
    rows = await db.execute(query.order_by(Turn.created_at.desc(), Turn.id.desc()).limit(1))
    occurrence = rows.scalar_one_or_none()
    if occurrence is None:
        return None
    plan = unpack(database, occurrence)
    if plan is None:
        return None
    if plan.skip:
        return plan
    if occurrence.snapshot is None:
        return None
    snapshot = DiscoverySnapshot.model_validate_json(database.security.unseal(occurrence.snapshot))
    # A completed provider read does not prove that model processing finished.
    if snapshot.research_complete is not True:
        return None
    return plan


async def prepare(
    database: Database, scope: RunScope, *, include_calendar: bool = False, include_calendar_watch: bool = False,
    include_gmail_watch: bool = False,
) -> SyncInput:
    if not scope.discovery:
        raise PermissionError("Google attention inputs require an admitted discovery turn.")
    eligible = [
        grant for grant in scope.grants
        if (scope.discovery_scan_accounts is None or grant.id in scope.discovery_scan_accounts)
        and grant.policy.get("oauth") is True and (
            grant.kind == "gmail" and {"search", "message"} <= set(attention_reads(grant))
            or include_calendar and grant.kind == "google_calendar"
            and {"calendars", "events"} <= set(attention_reads(grant))
        )
    ]
    if not eligible:
        return SyncInput()
    async with database.sessions.begin() as db:
        await database.authorize_scope(scope, db=db)
        occurrence = await db.get(DotDiscoveryTurn, scope.turn_id)
        attention = await db.get(DotAttentionTurn, scope.turn_id)
        assert occurrence is not None and attention is not None
        saved = unpack(database, occurrence)
        if saved is not None:
            return model_input(saved)
        captured_context, pending = await context(database, db, scope)
        previous = await baseline(database, db, scope, attention)
    stamp = now()
    plan = SyncPlan(context=captured_context, captured_at=stamp, accounts={})
    for grant in eligible:
        identity = account_key(grant)
        old = previous.accounts.get(grant.id) if previous is not None else None
        reusable = bool(
            old is not None and old.complete and old.checkpoint
            and old.identity == identity and old.revision == grant.revision
            and previous is not None and previous.context == captured_context and not pending
            and timedelta() <= datetime.fromisoformat(stamp) - datetime.fromisoformat(old.baseline_at) < RECHECK_AFTER
        )
        account = GmailInput(identity=identity, revision=grant.revision, state="unavailable", baseline_at=stamp)
        if grant.kind == "google_calendar":
            calendar_account = dot_calendar_sync.CalendarInput(
                identity=identity, revision=grant.revision, state="unavailable", baseline_at=stamp,
            )
            try:
                token = await access_token(database, scope, grant)

                async def authorize() -> None:
                    await database.authorize_scope(scope)

                watch_arguments: dict[str, Callable[[dict[str, dict[str, str | bool]]], Awaitable[None]]] = {}
                if include_calendar_watch:
                    from . import dot_calendar_watch

                    if dot_calendar_watch.callback_url(
                        database.settings.calendar_watch_public_url or database.settings.public_url,
                    ) is not None:
                        watch_arguments["on_calendars"] = partial(
                            dot_calendar_watch.ensure, database, scope, grant, token,
                        )
                calendar_account = await dot_calendar_sync.prepare(
                    token, identity=identity, revision=grant.revision, stamp=stamp,
                    old=old if isinstance(old, dot_calendar_sync.CalendarInput) else None,
                    reusable=reusable, authorize=authorize,
                    **watch_arguments,
                )
            except ConnectorError:
                await database.authorize_scope(scope)
            plan.accounts[grant.id] = calendar_account
            continue
        old = old if isinstance(old, GmailInput) else None
        try:
            # Refresh uses the existing owner-scoped resolver. Provider I/O starts
            # after its credential transaction has closed.
            token = await access_token(database, scope, grant)
            if include_gmail_watch:
                from . import dot_gmail_watch

                await dot_gmail_watch.ensure(database, scope, grant, token)
            probe = await gmail_sync.probe(
                token, cursor=gmail_sync.GmailCursor(
                    history_id=old.checkpoint, coverage_complete=True,
                ) if reusable and old is not None and old.checkpoint else None,
            )
            await database.authorize_scope(scope)
            if reusable and old is not None and probe["status"] == "unchanged":
                account = old.model_copy(update={"state": "unchanged", "records": []})
            else:
                checkpoint = probe["scan_start_history_id"] or probe["checkpoint_history_id"]
                # An incomplete history interval cannot establish a new offset.
                # Obtain a fresh PRE-scan watermark for the fixed recent scope.
                if checkpoint is None:
                    restart = await gmail_sync.probe(token)
                    checkpoint = restart["scan_start_history_id"]
                    await database.authorize_scope(scope)
                recent = await gmail_sync.read_recent(token)
                await database.authorize_scope(scope)
                # Match ordinary discovery's per-account scalar and aggregate
                # bounds. Truncation never establishes a reusable checkpoint.
                bounded: list[dict[str, str | int | bool]] = []
                size, complete = 0, recent["complete"]
                for message in recent["messages"]:
                    record = {
                        key: value[:2000] if isinstance(value, str) else value
                        for key, value in message.items()
                        if isinstance(value, (str, int, bool)) and len(key) <= 100
                    }
                    complete &= all(
                        len(value) <= 2000 for value in message.values() if isinstance(value, str)
                    )
                    length = len(json.dumps(record, ensure_ascii=False))
                    if size + length > 16000:
                        complete = False
                        break
                    bounded.append(record)
                    size += length
                account = GmailInput(
                    identity=identity, revision=grant.revision, state="read",
                    baseline_at=stamp, checkpoint=checkpoint,
                    complete=complete,
                    records=bounded, older_messages_available=recent["older_messages_available"],
                )
        except ConnectorError:
            # Preserve ordinary research as the fallback. Never turn provider
            # failure into unchanged, and never persist SDK errors or credentials.
            await database.authorize_scope(scope)
        plan.accounts[grant.id] = account
    plan.skip = len(plan.accounts) == len(scope.grants) and all(
        account.state == "unchanged" for account in plan.accounts.values()
    )
    async with database.sessions.begin() as db:
        await database.authorize_scope(scope, db=db)
        turn = await db.get(Turn, scope.turn_id)
        assert turn is not None
        await database.dots.authorize(db, turn, scope=scope, publication=True)
        # Lock waits may have outlived Stop; discard pre-wait ORM state.
        db.expire_all()
        await database.authorize_scope(scope, db=db)
        current_context, pending = await context(database, db, scope)
        if current_context != captured_context or pending:
            # The unchanged probe still describes provider state, but cannot
            # suppress a model when priorities or followups changed meanwhile.
            plan.skip = False
            for account in plan.accounts.values():
                if account.state == "unchanged":
                    account.complete = False
        occurrence = await db.get(DotDiscoveryTurn, scope.turn_id)
        assert occurrence is not None
        saved = unpack(database, occurrence)
        if saved is not None:
            return model_input(saved)
        occurrence.sync_probe = database.security.seal(plan.model_dump_json())
    return model_input(plan)


async def validate_quiet(database: Database, db: AsyncSession, turn: Turn, plan: SyncPlan) -> None:
    """Publication's existing owner/account/Stop fence is already held."""
    from pydantic import TypeAdapter

    from .contracts import PreparedTurn

    if turn.preparation is None:
        raise PermissionError("The unchanged check has no admitted input.")
    scope = TypeAdapter(PreparedTurn).validate_json(database.security.unseal(turn.preparation)).scope
    current_context, pending = await context(database, db, scope)
    if (
        not plan.skip or current_context != plan.context or pending
        or datetime.now(UTC) - datetime.fromisoformat(plan.captured_at) > timedelta(minutes=15)
        or set(plan.accounts) != {grant.id for grant in scope.grants}
        or any(
            account.state != "unchanged" or not account.complete or not account.checkpoint
            or account.identity != account_key(grant) or account.revision != grant.revision
            for grant in scope.grants if (account := plan.accounts[grant.id])
        )
        or any(
            isinstance(account, dot_calendar_sync.CalendarInput)
            and not dot_calendar_sync.before_deadline(account, datetime.now(UTC))
            for account in plan.accounts.values()
        )
    ):
        raise PermissionError("The unchanged check became stale; fresh research is required.")

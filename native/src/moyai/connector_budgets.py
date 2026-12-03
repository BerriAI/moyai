"""Durable source failure allowances at the existing connector dispatch boundary.

Reserve before I/O, refund confirmed success, retain failed/lost attempts. No
timers, queue, automatic retries, or age-based release of an outstanding claim.
ToolCaller and Temporal remain the execution owners.
"""

from __future__ import annotations

import asyncio
import math
import time
from dataclasses import dataclass
from typing import TYPE_CHECKING

from app.connector_errors import ConnectorError, ConnectorPhase, ConnectorReceipt
from pydantic import BaseModel, Field
from pydantic_ai import RunContext
from pydantic_ai.durable_exec.temporal import TemporalRunContext
from pydantic_ai.exceptions import ToolFailed
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from .contracts import RunScope
from .input_identity import input_identity
from .models import ConnectorBudget, Turn, new_id, now

if TYPE_CHECKING:
    from .database import Database


class SourceRetryPolicy(BaseModel):
    # Application defaults, frozen on first use for this input/source.
    failed_attempts: int = Field(default=3, ge=1, le=10)
    failed_seconds: float = Field(default=180, gt=0, le=900)
    operation_seconds: float = Field(default=60, gt=0, le=120)
    discovery_seconds: float = Field(default=15, gt=0, le=30)


class Reservation(BaseModel):
    seconds: float = Field(gt=0, le=120)
    started_at: str


class SourceState(BaseModel):
    policy: SourceRetryPolicy = Field(default_factory=SourceRetryPolicy)
    failures: int = Field(default=0, ge=0)
    failed_seconds: float = Field(default=0, ge=0, allow_inf_nan=False)
    attempts: int = Field(default=0, ge=0)
    pending: dict[str, Reservation] = Field(default_factory=dict, max_length=10)
    retry_at: float = Field(default=0, ge=0, allow_inf_nan=False)
    terminal: bool = False
    last_failure: ConnectorReceipt | None = None


class SourceBudgetRefused(ConnectorError, ToolFailed):
    """A host policy decision; never misclassified as provider authentication."""

    def __init__(self, code: str, *, retry_after: float | None = None):
        super().__init__(
            "This source's allowance is unavailable for this input. Use other sources or report the limitation.",
            code=code, dispatched=False, retry_after=retry_after, origin="policy",
        )


async def inherit_source_budget(db: AsyncSession, turn: Turn, source_id: str | None) -> None:
    """Called only by authenticated host admission inside its existing transaction."""
    source = await db.get(Turn, source_id) if source_id else None
    if source is None:
        raise PermissionError("Generated work has no connector budget ancestry.")
    turn.connector_budget_root = source.connector_budget_root or source.id


@dataclass
class SourceAttempt:
    database: Database
    root: str
    source: str
    identity: str
    seconds: float
    started: float

    @classmethod
    async def reserve(
        cls, database: Database | None, ctx: RunContext[RunScope], source: str, *, discovery: bool,
        policy: SourceRetryPolicy | None = None,
    ) -> SourceAttempt | None:
        if not ctx.deps.connector_budgets:
            return None
        if database is None:
            raise PermissionError("Connector execution requires durable source accounting.")
        # input_identity is constructed by host steering/delegation, not model
        # tool IDs. Continue-As-New changes run_id, but not this lineage.
        if isinstance(ctx, TemporalRunContext):
            # HarnessActivityContext already records this scalar. Activity
            # payloads deliberately omit full conversation messages.
            identity = (ctx.metadata or {}).get("moyai_input_id")
            if not isinstance(identity, str) or not identity:
                raise PermissionError("The connector activity has no authenticated input identity.")
        else:
            identity = input_identity(ctx)
        await database.authorize_scope(ctx.deps, input_id=identity)
        async with database.sessions.begin() as db:
            turn = await db.get(Turn, identity)
            if turn is None:
                raise PermissionError("The connector input no longer exists.")
            root = turn.connector_budget_root or turn.id
            # The root row also serializes first insertion across processes.
            if await db.scalar(select(Turn.id).where(Turn.id == root).with_for_update()) is None:
                raise PermissionError("The connector allowance has no admitted root.")
            row = await db.get(ConnectorBudget, (root, source), with_for_update=True)
            state = SourceState.model_validate_json(database.security.unseal(row.state)) if row else SourceState(
                policy=policy or SourceRetryPolicy(),
            )
            seconds = state.policy.discovery_seconds if discovery else state.policy.operation_seconds
            occupied = state.failures + len(state.pending)
            spent = state.failed_seconds + sum(item.seconds for item in state.pending.values())
            if (
                state.terminal or state.failures >= state.policy.failed_attempts
                or state.failed_seconds + seconds > state.policy.failed_seconds
            ):
                raise SourceBudgetRefused("source_budget_exhausted")
            if occupied >= state.policy.failed_attempts or spent + seconds > state.policy.failed_seconds:
                raise SourceBudgetRefused("source_budget_in_use")
            delay = state.retry_at - time.time()
            if delay > 0:
                raise SourceBudgetRefused("source_retry_after", retry_after=delay)
            claim = new_id()
            state.pending[claim] = Reservation(seconds=seconds, started_at=now())
            state.attempts += 1
            sealed = database.security.seal(state.model_dump_json())
            if row:
                row.state = sealed
            else:
                db.add(ConnectorBudget(turn_id=root, source_id=source, state=sealed))
        return cls(database, root, source, claim, seconds, time.monotonic())

    async def settle(self, failure: ConnectorError | None, *, phase: ConnectorPhase) -> None:
        """Idempotent, short transaction. Never depends on still-current authority."""
        async with self.database.sessions.begin() as db:
            row = await db.get(ConnectorBudget, (self.root, self.source), with_for_update=True)
            if row is None:
                raise PermissionError("The connector attempt lost its accounting record.")
            state = SourceState.model_validate_json(self.database.security.unseal(row.state))
            reservation = state.pending.pop(self.identity, None)
            if reservation is None:
                return
            if failure is not None:
                state.failures += 1
                state.failed_seconds += min(reservation.seconds, max(0, time.monotonic() - self.started))
                state.last_failure = failure.receipt(source_id=self.source, phase=phase, observed_at=now())
                # Invalid arguments and missing objects do not close the whole
                # account. Reviewed auth denials do; elapsed time cannot reopen it.
                state.terminal = state.terminal or (
                    failure.status_code in {401, 403} and not failure.retryable
                ) or failure.code in {"reconnect_required", "authentication_required", "access_denied"}
                delay = failure.retry_after
                if delay is not None and math.isfinite(delay) and delay >= 0:
                    state.retry_at = max(state.retry_at, time.time() + delay)
            row.state = self.database.security.seal(state.model_dump_json())

    def timeout(self) -> asyncio.Timeout:
        return asyncio.timeout(self.seconds)

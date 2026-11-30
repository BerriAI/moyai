"""Bot model budgets over the existing request ledger and billing arithmetic.

BotSession is retained ownership metadata, including restarted coordinators and
Slack/child conversations. Never filter it by current generation or visibility.
These are native-only requests; no legacy execution creates bot sessions.
Limits are admission thresholds, not reservations: already-dispatched requests
can exceed them. Unknown final prices block further capped work until recovery.
Publication and reading already-paid results deliberately do not call check().
"""

from __future__ import annotations

from collections import defaultdict
from datetime import UTC, datetime
from decimal import Decimal
from typing import TYPE_CHECKING, Literal

from fastapi import HTTPException
from pydantic import Field
from sqlalchemy import ForeignKey, Numeric, String, case, cast, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import Mapped, mapped_column

from .billing.product_billing import (
    MAX_RECORDS,
    BillingCharge,
    BillingReadError,
    GatewayKeyScope,
    IdentityMappings,
    NativeBinding,
    RequestIdentity,
    native_observation,
    reconcile,
)
from .billing.product_billing_routes import BillingModelTotals, BillingTotals, billing_totals
from .bot_contracts import BotInput, BotOutput
from .bot_execution_models import BotSession
from .bot_models import Bot
from .inference_usage import InferenceUsage
from .models import Base, User
from .reporting.analytics import ReportRange

if TYPE_CHECKING:
    from .database import Database


class BotModelBudget(Base):
    __tablename__ = "moyai_bot_model_budgets"

    bot_id: Mapped[str] = mapped_column(ForeignKey("moyai_bots.id"), primary_key=True)
    limit_usd: Mapped[str | None] = mapped_column(String(100))


class BotBudgetEdit(BotInput):
    revision: int = Field(ge=1)
    limit_usd: str | None = Field(pattern=r"^(0|[1-9][0-9]{0,8})(\.[0-9]{1,6})?$")


BudgetState = Literal["unlimited", "available", "reached", "awaiting_prices"]


class BotUsageDay(BotOutput):
    date: str
    total: BillingTotals


class BotUsage(BotOutput):
    bot_id: str
    revision: int
    start_at: str
    resets_at: str
    timezone: Literal["UTC"] = "UTC"
    currency: Literal["USD"] = "USD"
    limit_usd: str | None
    limit_supported: bool
    state: BudgetState
    total: BillingTotals
    in_flight_requests: int
    unsettled_requests: int
    daily: list[BotUsageDay]
    models: list[BillingModelTotals]


class BotBudgetReached(PermissionError):
    """Safe for all senders; reveals neither prices nor the creator's limit."""


def month(clock: datetime) -> ReportRange:
    start = clock.astimezone(UTC).replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    end = start.replace(year=start.year + 1, month=1) if start.month == 12 else start.replace(month=start.month + 1)
    return ReportRange(start, end, "custom")


async def charges(db: AsyncSession, bot_id: str, period: ReportRange) -> list[BillingCharge]:
    from .product_inference import ProductInferenceRequest

    # Request and usage are committed together by product admission. The outer
    # join also reports standalone native observations without pretending they
    # have product admission proof. No prompt or conversation content is loaded.
    result = await db.execute(select(InferenceUsage, ProductInferenceRequest).join(
        BotSession, BotSession.session_id == InferenceUsage.session_id,
    ).outerjoin(
        ProductInferenceRequest, ProductInferenceRequest.request_key == InferenceUsage.request_key,
    ).where(
        BotSession.bot_id == bot_id,
        InferenceUsage.created_at >= period.start.isoformat(),
        InferenceUsage.created_at < period.end.isoformat(),
    ).limit(MAX_RECORDS + 1))
    rows = result.all()
    if len(rows) > MAX_RECORDS:
        raise BillingReadError("too_many_bot_accounting_records")
    observations = []
    mappings = IdentityMappings("source-namespaces-v1", "retained-bot-session-ownership")
    for usage, admission in rows:
        if usage.status == "not_dispatched" or (admission and admission.status == "not_dispatched"):
            continue
        row = {column.key: getattr(usage, column.key) for column in InferenceUsage.__table__.columns}
        binding = None
        if admission is not None:
            row["_admission"] = {
                column.key: getattr(admission, column.key) for column in ProductInferenceRequest.__table__.columns
            }
            binding = NativeBinding(
                GatewayKeyScope(admission.gateway_scope, admission.key_hash),
                RequestIdentity("broker_request", admission.id), "native_product_admission", "v1",
            )
        observations.append(native_observation(row, mappings, binding=binding))
    return list(reconcile(observations, period=period))


def state(limit: str | None, total: BillingTotals, unsettled: int) -> BudgetState:
    if limit is None:
        return "unlimited"
    if Decimal(total.cost_usd_exact or "0") >= Decimal(limit):
        return "reached"
    return "awaiting_prices" if unsettled else "available"


def unresolved(values: list[BillingCharge]) -> tuple[int, int]:
    in_flight = sum(
        value.cost_state != "final" and all(item.request_status == "pending" for item in value.observations)
        for value in values
    )
    return in_flight, sum(value.cost_state != "final" for value in values) - in_flight


class BotUsageService:
    def __init__(self, database: Database):
        self.database = database

    async def _require(self, db: AsyncSession, actor: User, bot_id: str, *, lock: bool = False) -> Bot:
        await self.database.bots._actor(db, actor, lock=lock)
        current = await db.get(User, actor.id, populate_existing=True)
        query = select(Bot).where(Bot.id == bot_id).execution_options(populate_existing=True)
        bot = await db.scalar(query.with_for_update() if lock else query)
        if bot is None or (bot.owner_id != actor.id and (current is None or current.role != "admin")):
            # Financial authority is independent of configure/share/use access.
            raise HTTPException(404, "Bot usage is available only to its creator and administrators.")
        return bot

    async def report(self, actor: User, bot_id: str) -> BotUsage:
        async with self.database.sessions.begin() as db:
            bot = await self._require(db, actor, bot_id)
            period = month(datetime.now(UTC))
            budget = await db.get(BotModelBudget, bot.id)
            limit = budget.limit_usd if budget else None
            values = await charges(db, bot.id, period)
            total = BillingTotals.model_validate(billing_totals(values))
            in_flight, unsettled = unresolved(values)
            by_day: dict[str, list[BillingCharge]] = defaultdict(list)
            by_model: dict[str | None, list[BillingCharge]] = defaultdict(list)
            for value in values:
                assert value.occurred_at is not None
                by_day[value.occurred_at.date().isoformat()].append(value)
                by_model[value.model].append(value)
            report = BotUsage(
                bot_id=bot.id, revision=bot.revision, start_at=period.start.isoformat(),
                resets_at=period.end.isoformat(), limit_usd=limit,
                limit_supported=self.database.product_identity is not None,
                state=state(limit, total, unsettled), total=total,
                in_flight_requests=in_flight, unsettled_requests=unsettled,
                daily=[BotUsageDay(date=day, total=BillingTotals.model_validate(billing_totals(items)))
                       for day, items in sorted(by_day.items())],
                models=[BillingModelTotals(model=model, **billing_totals(items))
                        for model, items in sorted(by_model.items(), key=lambda item: item[0] or "")],
            )
        # Aggregates do not confer transcript access; recheck financial authority
        # in a fresh transaction before releasing even metadata to an admin.
        async with self.database.sessions.begin() as db:
            await self._require(db, actor, bot_id)
        return report

    async def edit(self, actor: User, bot_id: str, body: BotBudgetEdit) -> BotUsage:
        async with self.database.sessions.begin() as db:
            bot = await self._require(db, actor, bot_id, lock=True)
            if self.database.product_identity is None:
                raise HTTPException(409, "Model spending limits require product inference admission.")
            await self.database.bots._advance(db, bot, body.revision)
            budget = await db.get(BotModelBudget, bot.id)
            if budget is None:
                budget = BotModelBudget(bot_id=bot.id)
                db.add(budget)
            budget.limit_usd = body.limit_usd
            self.database.bots._change(db, actor, bot, "model_budget", body.model_dump_json())
        return await self.report(actor, bot_id)

    async def check(self, db: AsyncSession, bot_id: str) -> None:
        """Caller holds the bot row lock; called before input/inference dispatch."""
        from .product_inference import ProductInferenceRequest

        budget = await db.get(BotModelBudget, bot_id, populate_existing=True)
        if budget is None or budget.limit_usd is None:
            return
        if db.get_bind().dialect.name != "postgresql":
            raise BotBudgetReached("This bot's model spending limit requires product inference admission.")
        # Admission's existing unique scoped receipt owns cost validation and
        # deduplication. PostgreSQL NUMERIC sums those exact validated strings;
        # do not load a month's request objects before every model call, round
        # amounts, or maintain a competing running-spend ledger.
        period = month(datetime.now(UTC))
        request = ProductInferenceRequest
        priced = request.cost_usd.is_not(None) & request.cost_source.is_not(None)
        amount = cast(request.cost_usd, Numeric())
        spent, unsettled = (await db.execute(select(
            func.sum(case((priced, amount))),
            func.count(case((or_(
                (~priced) & (request.status != "dispatching"),
                priced & (amount < 0),
            ), 1))),
        ).join(BotSession, BotSession.session_id == request.session_id).where(
            BotSession.bot_id == bot_id, request.status != "not_dispatched",
            request.created_at >= period.start.isoformat(), request.created_at < period.end.isoformat(),
        ))).one()
        if (spent or Decimal(0)) >= Decimal(budget.limit_usd):
            raise BotBudgetReached("This bot reached its monthly model spending limit. Its creator or an administrator can raise it.")
        if unsettled:
            raise BotBudgetReached("This bot is waiting for final model prices before it can spend more. Try again after usage is reconciled.")

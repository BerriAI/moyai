"""Financial permissions and canonical projections, independent of model behavior."""

from datetime import UTC, datetime

import pytest
from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import update
from test_application_boundaries import sign_in
from test_bots import create, person

from moyai.bot_contracts import BotMemberEdit, BotPermissions
from moyai.bot_usage import BotBudgetEdit, BotUsageService, month
from moyai.models import User


@pytest.mark.parametrize("permission", ["use", "configure", "share", None])
async def test_sharing_permissions_do_not_reveal_financial_usage(runtime, actor, permission):
    bot = (await create(runtime, actor)).bot
    member = await person(runtime)
    if permission:
        await runtime.database.bots.set_member(actor, bot.id, BotMemberEdit(
            revision=1, username=member.username,
            permissions=BotPermissions.model_validate({f"can_{permission}": True}), acknowledge_history=True,
        ))
        assert not (await runtime.database.bots.read(member, bot.id)).can_manage_usage
    usage = BotUsageService(runtime.database)
    for action in (
        usage.report(member, bot.id),
        usage.edit(member, bot.id, BotBudgetEdit(revision=2, limit_usd="0")),
    ):
        with pytest.raises(HTTPException) as denied:
            await action
        assert denied.value.status_code == 404


async def test_private_bot_admin_report_has_no_name_or_conversation_details(runtime, actor):
    bot = (await create(runtime, actor)).bot
    admin = await person(runtime, "finance-admin", role="admin")
    usage = BotUsageService(runtime.database)
    report = await usage.report(admin, bot.id)
    assert report.total.pricing_status == "empty"
    assert report.total.spend is None and report.total.requests == 0
    assert report.state == "unlimited" and not report.limit_supported
    assert "Release helper" not in report.model_dump_json()
    assert "session_id" not in report.model_dump_json()
    assert await runtime.database.bots.list(admin) == []
    with pytest.raises(HTTPException):
        await runtime.database.bot_execution.open(admin, bot.id)
    async with runtime.database.sessions.begin() as db:
        await db.execute(update(User).where(User.id == admin.id).values(role="member"))
    with pytest.raises(HTTPException):
        await usage.report(admin, bot.id)  # fresh role, even with the old User instance


async def test_usage_http_is_typed_uncached_and_standalone_limit_is_not_advertised(runtime, actor):
    bot = (await create(runtime, actor)).bot
    async with sign_in(runtime) as client:
        response = await client.get(f"/api/bots/{bot.id}/usage")
        assert response.status_code == 200
        assert response.headers["cache-control"] == "no-store"
        assert response.json() == (await BotUsageService(runtime.database).report(actor, bot.id)).model_dump()
        denied = await client.put(f"/api/bots/{bot.id}/usage/limit", json={"revision": 1, "limit_usd": "1"})
        assert denied.status_code == 409
        assert (await runtime.database.bots.read(actor, bot.id)).revision == 1


@pytest.mark.parametrize("value", ["-1", "NaN", "Infinity", "1e2", "01", "1.0000001", "1000000000", 1.2, True])
def test_budget_input_is_bounded_exact_decimal(value):
    with pytest.raises(ValidationError):
        BotBudgetEdit(revision=1, limit_usd=value)


@pytest.mark.parametrize("value", ["0", "0.000001", "1.250000", "999999999.999999", None])
def test_budget_accepts_zero_exact_amount_and_unlimited(value):
    assert BotBudgetEdit(revision=1, limit_usd=value).limit_usd == value


def test_calendar_reset_handles_december_and_leap_year():
    december = month(datetime(2026, 12, 31, 23, 59, tzinfo=UTC))
    assert december.end == datetime(2027, 1, 1, tzinfo=UTC)
    february = month(datetime(2028, 2, 29, tzinfo=UTC))
    assert len(february.dates()) == 29 and february.end == datetime(2028, 3, 1, tzinfo=UTC)

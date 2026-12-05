"""Financial permissions and canonical projections, independent of model behavior."""

from datetime import UTC, datetime

import pytest
from pydantic import ValidationError

from moyai.bot_usage import BotBudgetEdit, month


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

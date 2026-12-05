from __future__ import annotations

from types import SimpleNamespace

from moyai.billing.product_billing import IdentityMappings
from moyai.billing.product_billing_routes import billing_totals
from moyai.reporting import analytics_billing
from moyai.reporting.analytics_identity import ReportIdentities


def test_apply_preserves_exact_cumulative_spend_in_daily_series():
    exact_spend = "0.123400000000000001"
    daily_row = {
        **billing_totals([]),
        "date": "2026-10-02",
        "spend": exact_spend,
        "cost_usd_exact": exact_spend,
        "cumulative_spend": exact_spend,
        "cumulative_pricing_status": "priced",
        "models": [],
    }
    billing = {
        "total": {**billing_totals([]), "spend": exact_spend, "cost_usd_exact": exact_spend},
        "daily": [daily_row],
        "users": [],
        "models": [],
    }
    series = [{"date": "2026-10-02"}]
    summary: dict[str, object] = {}

    analytics_billing.apply(
        billing,
        ReportIdentities(canonical_ids={}, users=[]),
        SimpleNamespace(mappings=IdentityMappings(version=1, provenance="test")),
        summary=summary,
        series=series,
        by_user=[],
        users=[],
    )

    assert series[0]["cost_usd_exact"] == exact_spend
    assert series[0]["cumulative_cost_usd_exact"] == exact_spend
    assert series[0]["cumulative_cost_usd"] == float(exact_spend)

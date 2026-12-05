"""Bounded admission on real PostgreSQL; provider and schedule I/O are substituted."""

from __future__ import annotations

import json
from datetime import UTC, datetime
from uuid import UUID

import pytest
import test_connection_attention as connection_fixtures
import test_google_attention as enrollment
import test_product_automation_events as event_fixtures
from pydantic import ValidationError

from moyai.automations.product_automations import Mutation

pytestmark = connection_fixtures.pytestmark
admitted_product = connection_fixtures.admitted_product
automations = connection_fixtures.automations
canonical_connections = connection_fixtures.canonical_connections
google = connection_fixtures.google
remote_reads = connection_fixtures.remote_reads
events = event_fixtures.events


async def enroll(ctx, count, **policy):
    ids = []
    identity = None
    for _ in range(count):
        account = await connection_fixtures.native_connect(ctx, "mcp", **policy)
        ids.append(account["id"])
        row, definition, binding, context = await enrollment.saved(ctx)
        identity = identity or row["id"]
        assert row["id"] == identity
        assert binding.state == "active" and not binding.last_error
        assert definition["connection_ids"] == sorted(ids)
        assert json.loads(context.connection_ids) == sorted(ids)
        await ctx.service.reconcile(identity)
        assert len(ctx.remote.schedules) == 1
        assert not next(iter(ctx.remote.schedules.values())).state.paused
    return sorted(ids)


async def scheduled_args(ctx, *, stamp=None):
    row, definition, binding, _ = await enrollment.saved(ctx)
    stamp = stamp or datetime.now(UTC)
    trigger = definition["triggers"][0]["id"]
    occurrence = f"native:{row['id']}:{trigger}:{stamp.isoformat()}"
    return row["id"], binding.generation, row["revision"], trigger, occurrence, stamp.isoformat()


async def admit(ctx, mode, index):
    if mode == "scheduled":
        return await ctx.service.admit(*await scheduled_args(ctx))
    row, _, _, _ = await enrollment.saved(ctx)
    return await ctx.service.run_now(ctx.grant, row["id"], Mutation(
        revision=row["revision"], request_key=f"manual-batch-{index}",
    ))


async def prepare(ctx, receipt):
    assert receipt["status"] == "admitted", receipt
    await ctx.product.database.claim_batch(20)
    return await ctx.product.database.admission.prepare(receipt["turn_id"])


def test_discovery_retains_thirty_account_enrollment_bound():
    definition = enrollment.automation_fixtures.definition(
        kind="attention", attention_mode="discovery", visibility="private",
        session_id=str(UUID(int=100)), connection_ids=[str(UUID(int=index + 1)) for index in range(30)],
    )
    assert len(definition.connection_ids) == 30
    with pytest.raises(ValidationError):
        definition.model_validate({
            **definition.model_dump(), "connection_ids": [str(UUID(int=index + 1)) for index in range(31)],
        })

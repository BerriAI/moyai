"""Durable accounting/SDK fixtures; actual-app/provider qualification is separate."""

import asyncio
from dataclasses import replace

import httpx
import pytest
from app.connector_errors import ConnectorError
from app.connector_transport import read_retries, transport_allowance
from pydantic_ai import RunContext, RunUsage
from pydantic_ai.exceptions import ApprovalRequired, ToolFailed
from pydantic_ai.toolsets import FunctionToolset
from test_connector_effects import invocation

from moyai.connection_availability import AvailableConnectionToolset, DiscoveryBudget, provider_failure
from moyai.connection_catalog import CatalogToolset, ConnectionCatalog, ConnectionUnavailable
from moyai.connector_budgets import SourceAttempt, SourceBudgetRefused, SourceRetryPolicy, SourceState
from moyai.contracts import NewMessage
from moyai.delegation import DelegationService
from moyai.models import ConnectorBudget, Session, Turn, new_id

__all__ = ["invocation"]


def context(runtime, prepared):
    return RunContext(
        deps=replace(prepared.scope, connector_budgets=True),
        run_id=new_id(), tool_call_id=new_id(), model=runtime.models["test"], usage=RunUsage(),
    )


async def state(database, root, source="source"):
    async with database.sessions() as db:
        row = await db.get(ConnectorBudget, (root, source))
        assert row is not None
        return SourceState.model_validate_json(database.security.unseal(row.state))


async def reserve(runtime, ctx, source="source", **kwargs):
    result = await SourceAttempt.reserve(runtime.database, ctx, source, discovery=False, **kwargs)
    assert result is not None
    return result


async def fail(attempt, **kwargs):
    await attempt.settle(ConnectorError(
        "The provider is unavailable.", code="provider_error", origin="provider", retryable=True, **kwargs,
    ), phase="dispatch")


async def test_successful_fresh_reads_refund_capacity_without_resetting_failures(runtime, active):
    _, turn, prepared = active
    ctx = context(runtime, prepared)
    await fail(await reserve(runtime, ctx))
    for _ in range(12):
        ctx.tool_call_id, ctx.run_id = new_id(), new_id()
        attempt = await reserve(runtime, ctx)
        await attempt.settle(None, phase="dispatch")
        await attempt.settle(None, phase="dispatch")  # Lost acknowledgement cannot refund twice.
    saved = await state(runtime.database, turn.id)
    assert saved.failures == 1 and saved.attempts == 13 and not saved.pending


async def test_new_call_ids_history_segments_and_reconstruction_cannot_reset_exhaustion(runtime, active):
    _, turn, prepared = active
    ctx = context(runtime, prepared)
    for index in range(3):
        ctx.deps.history_segment = index
        ctx.tool_call_id, ctx.run_id = new_id(), new_id()
        await fail(await reserve(runtime, ctx))
    for discovery in (False, True):
        with pytest.raises(SourceBudgetRefused) as denied:
            await SourceAttempt.reserve(runtime.database, ctx, "source", discovery=discovery)
        assert denied.value.code == "source_budget_exhausted"
        assert denied.value.receipt()["origin"] == "policy"
        assert provider_failure(denied.value, phase="dispatch") is None
    healthy = await reserve(runtime, ctx, "healthy")
    await healthy.settle(None, phase="dispatch")
    assert (await state(runtime.database, turn.id)).attempts == 3


async def test_unknown_attempts_never_expire_or_reset_on_policy_change(runtime, active, monkeypatch):
    _, turn, prepared = active
    ctx = context(runtime, prepared)
    for _ in range(3):
        await reserve(runtime, ctx)
    monkeypatch.setattr("moyai.connector_budgets.time.time", lambda: 9999999999.0)
    with pytest.raises(SourceBudgetRefused):
        await reserve(runtime, ctx, policy=SourceRetryPolicy(failed_attempts=10, failed_seconds=900))
    saved = await state(runtime.database, turn.id)
    assert len(saved.pending) == 3 and saved.failures == 0 and saved.policy.failed_attempts == 3


async def test_retry_after_is_persisted_and_waiting_does_not_refill_failures(runtime, active, monkeypatch):
    _, turn, prepared = active
    ctx = context(runtime, prepared)
    monkeypatch.setattr("moyai.connector_budgets.time.time", lambda: 1000.0)
    await fail(await reserve(runtime, ctx), retry_after=17)
    with pytest.raises(SourceBudgetRefused) as denied:
        await reserve(runtime, ctx)
    assert denied.value.code == "source_retry_after" and denied.value.retry_after == 17
    monkeypatch.setattr("moyai.connector_budgets.time.time", lambda: 1020.0)
    await fail(await reserve(runtime, ctx))
    assert (await state(runtime.database, turn.id)).failures == 2


@pytest.mark.parametrize("headers", [
    {"retry-after": "17"},
    {"x-ratelimit-remaining": "0", "x-ratelimit-reset": "1017"},
])
async def test_github_403_backoff_preserves_remaining_source_allowance(runtime, active, monkeypatch, headers):
    from app.github import GitHubError

    _, turn, prepared = active
    ctx = context(runtime, prepared)
    monkeypatch.setattr("moyai.connector_budgets.time.time", lambda: 1000.0)
    failure = GitHubError("GitHub rate limit.", 403, headers=headers)
    await (await reserve(runtime, ctx)).settle(failure, phase="dispatch")
    recorded = await state(runtime.database, turn.id)
    assert recorded.failures == 1 and not recorded.terminal and recorded.retry_at == 1017
    with pytest.raises(SourceBudgetRefused, match="allowance") as caught:
        await reserve(runtime, ctx)
    assert caught.value.code == "source_retry_after"
    monkeypatch.setattr("moyai.connector_budgets.time.time", lambda: 1020.0)
    await (await reserve(runtime, ctx)).settle(None, phase="dispatch")
    await (await reserve(runtime, ctx)).settle(GitHubError("Denied.", 403), phase="dispatch")
    assert (await state(runtime.database, turn.id)).terminal


async def test_approval_resume_keeps_allowance_but_new_human_followup_has_fresh_allowance(runtime, actor, active):
    session, turn, prepared = active
    ctx = context(runtime, prepared)
    for _ in range(3):
        await fail(await reserve(runtime, ctx))
    async with runtime.database.sessions.begin() as db:
        previous = await db.get(Turn, turn.id)
        current = await db.get(Session, session.id)
        previous.status, current.status = "waiting", "waiting"
    resumed = await runtime.database._resume(actor, session.id, turn.id, "approved", {}, "approved")
    assert resumed.connector_budget_root == turn.id and resumed.parent_turn is None
    assert (await runtime.database.claim_next()).id == resumed.id
    resumed_preparation = await runtime.admission.prepare(resumed.id)
    with pytest.raises(SourceBudgetRefused):
        await reserve(runtime, context(runtime, resumed_preparation))
    # A new authenticated input has its own identity. It is not an approval resume.
    next_turn = await runtime.admission.submit(actor, session.id, NewMessage(
        prompt="A new request", request_key="fresh", mode="asap",
    ))
    assert next_turn.connector_budget_root is None


async def test_managed_child_inherits_parent_allowance(runtime, active):
    _, turn, prepared = active
    ctx = context(runtime, prepared)
    for _ in range(3):
        await fail(await reserve(runtime, ctx))
    child = await DelegationService(runtime.database).start(prepared.scope, "child", "Read the same source.")
    child_turn = await runtime.database.claim_next()
    assert child_turn.session_id == child["session_id"] and child_turn.connector_budget_root == turn.id
    ready = await runtime.admission.prepare(child_turn.id)
    with pytest.raises(SourceBudgetRefused):
        await reserve(runtime, context(runtime, ready))


async def test_revocation_remains_fatal_even_when_source_budget_is_exhausted(runtime, actor, active):
    session, _, prepared = active
    ctx = context(runtime, prepared)
    for _ in range(3):
        await reserve(runtime, ctx)
    await runtime.database.stop(actor, session.id)
    with pytest.raises(PermissionError):
        await reserve(runtime, ctx)


async def test_old_activity_payloads_do_not_create_budget_state(runtime, active):
    _, _, prepared = active
    ctx = context(runtime, prepared)
    ctx.deps.connector_budgets = False
    assert await SourceAttempt.reserve(None, ctx, "source", discovery=False) is None


async def test_failed_source_is_bounded_through_real_shared_toolset_and_healthy_source_still_runs(runtime, active):
    _, turn, prepared = active
    ctx = context(runtime, prepared)
    calls = []
    native = FunctionToolset()

    @native.tool_plain(metadata={"annotations": {"readOnlyHint": True}})
    async def read_source():
        calls.append(True)
        raise httpx.ReadTimeout("private transport details")

    async def authorize():
        await runtime.database.authorize_scope(ctx.deps)

    for index in range(6):
        ctx.tool_call_id = f"new-call-{index}"
        wrapper = AvailableConnectionToolset(
            native, "source", "source", authorize, DiscoveryBudget(), database=runtime.database,
        )
        # Catalog reconstruction uses the same allowance as dispatch.
        available = await wrapper.get_tools(ctx)
        if "read_source" in available:
            with pytest.raises(ToolFailed):
                await wrapper.call_tool("read_source", {}, ctx, available["read_source"])
        else:
            status = await wrapper.call_tool("source_connection_unavailable", {}, ctx,
                                             available["source_connection_unavailable"])
            assert status["origin"] == "policy" and status["retryable"] is False
    assert len(calls) == 3
    assert (await state(runtime.database, turn.id)).failures == 3


@pytest.mark.parametrize("control", ["cancel", "approval"])
async def test_cancellation_retains_capacity_but_sdk_approval_deferral_refunds_it(runtime, active, control):
    _, turn, prepared = active
    ctx = context(runtime, prepared)
    entered, release = asyncio.Event(), asyncio.Event()
    native = FunctionToolset()

    @native.tool_plain(metadata={"annotations": {"readOnlyHint": True}})
    async def read_source():
        entered.set()
        if control == "approval":
            raise ApprovalRequired()
        await release.wait()
        return "read"

    async def authorize():
        await runtime.database.authorize_scope(ctx.deps)

    wrapper = AvailableConnectionToolset(
        native, "source", "source", authorize, DiscoveryBudget(), database=runtime.database,
    )
    tool = (await native.get_tools(ctx))["read_source"]
    task = asyncio.create_task(wrapper.call_tool("read_source", {}, ctx, tool))
    await entered.wait()
    if control == "cancel":
        task.cancel()
    with pytest.raises(asyncio.CancelledError if control == "cancel" else ApprovalRequired):
        await task
    saved = await state(runtime.database, turn.id)
    assert len(saved.pending) == (1 if control == "cancel" else 0)
    assert saved.failures == 0


async def test_transport_allowance_propagates_to_google_thread_and_expires():
    assert read_retries(2) == 2
    with transport_allowance(0.03):
        assert await asyncio.to_thread(read_retries, 2) == 0
        await asyncio.sleep(0.04)
        with pytest.raises(TimeoutError):
            await asyncio.to_thread(read_retries, 2)
    assert read_retries(2) == 2


async def test_catalog_reconstruction_preserves_budget_origin_instead_of_claiming_schema_changed(invocation):
    runtime, ctx = invocation.runtime, invocation.ctx
    ctx.deps.connector_budgets = True
    source = ctx.deps.grants[0].id
    prefix = f"mcp_{source[:8]}"
    name = f"{prefix}_read"
    native = FunctionToolset()
    native.add_function(lambda: "fresh", name=name, metadata={"annotations": {"readOnlyHint": True}})

    async def authorize():
        await runtime.database.authorize_scope(ctx.deps)

    def factory(_):
        return AvailableConnectionToolset(
            native, source, prefix, authorize, DiscoveryBudget(), database=runtime.database,
        )

    for _ in range(3):
        await fail(await reserve(runtime, ctx, source))
    catalog = CatalogToolset(ConnectionCatalog(), ctx, factory, database=runtime.database)
    definition = (await native.get_tools(ctx))[name].tool_def
    live = await catalog._live(ctx, name, definition)
    assert f"{prefix}_connection_unavailable" in live
    with pytest.raises(ConnectionUnavailable) as denied:
        await catalog.get_tool_for_tool_def(definition, ctx)
    assert denied.value.code == "source_budget_exhausted" and denied.value.origin == "policy"
    assert denied.value.dispatched is False

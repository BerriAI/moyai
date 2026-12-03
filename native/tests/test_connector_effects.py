"""SDK/database regressions; fixture providers are not live-provider E2E proof."""

import asyncio
import json
import threading
from dataclasses import replace
from types import SimpleNamespace

import httpx
import pytest
from app.connector_errors import ConnectorError
from app.connector_transport import transport_allowance
from fastapi import HTTPException
from fastmcp.client.client import CallToolResult
from pydantic_ai import RunContext, RunUsage
from pydantic_ai.exceptions import ToolFailed
from pydantic_ai.mcp import MCPToolset
from pydantic_ai.messages import ToolCallPart, ToolReturn
from pydantic_ai.toolsets import FunctionToolset
from sqlalchemy import select
from temporalio.exceptions import ActivityError, ApplicationError
from test_product_connections import bridge

from moyai.connection_availability import AvailableConnectionToolset, DiscoveryBudget, configure_connector_mcp
from moyai.connection_catalog import CatalogToolset, ConnectionCatalog, ConnectionDefinitionChanged
from moyai.connector_effects import CONNECTOR_OUTCOME, ConnectorEffect
from moyai.contracts import NewMessage, NewSession
from moyai.effects import EffectReceipts, PendingEffectError, effect_id
from moyai.failed_action_attempts import failed_action_attempt, settle_failed_action_attempts
from moyai.models import Connection, Effect, Message, Session, Turn, new_id

__all__ = ["bridge"]


@pytest.fixture
async def invocation(runtime, actor, request):
    kind = getattr(request, "param", "mcp")
    async with runtime.database.sessions.begin() as db:
        grant = Connection(
            id=new_id(), owner_id=actor.id, kind=kind, name="Receipt test",
            credential=runtime.security.seal("test-only"), read_only=False,
            policy=json.dumps({
                "require_approval": False,
                **({"mcp": {"url": "https://example.test/mcp"}} if kind == "mcp" else {}),
            }),
        )
        db.add(grant)
    session = await runtime.database.create_session(actor, NewSession(visibility="private"))
    turn = await runtime.admission.submit(actor, session.id, NewMessage(
        prompt="Perform an isolated test action.", request_key="connector-receipt", connections=[grant.id],
    ))
    await runtime.database.claim_next()
    prepared = await runtime.admission.prepare(turn.id)
    scope = replace(prepared.scope, connector_effects=True)
    ctx = RunContext(
        deps=scope, run_id=turn.id, tool_call_id=new_id(), model=runtime.models["test"], usage=RunUsage(),
    )
    name = f"{kind}_{grant.id[:8]}_write"
    provider = FunctionToolset()
    provider.add_function(lambda: {"done": True}, name=name)
    tool = (await provider.get_tools(ctx))[name]
    call = ToolCallPart(name, {}, tool_call_id=ctx.tool_call_id)
    receipts = EffectReceipts(runtime.database)
    await receipts.before_tool_execute(ctx, call=call, tool_def=tool.tool_def, args={})

    async def authorize():
        await runtime.database.authorize_scope(scope)

    return SimpleNamespace(
        runtime=runtime, ctx=ctx, scope=scope, name=name, provider=provider, tool=tool,
        call=call, receipts=receipts, authorize=authorize,
    )


def guarded(items, provider=None, authorize=None):
    return AvailableConnectionToolset(
        provider or items.provider, items.scope.grants[0].id, items.name.removesuffix("_write"),
        authorize or items.authorize, DiscoveryBudget(), database=items.runtime.database,
    )


async def saved(items):
    async with items.runtime.database.sessions() as db:
        row = await db.get(Effect, effect_id(items.ctx, items.call))
        return row, json.loads(items.runtime.security.unseal(row.resolution))


async def dispatch(items, provider=None, authorize=None):
    return await guarded(items, provider, authorize).call_tool(items.name, {}, items.ctx, items.tool)


async def finish(items, result):
    return await items.receipts.after_tool_execute(
        items.ctx, call=items.call, tool_def=items.tool.tool_def, args={}, result=result,
    )


def failure_provider(error):
    class Provider(FunctionToolset):
        async def call_tool(self, *args):
            raise error
    return Provider()


async def test_confirmed_receipt_preserves_sdk_content_and_forbids_activity_redelivery(invocation):
    items, calls = invocation, []
    original = ToolReturn({"done": True}, content="provider context", metadata={"reference": "one"}, tools=["read"])

    class Provider(FunctionToolset):
        async def call_tool(self, *args):
            calls.append(True)
            return original

    result = await finish(items, await dispatch(items, Provider()))
    assert result.return_value == original.return_value and result.content == original.content
    assert result.tools == original.tools and result.metadata["reference"] == "one"
    assert result.metadata[CONNECTOR_OUTCOME]["effect_id"] == effect_id(items.ctx, items.call)
    row, evidence = await saved(items)
    assert row.state == "confirmed" and evidence["connector_phase"] == "confirmed"
    assert evidence["provider_result"]["return_value"] == original.return_value
    assert evidence["provider_result"]["metadata"] == original.metadata
    assert CONNECTOR_OUTCOME not in original.metadata
    with pytest.raises(ToolFailed, match="already dispatched or settled"):
        await dispatch(items, Provider())
    assert calls == [True]


@pytest.mark.parametrize("error", [
    httpx.ReadTimeout("private provider detail"),
    ConnectorError("Response missing.", dispatched=True, origin="provider"),
    ConnectorError("Unclassified refusal.", dispatched=False),
])
async def test_uncertain_write_survives_turn_end_and_blocks_new_ids(invocation, error):
    items = invocation
    provider = failure_provider(error)
    with pytest.raises((ToolFailed, ConnectorError)):
        await dispatch(items, provider)
    row, evidence = await saved(items)
    assert row.state == "pending" and evidence["connector_phase"] == "unknown"
    assert evidence["receipt"]["outcome_uncertain"]
    async with items.runtime.database.sessions.begin() as db:
        (await db.get(Turn, items.scope.turn_id)).status = "completed"
        await settle_failed_action_attempts(db, items.scope.session_id)
        assert await db.scalar(select(Effect.id).where(
            Effect.id == row.id, ~failed_action_attempt(),
        )) == row.id
    assert (await saved(items))[0].state == "pending"

    # Admission normally starts a new running turn; the receipt check itself
    # must preserve the old uncertainty independently of that lifecycle.
    async with items.runtime.database.sessions.begin() as db:
        (await db.get(Turn, items.scope.turn_id)).status = "running"
    with pytest.raises(PendingEffectError):
        await items.receipts.reserve(
            items.scope, "different-operation", items.name, {}, connector=items.scope.grants[0].id,
        )
    with pytest.raises(ToolFailed, match="already dispatched or settled"):
        await dispatch(items, provider)


@pytest.mark.parametrize("dispatched,rejected", [(False, False), (True, True)])
async def test_provider_refusal_is_recorded_without_confirming_a_write(invocation, dispatched, rejected):
    items = invocation
    with pytest.raises(ToolFailed):
        await dispatch(items, failure_provider(ConnectorError(
            "Provider rejected it.", dispatched=dispatched, rejected=rejected, origin="provider",
        )))
    row, evidence = await saved(items)
    assert row.state == "not_dispatched" and evidence["connector_phase"] == "rejected"
    assert not evidence["receipt"]["outcome_uncertain"]
    await items.receipts.reserve(
        items.scope, "independent-write", items.name, {}, connector=items.scope.grants[0].id,
    )


@pytest.mark.parametrize("origin", ["provider", "authority"])
async def test_rejected_later_part_cannot_settle_an_acknowledged_partial_write(invocation, origin):
    items = invocation
    error = ConnectorError(
        "The later part was denied.", dispatched=False, rejected=True, origin=origin,
        progress={"acknowledged_parts": [{"id": "provider-part-one"}], "completed_units": 2000, "unit": "characters"},
    )
    with pytest.raises(ToolFailed if origin == "provider" else ConnectorError):
        await dispatch(items, failure_provider(error))
    row, evidence = await saved(items)
    assert row.state == "pending" and evidence["connector_phase"] == "partial"
    assert evidence["receipt"]["progress"] == error.progress
    assert evidence["receipt"]["outcome"] == "partial" and not evidence["receipt"]["retryable"]


async def test_startup_refusal_settles_only_an_untouched_reservation(invocation):
    items = invocation

    class Offline(FunctionToolset):
        async def __aenter__(self):
            raise httpx.ConnectError("private detail")

    with pytest.raises(ToolFailed):
        await dispatch(items, Offline())
    assert (await saved(items))[0].state == "not_dispatched"
    # A reconstruction failure on a redelivered activity cannot rewrite
    # evidence from an earlier attempt that crossed the dispatch boundary.
    async with items.runtime.database.sessions.begin() as db:
        row = await db.get(Effect, effect_id(items.ctx, items.call))
        row.state = "pending"
        row.resolution = items.runtime.security.seal({
            "source_id": items.scope.grants[0].id, "connector_phase": "unknown",
        })
    with pytest.raises(ToolFailed):
        await dispatch(items, Offline())
    row, evidence = await saved(items)
    assert row.state == "pending" and evidence["connector_phase"] == "unknown"


@pytest.mark.parametrize("error", [ValueError("bug"), PermissionError("revoked"), asyncio.CancelledError()])
async def test_fatal_errors_propagate_with_uncertainty_preserved(invocation, error):
    with pytest.raises(type(error)) as caught:
        await dispatch(invocation, failure_provider(error))
    assert caught.value is error
    row, evidence = await saved(invocation)
    assert row.state == "pending" and evidence["connector_phase"] == "unknown"


async def test_receipt_is_saved_before_teardown_and_authority_recheck(invocation):
    items = invocation

    class Provider(FunctionToolset):
        async def call_tool(self, *args):
            return {"done": True}

        async def __aexit__(self, *args):
            assert (await saved(items))[0].state == "confirmed"
            raise httpx.ReadError("cleanup failed")

    with pytest.raises(ToolFailed, match="action completed"):
        await dispatch(items, Provider())
    assert (await saved(items))[0].state == "confirmed"


async def test_revocation_after_provider_acknowledgement_hides_result_but_keeps_confirmation(invocation):
    items, checks = invocation, []

    async def authorize():
        checks.append(True)
        if len(checks) > 1:
            raise PermissionError("revoked")

    with pytest.raises(PermissionError, match="revoked"):
        await dispatch(items, authorize=authorize)
    assert (await saved(items))[0].state == "confirmed"


async def test_cancellation_after_acknowledgement_drains_the_receipt_commit(invocation, monkeypatch):
    entered, release = asyncio.Event(), asyncio.Event()
    original = ConnectorEffect.confirm

    async def delayed(effect, result):
        entered.set()
        await release.wait()
        await original(effect, result)

    monkeypatch.setattr(ConnectorEffect, "confirm", delayed)
    operation = asyncio.create_task(dispatch(invocation))
    await asyncio.wait_for(entered.wait(), 5)
    operation.cancel()
    release.set()
    with pytest.raises(asyncio.CancelledError):
        await operation
    row, evidence = await saved(invocation)
    assert row.state == "confirmed" and evidence["provider_result"]["return_value"] == {"done": True}


@pytest.mark.parametrize("result", [
    {"error": "not completed"}, ToolReturn({"done": True}),
    ToolReturn("done", metadata={CONNECTOR_OUTCOME: {"effect_id": "other", "outcome": "confirmed"}}),
])
async def test_success_hook_requires_exact_host_confirmation(invocation, result):
    with pytest.raises(ToolFailed, match="no durable confirmation"):
        await finish(invocation, result)
    assert (await saved(invocation))[0].state == "pending"


async def test_reconstruction_refusal_retains_an_earlier_dispatch(invocation):
    items = invocation

    def catalog():
        return CatalogToolset(
            ConnectionCatalog(), items.ctx, lambda name: FunctionToolset(),
            database=items.runtime.database,
        )

    async with catalog() as tools:
        with pytest.raises(ConnectionDefinitionChanged):
            await tools.get_tool_for_tool_def(items.tool.tool_def, items.ctx)
    assert (await saved(items))[0].state == "not_dispatched"
    async with items.runtime.database.sessions.begin() as db:
        row = await db.get(Effect, effect_id(items.ctx, items.call))
        row.state = "pending"
        row.resolution = items.runtime.security.seal({
            "source_id": items.scope.grants[0].id, "connector_phase": "dispatched",
        })
    async with catalog() as tools:
        with pytest.raises(ConnectionDefinitionChanged):
            await tools.get_tool_for_tool_def(items.tool.tool_def, items.ctx)
    assert (await saved(items))[1]["connector_phase"] == "dispatched"


async def test_reservation_rejects_a_mismatched_source(invocation):
    with pytest.raises(PermissionError, match="selected source"):
        await invocation.receipts.reserve(invocation.scope, "other", invocation.name, {}, connector="other")


@pytest.mark.parametrize("dispatched", [False, True])
async def test_activity_authority_refusal_never_confirms_or_clears_prior_dispatch(invocation, dispatched):
    items = invocation
    if dispatched:
        effect = ConnectorEffect.for_tool(items.runtime.database, items.ctx, items.tool.tool_def)
        await effect.claim()
    error = ActivityError(
        "Activity refused.", scheduled_event_id=1, started_event_id=2,
        identity="test-worker", activity_type="call_tool", activity_id="one", retry_state=None,
    )
    error.__cause__ = ApplicationError("Access changed.", type="MoyaiPermissionDenied")
    with pytest.raises(ActivityError):
        await items.receipts.on_tool_execute_error(
            items.ctx, call=items.call, tool_def=items.tool.tool_def, args={}, error=error,
        )
    assert (await saved(items))[0].state == ("pending" if dispatched else "not_dispatched")


async def test_concurrent_deliveries_claim_one_provider_dispatch(invocation):
    items, calls = invocation, []

    class Provider(FunctionToolset):
        async def call_tool(self, *args):
            calls.append(True)
            return {"done": True}

    results = await asyncio.gather(*(dispatch(items, Provider()) for _ in range(2)), return_exceptions=True)
    assert len(calls) == 1
    assert sum(isinstance(result, ToolReturn) for result in results) == 1
    assert sum(isinstance(result, ToolFailed) for result in results) == 1
    assert (await saved(items))[0].state == "confirmed"


async def test_legacy_turns_keep_their_original_tool_result(invocation):
    items = invocation
    items.ctx.deps = replace(items.scope, connector_effects=False)
    assert await dispatch(items) == {"done": True}
    # The new guarded reservation was intentionally not used by this legacy
    # invocation; legacy workflow histories do not acquire new host markers.
    assert ConnectorEffect.for_tool(None, items.ctx, items.tool.tool_def) is None


async def test_sdk_completed_mcp_error_retains_structured_uncertainty(invocation, monkeypatch):
    items = invocation
    items.scope.connector_budgets = True

    class Provider(MCPToolset):
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

    # Exercise Pydantic AI's real call/error translation with a controlled
    # FastMCP client. The production dependency intentionally has no MCP server.
    provider = configure_connector_mcp(Provider("https://example.test/mcp", include_instructions=False))

    async def completed_error(**kwargs):
        assert kwargs["raise_on_error"] is False
        return CallToolResult(
            content=[], structured_content={"detail": "private upstream body"}, meta=None, is_error=True,
        )

    monkeypatch.setattr(provider.client, "call_tool", completed_error)
    toolset = guarded(items, provider)
    async with toolset:
        with pytest.raises(ToolFailed) as caught:
            await toolset.call_tool(items.name, {}, items.ctx, items.tool)
    assert "private upstream" not in str(caught.value)
    row, evidence = await saved(items)
    assert row.state == "pending" and evidence["receipt"]["code"] == "provider_protocol_error"
    assert evidence["receipt"]["source_id"] == items.scope.grants[0].id
    from test_connector_budgets import state

    budget = await state(items.runtime.database, items.scope.turn_id, items.scope.grants[0].id)
    assert budget.failures == 1 and not budget.pending


def canonical_provider(items, bridge, monkeypatch, text):
    async def credentials(*args, **kwargs):
        return {"access_token": "fixture-token"}

    async def check(*args, **kwargs):
        await items.authorize()

    monkeypatch.setattr(bridge, "credentials", credentials)
    monkeypatch.setattr(bridge, "check", check)

    class Provider(FunctionToolset):
        async def call_tool(self, *args):
            return await bridge.execution.tool(
                items.scope, items.scope.grants[0], "notion_append", {"page_id": "a" * 32, "text": text},
            )

    return Provider()


@pytest.mark.parametrize("invocation", ["notion"], indirect=True)
@pytest.mark.parametrize("multipart", [False, True])
async def test_cancelled_canonical_write_keeps_acknowledgement_and_stops_later_parts(
    invocation, bridge, monkeypatch, multipart,
):
    items = invocation
    items.scope.connector_budgets = True
    provider = canonical_provider(items, bridge, monkeypatch, "x" * (202000 if multipart else 10))
    owner = asyncio.get_running_loop()
    entered, release, calls = asyncio.Event(), threading.Event(), []

    async def request(*args, **kwargs):
        calls.append(True)
        owner.call_soon_threadsafe(entered.set)
        assert await asyncio.to_thread(release.wait, 5)
        return {"results": [{"id": "acknowledged-part"}]}

    monkeypatch.setattr(bridge.connectors, "request", request)
    task = asyncio.create_task(dispatch(items, provider))
    try:
        await asyncio.wait_for(entered.wait(), 5)
        task.cancel()
        await asyncio.sleep(0)
        task.cancel()
        await asyncio.sleep(0)
    finally:
        release.set()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(task, 5)
    row, evidence = await saved(items)
    assert calls == [True]
    if multipart:
        assert row.state == "pending" and evidence["connector_phase"] == "partial"
        assert evidence["receipt"]["progress"]["acknowledged_parts"] == [{"id": "acknowledged-part"}]
        assert evidence["receipt"]["progress"]["completed_units"] == 200000
    else:
        assert row.state == "confirmed"
        assert evidence["provider_result"]["return_value"]["results"] == [{"id": "acknowledged-part"}]
        from test_connector_budgets import state

        budget = await state(items.runtime.database, items.scope.turn_id, items.scope.grants[0].id)
        assert not budget.pending and budget.failures == 0
    with pytest.raises(ToolFailed, match="already dispatched"):
        await dispatch(items, provider)
    assert calls == [True]


@pytest.mark.parametrize("invocation", ["notion"], indirect=True)
@pytest.mark.parametrize("error", [PermissionError("revoked"), HTTPException(403, "revoked"), TimeoutError()])
async def test_canonical_multipart_authority_or_deadline_failure_keeps_progress(
    invocation, bridge, monkeypatch, error,
):
    items, calls = invocation, []
    provider = canonical_provider(items, bridge, monkeypatch, "x" * 202000)

    async def check(*args, **kwargs):
        if calls and not isinstance(error, TimeoutError):
            raise error
        if calls and isinstance(error, TimeoutError):
            await asyncio.sleep(1.1)
        await items.authorize()

    async def request(*args, **kwargs):
        calls.append(True)
        return {"results": [{"id": "part-one"}]}

    monkeypatch.setattr(bridge, "check", check)
    monkeypatch.setattr(bridge.connectors, "request", request)
    with (
        pytest.raises(ToolFailed if isinstance(error, TimeoutError) else type(error)),
        transport_allowance(1 if isinstance(error, TimeoutError) else 30),
    ):
        await dispatch(items, provider)
    row, evidence = await saved(items)
    assert calls == [True]
    assert row.state == "pending" and evidence["connector_phase"] == "partial"
    assert evidence["receipt"]["progress"]["acknowledged_parts"] == [{"id": "part-one"}]


@pytest.mark.parametrize("outcome", ["completed", "partially_completed", "not_executed"])
async def test_late_partial_receipt_corrects_review_without_losing_it(invocation, actor, outcome):
    from moyai.contracts import EffectResolution
    from moyai.effect_reconciliation import EffectReconciliation, receipt_version

    items = invocation
    effect = ConnectorEffect.for_tool(items.runtime.database, items.ctx, items.tool.tool_def)
    await effect.claim()
    async with items.runtime.database.sessions.begin() as db:
        (await db.get(Session, items.scope.session_id)).active_turn = None
        (await db.get(Turn, items.scope.turn_id)).status = "stopped"
    row, _ = await saved(items)
    await EffectReconciliation(items.runtime.database).resolve(actor, row.id, EffectResolution(
        outcome=outcome, evidence="Reviewed the destination.", receipt_version=receipt_version(row),
    ))
    # Another admitted action must not prevent retention of older late evidence.
    async with items.runtime.database.sessions.begin() as db:
        db.add(Effect(
            id=new_id(), session_id=row.session_id, turn_id=row.turn_id, actor_id=row.actor_id,
            tool_name="independent_write", arguments="sealed", fingerprint="independent", state="pending",
        ))
    error = ConnectorError(
        "Later part lost.", origin="provider",
        progress={"acknowledged_parts": [{"id": "part-one"}], "completed_units": 10, "unit": "characters"},
    )
    await effect.failed(error)
    version = receipt_version((await saved(items))[0])
    await effect.failed(error)
    current, evidence = await saved(items)
    assert current.state == "review_required" and current.settled_at is None
    assert receipt_version(current) == version
    assert evidence["review"]["outcome"] == outcome
    assert evidence["receipt"]["progress"] == error.progress
    async with items.runtime.database.sessions() as db:
        notes = list(await db.scalars(select(Message).where(
            Message.identity == f"effect-late-partial:{row.id}",
        )))
    assert len(notes) == 1


@pytest.mark.parametrize("invocation", ["github"], indirect=True)
async def test_personal_oauth_inner_sdk_teardown_keeps_confirmed_write(invocation, monkeypatch):
    from pydantic_ai_harness.github import GitHub

    from moyai.personal_oauth_tools import PersonalOAuthToolset

    items, calls = invocation, []

    class Provider(MCPToolset):
        depth = 0

        async def __aenter__(self):
            self.depth += 1
            return self

        async def __aexit__(self, *args):
            self.depth -= 1
            if self.depth == 0 and calls:
                assert (await saved(items))[0].state == "confirmed"
                raise httpx.ReadError("private cleanup error")

        async def get_tools(self, ctx):
            return {items.name: items.tool}

    provider = Provider("https://example.test/mcp", include_instructions=False)

    async def call(**kwargs):
        calls.append(True)
        return CallToolResult(content=[], structured_content={"id": "confirmed-object"}, meta=None)

    async def credentials(*args, **kwargs):
        return {"access_token": "fixture-token"}

    async def check(*args, **kwargs):
        await items.authorize()

    monkeypatch.setattr(provider.client, "call_tool", call)
    monkeypatch.setattr(GitHub, "get_toolset", lambda self: provider)
    personal = PersonalOAuthToolset(
        SimpleNamespace(credentials=credentials, check=check), items.scope, items.scope.grants[0],
    )
    with pytest.raises(ToolFailed, match="action completed"):
        await dispatch(items, personal)
    row, evidence = await saved(items)
    assert row.state == "confirmed" and evidence["provider_result"]["return_value"] == {"id": "confirmed-object"}
    with pytest.raises(ToolFailed, match="already dispatched"):
        await dispatch(items, personal)
    assert calls == [True]

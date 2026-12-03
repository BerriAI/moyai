"""Cross-worker SQL fencing on disposable PostgreSQL; no external-provider proof."""

import asyncio
import json
from dataclasses import replace

from pydantic_ai import RunContext, RunUsage
from pydantic_ai.exceptions import ToolFailed
from pydantic_ai.messages import ToolCallPart
from pydantic_ai.models.test import TestModel
from pydantic_ai.tools import ToolDefinition
from sqlalchemy import select
from test_dispatch_capacity import postgres_database

from moyai.connector_effects import ConnectorEffect
from moyai.contracts import NewMessage, NewSession
from moyai.effects import EffectReceipts, PendingEffectError, effect_id
from moyai.failed_action_attempts import settle_failed_action_attempts
from moyai.models import Connection, Effect, Turn, new_id

__all__ = ["postgres_database"]


async def prepared(database, actor):
    async with database.sessions.begin() as db:
        connection = Connection(
            id=new_id(), owner_id=actor.id, kind="mcp", name="SQL fence",
            credential=database.security.seal("test-only"), read_only=False,
            policy=json.dumps({"require_approval": False, "mcp": {"url": "https://example.test/mcp"}}),
        )
        db.add(connection)
    session = await database.create_session(actor, NewSession(visibility="private"))
    turn = await database.admission.submit(actor, session.id, NewMessage(
        prompt="Isolated receipt race.", request_key="receipt-race", connections=[connection.id],
    ))
    await database.claim_next()
    result = await database.admission.prepare(turn.id)
    scope = replace(result.scope, connector_effects=True)
    ctx = RunContext(deps=scope, run_id=turn.id, tool_call_id=new_id(), model=TestModel(), usage=RunUsage())
    name = f"mcp_{connection.id[:8]}_write"
    return ctx, ToolDefinition(name=name)


async def test_concurrent_activity_deliveries_have_one_committed_dispatch_claim(postgres_database):
    database, actor = postgres_database
    ctx, definition = await prepared(database, actor)
    call = ToolCallPart(definition.name, {}, tool_call_id=ctx.tool_call_id)
    receipts = EffectReceipts(database)
    await receipts.before_tool_execute(ctx, call=call, tool_def=definition, args={})
    attempts = [ConnectorEffect.for_tool(database, ctx, definition) for _ in range(8)]
    results = await asyncio.wait_for(asyncio.gather(
        *(attempt.claim() for attempt in attempts), return_exceptions=True,
    ), 15)
    assert sum(result is None for result in results) == 1
    assert sum(isinstance(result, ToolFailed) for result in results) == 7
    # A worker dying after that claim leaves uncertainty through turn closure.
    async with database.sessions.begin() as db:
        (await db.get(Turn, ctx.deps.turn_id)).status = "stopped"
        await settle_failed_action_attempts(db, ctx.deps.session_id)
        row = await db.get(Effect, effect_id(ctx, call))
        assert row.state == "pending" and row.reconciliation_required is True
        assert json.loads(database.security.unseal(row.resolution))["connector_phase"] == "dispatched"


async def test_concurrent_logical_writes_use_the_existing_uncertainty_index(postgres_database):
    database, actor = postgres_database
    ctx, definition = await prepared(database, actor)
    receipts = EffectReceipts(database)
    results = await asyncio.wait_for(asyncio.gather(*(
        receipts.reserve(ctx.deps, new_id(), definition.name, {}, connector=ctx.deps.grants[0].id)
        for _ in range(8)
    ), return_exceptions=True), 15)
    assert sum(result is None for result in results) == 1
    assert sum(isinstance(result, PendingEffectError) for result in results) == 7
    async with database.sessions() as db:
        assert len(list(await db.scalars(select(Effect).where(Effect.session_id == ctx.deps.session_id)))) == 1

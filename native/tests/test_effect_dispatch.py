"""Dispatch-owner regressions; actual application E2E is separate."""

from __future__ import annotations

import asyncio

import pytest
from pydantic_ai.messages import BinaryImage, ToolReturn
from sqlalchemy import text
from temporalio.exceptions import ApplicationError

from moyai.contracts import NewMessage, NewSession
from moyai.effect_dispatch import dispatch_effect
from moyai.effects import EffectReceipts, confirm_effect
from moyai.models import Effect


async def reserved(runtime, active):
    scope = active[2].scope
    await EffectReceipts(runtime.database).reserve(scope, "one-call", "shell", {"command": "safe"})
    return {
        "database": runtime.database, "objects": runtime.objects, "scope": scope,
        "identity": "one-call", "name": "shell", "args": {"command": "safe"}, "result_type": ToolReturn,
    }


async def test_concurrent_redelivery_claims_once_and_recovers_typed_result(runtime, active):
    call = await reserved(runtime, active)
    entered, release = asyncio.Event(), asyncio.Event()
    calls = 0
    result = ToolReturn(
        return_value={"kind": "tool-return", "nested": [1, True, None]},
        content=[BinaryImage(data=b"\x00\xff\x80", media_type="image/png")],
        metadata={"trusted": True},
    )

    async def execute():
        nonlocal calls
        calls += 1
        entered.set()
        await release.wait()
        return result

    first = asyncio.create_task(dispatch_effect(**call, execute=execute))
    await asyncio.wait_for(entered.wait(), 5)
    try:
        with pytest.raises(ApplicationError, match="not repeated"):
            await dispatch_effect(**call, execute=execute)
    finally:
        release.set()
    assert await first == result
    # Result publication precedes workflow-side confirmation.
    assert await dispatch_effect(**call, execute=execute) == result
    await confirm_effect(runtime.database, "one-call")
    assert await dispatch_effect(**call, execute=execute) == result
    assert calls == 1


@pytest.mark.parametrize("outcome", ["unknown", "confirmed_without_result", "missing_object", "stopped"])
async def test_uncertain_or_unavailable_evidence_never_reexecutes(runtime, active, actor, outcome):
    call = await reserved(runtime, active)
    calls = 0

    async def execute():
        nonlocal calls
        calls += 1
        if outcome == "unknown":
            raise OSError("Lost acknowledgement after a possible effect")
        return ToolReturn(return_value="completed")

    if outcome == "unknown":
        with pytest.raises(OSError):
            await dispatch_effect(**call, execute=execute)
    elif outcome == "confirmed_without_result":
        await confirm_effect(runtime.database, "one-call")
    else:
        await dispatch_effect(**call, execute=execute)
        if outcome == "missing_object":
            async with runtime.database.sessions() as db:
                reference = (await db.get(Effect, "one-call")).result_object
            (runtime.objects.directory / reference[:2] / reference).unlink()
        else:
            await runtime.database.stop(actor, active[0].id)
    before = calls
    with pytest.raises((ApplicationError, PermissionError)):
        await dispatch_effect(**call, execute=execute)
    assert calls == before


async def test_receipt_cannot_be_rebound_to_new_payload_or_session(runtime, active, actor):
    call = await reserved(runtime, active)

    async def execute():
        pytest.fail("A mismatched operation must not execute.")

    with pytest.raises(ApplicationError):
        await dispatch_effect(**{**call, "args": {"command": "changed"}}, execute=execute)
    other = await runtime.database.create_session(actor, NewSession(visibility="private"))
    turn = await runtime.admission.submit(actor, other.id, NewMessage(prompt="Other task", request_key="other"))
    await runtime.database.claim_next()
    prepared = await runtime.admission.prepare(turn.id)
    with pytest.raises(ValueError, match="authority"):
        await EffectReceipts(runtime.database).reserve(
            prepared.scope, "one-call", "shell", call["args"],
        )


async def test_late_result_survives_stop_without_new_dispatch(runtime, active, actor):
    call = await reserved(runtime, active)

    async def execute():
        await runtime.database.stop(actor, active[0].id)
        return ToolReturn(return_value="Authoritative evidence after Stop.")

    result = await dispatch_effect(**call, execute=execute)
    assert result.return_value
    async with runtime.database.sessions() as db:
        assert (await db.get(Effect, "one-call")).result_object is not None


async def test_standalone_upgrade_keeps_old_receipts_nonreplayable(runtime, active):
    call = await reserved(runtime, active)
    await confirm_effect(runtime.database, "one-call")
    async with runtime.database.engine.begin() as connection:
        await connection.execute(text("ALTER TABLE moyai_effects DROP COLUMN result_object"))
        await connection.execute(text("ALTER TABLE moyai_effects DROP COLUMN dispatch_token"))
    await runtime.database.start()

    async def execute():
        pytest.fail("An old confirmed action must not execute again.")

    with pytest.raises(ApplicationError):
        await dispatch_effect(**call, execute=execute)

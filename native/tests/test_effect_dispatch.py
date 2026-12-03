"""Dispatch-owner regressions; actual application E2E is separate."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from types import SimpleNamespace
from typing import get_type_hints

import pytest
from app.credentials import RunCredential
from pydantic import TypeAdapter
from pydantic_ai.durable_exec.temporal import PydanticAIPayloadConverter, TemporalDurability
from pydantic_ai.messages import BinaryImage, ToolCallPart, ToolReturn
from pydantic_ai.tools import ToolDefinition
from sqlalchemy import text
from temporalio.exceptions import ApplicationError

from moyai.contracts import NewMessage, NewSession
from moyai.effect_dispatch import dispatch_effect
from moyai.effects import EFFECT_RESULTS_VERSION, EffectReceipts, confirm_effect, effect_id
from moyai.models import Effect


@dataclass
class StructuredResult:
    label: str


def registered_tool_types(runtime):
    durability = TemporalDurability.from_agent(runtime.agent)
    assert durability is not None
    registration = next(
        fn for fn in durability.temporal_activities
        if fn.__temporal_activity_definition.name.endswith("__call_tool")
    )
    return get_type_hints(registration, include_extras=True)


async def test_typed_credential_arguments_match_the_sdk_wire_reservation(runtime, active):
    """Use the registered activity's actual argument type and payload converter."""
    scope = active[2].scope
    context = SimpleNamespace(deps=scope, run_id="typed-run")
    call = ToolCallPart("credentials_run", {}, tool_call_id="typed-call")
    tool = ToolDefinition(name="credentials_run", metadata={EFFECT_RESULTS_VERSION: True})
    args = {"request": RunCredential(request_ids=["a" * 32], command="printf safe")}
    assert await EffectReceipts(runtime.database).before_tool_execute(
        context, call=call, tool_def=tool, args=args,
    ) is args
    params_type = registered_tool_types(runtime)["params"]
    params = params_type(
        name=tool.name, tool_args=args, serialized_run_context={}, tool_def=tool,
    )
    converter = PydanticAIPayloadConverter()
    wire, = converter.from_payloads(converter.to_payloads([params]), [params_type])
    assert isinstance(wire.tool_args["request"], dict)
    executions = 0

    async def execute():
        nonlocal executions
        executions += 1
        return "completed"

    kwargs = {
        "database": runtime.database, "objects": runtime.objects, "scope": scope,
        "identity": effect_id(context, call), "name": wire.name, "args": wire.tool_args,
        "result_type": str, "execute": execute,
    }
    assert await dispatch_effect(**kwargs) == await dispatch_effect(**kwargs) == "completed"
    assert executions == 1


async def reserved(runtime, active):
    scope = active[2].scope
    await EffectReceipts(runtime.database).reserve(scope, "one-call", "shell", {"command": "safe"})
    return {
        "database": runtime.database, "objects": runtime.objects, "scope": scope,
        "identity": "one-call", "name": "shell", "args": {"command": "safe"}, "result_type": ToolReturn,
    }


async def test_concurrent_redelivery_claims_once_and_recovers_typed_result(runtime, active):
    call = await reserved(runtime, active)
    await qualify_concurrent_dispatch(call)


async def qualify_concurrent_dispatch(call):
    """Exercise the same dispatch interface against SQLite and PostgreSQL."""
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
    await confirm_effect(call["database"], call["identity"])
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


@pytest.mark.parametrize("wire_value", [
    {"kind": "tool_return", "result": None},
    {"kind": "tool_content_result", "result": {"kind": "tool-return", "value": 1}},
    {"kind": "tool_return", "result": StructuredResult("structured")},
    {"kind": "tool_failed", "message": "An uncertain operation failed."},
    {"kind": "model_retry", "message": "Validation needs correction."},
    {"kind": "tool_return", "result": ToolReturn(
        return_value="Unknown browser outcome.", metadata={"moyai_browser_outcome": "unknown"},
        content=[BinaryImage(data=b"\x00\xff\x80", media_type="image/png")],
    )},
])
async def test_actual_sdk_wire_envelopes_use_the_same_converter(runtime, active, wire_value):
    call = await reserved(runtime, active)
    result_type = registered_tool_types(runtime)["return"]
    call["result_type"] = result_type
    value = TypeAdapter(result_type).validate_python(wire_value)
    converter = PydanticAIPayloadConverter()
    calls = 0

    async def execute():
        nonlocal calls
        calls += 1
        return value

    await dispatch_effect(**call, execute=execute, converter=converter)
    recovered = await dispatch_effect(**call, execute=execute, converter=converter)
    assert converter.to_payloads([recovered]) == converter.to_payloads([value])
    assert calls == 1
    async with runtime.database.sessions() as db:
        row = await db.get(Effect, "one-call")
        assert row.result_object and row.state == "pending"  # A returned envelope does not attest success.


async def test_changed_result_schema_refuses_instead_of_reexecuting(runtime, active):
    call = await reserved(runtime, active)
    calls = 0

    async def execute():
        nonlocal calls
        calls += 1
        return ToolReturn(return_value="retained")

    await dispatch_effect(**call, execute=execute)
    with pytest.raises(ApplicationError):
        await dispatch_effect(**{**call, "result_type": str}, execute=execute)
    assert calls == 1

"""Dispatch-owner regressions; actual application E2E is separate."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from typing import get_type_hints

import pytest
from pydantic_ai.durable_exec.temporal import TemporalDurability
from pydantic_ai.messages import BinaryImage, ToolReturn
from temporalio.exceptions import ApplicationError

from moyai.effect_dispatch import dispatch_effect
from moyai.effects import EffectReceipts, confirm_effect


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


async def reserved(runtime, active):
    scope = active[2].scope
    await EffectReceipts(runtime.database).reserve(scope, "one-call", "shell", {"command": "safe"})
    return {
        "database": runtime.database, "objects": runtime.objects, "scope": scope,
        "identity": "one-call", "name": "shell", "args": {"command": "safe"}, "result_type": ToolReturn,
    }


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

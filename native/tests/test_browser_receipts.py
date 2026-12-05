"""Native SDK + database regressions. Guest doubles are not live browser proof."""
from types import SimpleNamespace

from pydantic import TypeAdapter
from pydantic_ai.durable_exec._toolset import CallToolResult, unwrap_tool_call_result, wrap_tool_call_result
from pydantic_ai.messages import ToolCallPart, ToolReturn
from pydantic_ai.tools import ToolDefinition
from test_shared_browser import workspace

from moyai.browser import BrowserAction, browser_capability
from moyai.browser_outcomes import BROWSER_OUTCOME, browser_result
from moyai.effects import (
    EffectReceipts,
    effect_id,
    requires_receipt,
)
from moyai.models import Effect, new_id


async def invocation(runtime, scope, name="browser_action", call_id=None):
    ctx = SimpleNamespace(
        deps=scope, run_id=scope.turn_id, tool_call_id=call_id or new_id(), workspace=workspace(),
    )
    args = (
        {"url": "https://example.test", "new_tab": True} if name == "browser_open"
        else {"command": BrowserAction(action="click", role="button", name="Submit")}
    )
    call = ToolCallPart(name, args, tool_call_id=ctx.tool_call_id)
    definition = ToolDefinition(name=name)
    receipt = EffectReceipts(runtime.database)
    await receipt.before_tool_execute(ctx, call=call, tool_def=definition, args=args)
    function = next(tool.function for tool in browser_capability(runtime.database).tools if tool.name == name)
    return ctx, args, call, definition, receipt, function


async def finish(items, result):
    ctx, args, call, definition, receipt, _ = items
    return await receipt.after_tool_execute(ctx, call=call, tool_def=definition, args=args, result=result)


async def saved(runtime, items):
    async with runtime.database.sessions() as db:
        return await db.get(Effect, effect_id(items[0], items[2]))


def test_browser_writes_require_receipts_but_inspection_does_not():
    assert requires_receipt(ToolDefinition(name="browser_open"))
    assert requires_receipt(ToolDefinition(name="browser_action"))
    assert not requires_receipt(ToolDefinition(name="browser_read"))
    assert requires_receipt(ToolDefinition(name="shell"))


async def test_native_temporal_result_codec_preserves_trusted_outcome_metadata():
    async def value():
        return browser_result("not_dispatched", "Human control blocks this write.")
    wrapped = await wrap_tool_call_result(value())
    codec = TypeAdapter(CallToolResult)
    decoded = unwrap_tool_call_result(codec.validate_json(codec.dump_json(wrapped)))
    assert isinstance(decoded, ToolReturn)
    assert decoded.metadata[BROWSER_OUTCOME] == "not_dispatched"

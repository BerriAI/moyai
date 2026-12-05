"""SDK/database regressions for desktop control; Linux smoke covers the real guest."""
from types import SimpleNamespace

import pytest
from pydantic import ValidationError
from pydantic_ai.messages import ToolCallPart
from pydantic_ai.tools import ToolDefinition
from test_shared_browser import workspace

from moyai.effects import EffectReceipts, requires_receipt
from moyai.models import new_id
from moyai.tools.desktop import DesktopAction, desktop_capability


async def invocation(runtime, scope):
    ctx = SimpleNamespace(deps=scope, run_id=scope.turn_id, tool_call_id=new_id(), workspace=workspace())
    command = DesktopAction(action="click", app="Test", observation=new_id(), element_index="4")
    call = ToolCallPart("desktop_action", {"command": command}, tool_call_id=ctx.tool_call_id)
    definition = ToolDefinition(name="desktop_action")
    receipts = EffectReceipts(runtime.database)
    await receipts.before_tool_execute(ctx, call=call, tool_def=definition, args={"command": command})
    tools = {tool.name: tool.function for tool in desktop_capability(runtime.database).tools}
    return ctx, command, call, definition, receipts, tools


async def finish(items, value):
    ctx, command, call, definition, receipts, _ = items
    return await receipts.after_tool_execute(
        ctx, call=call, tool_def=definition, args={"command": command}, result=value,
    )


@pytest.mark.parametrize("args", [
    {"action": "click", "app": "Test"},
    {"action": "click", "app": "Test", "observation": "seen"},
    {"action": "shell", "text": "arbitrary code"},
    {"action": "set_value", "app": "Test", "observation": "seen", "element_index": "1"},
])
def test_desktop_requires_observed_targets(args):
    with pytest.raises(ValidationError):
        DesktopAction.model_validate(args)


def test_desktop_observations_do_not_reserve_external_writes():
    assert requires_receipt(ToolDefinition(name="desktop_action"))
    assert not requires_receipt(ToolDefinition(name="desktop_read"))

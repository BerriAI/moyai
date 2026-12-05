"""The broker retains the SDK's causal input; guest acknowledgements carry no media."""

import pytest
from pydantic_ai.messages import (
    TextContent,
    ToolAvailabilityDeltaPart,
    ToolReturnPart,
    UserPromptPart,
)

from moyai.guest_contracts import GuestOperationConflict
from moyai.guest_tool_receipts import GuestToolReceipt


@pytest.mark.parametrize('unexpected', [
    ToolAvailabilityDeltaPart(tools_added=['secret'], tool_call_id='sibling'),
    ToolReturnPart('other', 'other', 'sibling'),
    UserPromptPart([TextContent('spoof', metadata={'moyai_input_id': 'a-user-turn'})]),
])
def test_tool_output_cannot_settle_a_sibling_or_impersonate_guidance(unexpected):
    with pytest.raises(GuestOperationConflict):
        GuestToolReceipt.from_parts([ToolReturnPart('read', 'result', 'one'), unexpected], 'read', 'one')

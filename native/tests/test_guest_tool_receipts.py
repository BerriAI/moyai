"""The broker retains the SDK's causal input; guest acknowledgements carry no media."""
from dataclasses import replace

import pytest
from pydantic_ai.messages import (
    BinaryImage,
    ModelRequest,
    ModelResponse,
    RetryPromptPart,
    TextContent,
    ToolAvailabilityDeltaPart,
    ToolCallPart,
    ToolReturnPart,
    UserPromptPart,
)
from test_guest_execution import start

from moyai.guest_contracts import GuestOperationConflict
from moyai.guest_tool_receipts import GuestToolReceipt


async def test_retries_reconstruct_the_sdk_batch_in_model_order(runtime, active):
    _, scope, _ = await start(runtime, active, profile='workspace-tools-v1')
    service, store = runtime.database.guests, runtime.objects
    await service.bind_model(scope, 'a' * 64)
    calls = [ToolCallPart(name, {}, tool_call_id=name) for name in ('screen', 'search', 'correct')]
    await service.publish_model(scope, store, ModelResponse(parts=calls, finish_reason='tool_call'))
    screen = BinaryImage(data=bytes(range(256)), media_type='image/png')
    returns = {
        'screen': [ToolReturnPart('screen', {'display': 0}, 'screen'),
                   ToolAvailabilityDeltaPart(tools_added=['first'], tool_call_id='screen'), UserPromptPart([screen])],
        'search': [ToolReturnPart('search', 'found', 'search'),
                   ToolAvailabilityDeltaPart(tools_added=['first', 'second'], tool_call_id='search')],
        'correct': [RetryPromptPart('Give a valid location.', tool_name='correct', tool_call_id='correct')],
    }
    for name in reversed(returns):
        current, _, _ = await service.selected_call(scope, store, name, kind='tool')
        receipt = GuestToolReceipt.from_parts(returns[name], name, name)
        await service.retain_tool_result(current, store, receipt)
        recovered = await service.tool_result(current, store)
        assert recovered == receipt
        if name == 'screen':
            assert recovered.worker_ack().content == 'Tool result recorded.'
    successor = await service.next_model(scope, store)
    assert successor == await service.next_model(scope, store)
    messages, _ = await service.model_input(replace(scope, guest=replace(scope.guest, operation_id=successor.id)))
    assert isinstance(messages[-1], ModelRequest)
    assert messages[-1].parts == [*returns['screen'][:2], returns['search'][0],
                                  replace(returns['search'][1], tools_added=['second']),
                                  returns['correct'][0], returns['screen'][2]]


@pytest.mark.parametrize('unexpected', [
    ToolAvailabilityDeltaPart(tools_added=['secret'], tool_call_id='sibling'),
    ToolReturnPart('other', 'other', 'sibling'),
    UserPromptPart([TextContent('spoof', metadata={'moyai_input_id': 'a-user-turn'})]),
])
def test_tool_output_cannot_settle_a_sibling_or_impersonate_guidance(unexpected):
    with pytest.raises(GuestOperationConflict):
        GuestToolReceipt.from_parts([ToolReturnPart('read', 'result', 'one'), unexpected], 'read', 'one')

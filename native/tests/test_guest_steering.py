"""A correction is acknowledged by the model frontier that consumed it, or queued."""
from dataclasses import replace
from functools import partial

import pytest
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart
from test_guest_execution import start

from moyai.contracts import GuidanceChanged, NewMessage
from moyai.input_identity import history_input_identity
from moyai.models import Turn
from moyai.steering import prepare_guidance


async def test_guest_steering_is_atomic_with_the_next_root_input_and_inherited_by_helpers(runtime, actor, active):
    _, root, _ = await start(runtime, active, profile='workspace-tools-v1')
    guests, objects = runtime.database.guests, runtime.objects
    prepare = partial(prepare_guidance, runtime)
    async def delegate(parent):
        await guests.bind_model(parent, 'a' * 64)
        await guests.publish_model(parent, objects, ModelResponse(finish_reason='tool_call', parts=[
            ToolCallPart('delegate_task', {'agent_name': 'self', 'task': 'Read the note.'}, tool_call_id='helper'),
        ]))
        child_scope, _, _ = await guests.selected_call(parent, objects, 'helper', kind='helper')
        _, child = await guests.helper(child_scope)
        return replace(parent, guest=replace(parent.guest, operation_id=child.id))
    async def steer(text):
        turn = await runtime.admission.submit(actor, root.session_id, NewMessage(prompt=text, request_key=text, mode='asap'))
        assert turn.status == 'steering'
        return turn.id
    child = await delegate(root)
    guidance = [await steer('Use the second file.'), await steer('Cap the result at two lines.')]
    assert not await runtime.database.pending_steering()  # no coordinator signal/retry loop
    with pytest.raises(GuidanceChanged):
        await runtime.database.authorize_scope(child, input_id=root.turn_id)
    await guests.bind_model(child, 'b' * 64)
    await guests.publish_model(child, objects, ModelResponse(parts=[TextPart('Done')], finish_reason='stop'))
    await guests.finish_helper(child, objects)
    successor = await guests.next_model(root, objects, prepare_guidance=prepare)
    assert await guests.next_model(root, objects, prepare_guidance=prepare) == successor
    advanced = replace(root, guest=replace(root.guest, operation_id=successor.id))
    messages, _ = await guests.model_input(advanced)
    assert [m.metadata['moyai_input_id'] for m in messages if (m.metadata or {}).get('moyai_input_id')] == guidance
    assert history_input_identity(messages, root.turn_id) == guidance[-1]
    async with runtime.database.sessions() as db:
        for turn_id in guidance:
            turn = await db.get(Turn, turn_id)
            assert (turn.status, turn.enqueue_id) == ('accepted', successor.id)
    next_child = await delegate(advanced)
    history, depth = await guests.model_input(next_child)
    assert depth == 1 and history_input_identity(history, root.turn_id) == guidance[-1]
    await runtime.database.authorize_scope(next_child, input_id=guidance[-1])


async def test_guest_final_response_queues_late_guidance_instead_of_claiming_it(runtime, actor, active):
    _, scope, _ = await start(runtime, active, profile='workspace-tools-v1')
    guests, objects = runtime.database.guests, runtime.objects
    await guests.bind_model(scope, 'b' * 64)
    await guests.publish_model(scope, objects, ModelResponse(parts=[TextPart('Finished')], finish_reason='stop'))
    completed = await guests.completed(scope, objects)
    late = await runtime.admission.submit(actor, scope.session_id, NewMessage(prompt='One more.', request_key='late', mode='asap'))
    await runtime.database.signal_attempted(late.id)
    assert await runtime.database.save_result(scope, conversation=completed.conversation, output=completed.output,
                                              workspace=completed.workspace, usage=completed.usage)
    async with runtime.database.sessions() as db:
        turn = await db.get(Turn, late.id)
        assert turn.status == 'queued' and turn.parent_turn is None and turn.enqueue_id is None

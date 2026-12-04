"""Broker contract tests; release admission still requires an ordinary-capable image."""
from dataclasses import replace

import pytest
from pydantic_ai import ConversationTypeAdapter
from pydantic_ai.messages import ModelResponse, ToolCallPart
from pydantic_ai.workspaces import LocalWorkspaceBackend
from test_guest_execution import start

from moyai.guest_contracts import ORDINARY_CHAT_PROFILE, GuestOperationConflict
from moyai.guest_resume import resolved_input
from moyai.guest_workspace_tools import GuestWorkspaceTools


@pytest.fixture
async def ordinary(runtime, active, tmp_path, monkeypatch):
    # Exercise the broker contract in isolation. No change to image negotiation,
    # default placement or production release admission is made by this fixture.
    from moyai import guest_execution
    monkeypatch.setattr(guest_execution, 'SUPPORTED_GUEST_PROFILES', (*guest_execution.SUPPORTED_GUEST_PROFILES, ORDINARY_CHAT_PROFILE))
    _, scope, _ = await start(runtime, active, profile=ORDINARY_CHAT_PROFILE)
    monkeypatch.setattr('moyai.guest_workspace_tools.backend', lambda *_: LocalWorkspaceBackend(tmp_path / 'computer'))
    return scope


async def test_sdk_question_waits_after_sibling_then_resumes_from_authenticated_answer(runtime, active, ordinary, tmp_path):
    scope = ordinary
    service, objects = runtime.database.guests, runtime.objects
    (tmp_path/'computer'/'marker').write_text('sibling evidence')
    ask = ToolCallPart('ask_user_question', {'questions': [{'header':'Color', 'question':'Which color?',
        'options':[{'label':'Blue'}, {'label':'Green'}]}]}, tool_call_id='ask')
    read = ToolCallPart('read_file', {'path':'marker'}, tool_call_id='read')
    await service.bind_model(scope, 'a'*64)
    await service.publish_model(scope, objects, ModelResponse(parts=[read, ask], provider_name='openai', finish_reason='tool_call'))
    tools = GuestWorkspaceTools(runtime)
    with pytest.raises(GuestOperationConflict):
        await tools.execute(scope, 'ask')
    assert 'sibling evidence' in (await tools.execute(scope, 'read')).content
    wait = await tools.execute(scope, 'ask')
    assert wait.metadata == {'moyai_guest_waiting':'external'}
    assert await tools.execute(scope, 'ask') == wait
    with pytest.raises(GuestOperationConflict):
        await service.next_model(scope, objects)
    completed = await service.completed(scope, objects)
    assert completed.deferred and not completed.output
    saved = ConversationTypeAdapter.validate_json(completed.conversation)
    assert [c.tool_call_id for c in saved.deferred_tool_requests.calls] == ['ask']
    assert len(saved.messages[-1].parts) == 1 and saved.messages[-1].parts[0].tool_call_id == 'read'
    prepared = replace(active[2], conversation=completed.conversation, prompt='', deferred_results={'calls':{'ask':'Green.'}})
    resumed = await resolved_input(prepared, runtime.models[scope.model])
    assert [(p.tool_call_id, p.content) for p in resumed[-1].parts if p.tool_call_id == 'ask'] == [('ask','Green.')]


async def test_model_selected_bundled_skill_load_survives_to_next_provider_step(runtime, ordinary):
    scope = ordinary
    guests = runtime.database.guests
    await guests.bind_model(scope, 'a'*64)
    await guests.publish_model(scope, runtime.objects, ModelResponse(parts=[
        ToolCallPart('load_capability', {'id':'coding'}, tool_call_id='skill', tool_kind='capability-load'),
    ], finish_reason='tool_call', provider_name='openai'))
    result = await GuestWorkspaceTools(runtime).execute(scope, 'skill')
    assert result.outcome == 'success', result
    op = await guests.next_model(scope, runtime.objects)
    history, _ = await guests.model_input(replace(scope, guest=replace(scope.guest, operation_id=op.id)))
    part = history[-1].parts[0]
    assert part.tool_kind == 'capability-load' and part.tool_call_id == 'skill' and part.outcome == 'success'

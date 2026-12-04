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
    assert not await service.root_ready(scope)
    wait = await tools.execute(scope, 'ask')
    assert wait.metadata == {'moyai_guest_waiting':'external'}
    assert await service.root_ready(scope)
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


@pytest.mark.parametrize("interrupt", ["lost_receipt", "stop", "revoke"])
async def test_authenticated_approval_dispatches_once_and_the_model_waits_for_its_receipt(
    runtime, actor, ordinary, tmp_path, monkeypatch, interrupt,
):
    from pydantic_ai import RunContext

    from moyai.contracts import RunScope
    from moyai.guest_execution import GuestOperationConflict
    from moyai.guest_resolution import GuestResumptions

    guests, store = runtime.database.guests, runtime.objects
    tools = GuestWorkspaceTools(runtime)
    output = tmp_path / 'computer' / 'reviewed.log'
    approved_scope = []

    @runtime.agent.tool(name='reviewed_append', requires_approval=True)
    async def reviewed_append(ctx: RunContext[RunScope], label: str) -> str:
        assert ctx.tool_call_approved
        approved_scope.append(ctx.deps.guest.operation_id)
        with output.open('a') as f:
            f.write(label+'\n')
        return 'Appended '+label

    await guests.bind_model(ordinary, 'a'*64)
    calls = [ToolCallPart('reviewed_append', {'label': name}, tool_call_id=name) for name in ("first", "denied", "model")]
    await guests.publish_model(ordinary, store, ModelResponse(parts=calls, provider_name='openai', finish_reason='tool_call'))
    for call in calls:
        deferred = await tools.execute(ordinary, call.tool_call_id)
        assert deferred.metadata == {'moyai_guest_waiting':'approval'} and not output.exists()
    waiting = await guests.completed(ordinary, store)
    assert await runtime.database.save_result(ordinary, conversation=waiting.conversation, output='',
                                               workspace=waiting.workspace, usage=waiting.usage, deferred=True)
    workspace = await runtime.database.guests.retire(ordinary)
    turn = await runtime.database.resume(actor, ordinary.session_id, ordinary.turn_id, 'approved-test-action',
                                         {'approvals':{'first': True, 'model': True, 'denied': False}})
    claimed = await runtime.database.claim_next()
    assert claimed.id == turn.id
    prepared = await runtime.admission.prepare(turn.id)
    saved = ConversationTypeAdapter.validate_json(prepared.conversation)
    forged = replace(prepared, deferred_results={'approvals': dict.fromkeys(('first', 'model', 'denied'), True)})
    for changed in [forged, replace(prepared, prompt="unreviewed"), replace(prepared, scope=replace(prepared.scope, can_propose_bots=not prepared.scope.can_propose_bots))]:
        with pytest.raises(PermissionError):
            await guests.start(changed.scope, workspace, messages=saved.messages, profile=ORDINARY_CHAT_PROFILE,
                               resume=changed, objects=store)
    credential = await guests.start(prepared.scope, workspace, messages=saved.messages,
                                    profile=ORDINARY_CHAT_PROFILE, resume=prepared, objects=store)
    scope = await guests.resolve(credential.execution_id, credential.token.get_secret_value(), credential.model_operation_id)
    service = GuestResumptions(runtime, tools)
    with pytest.raises(GuestOperationConflict):
        await guests.model_input(scope)
    with pytest.raises(GuestOperationConflict):
        await service.finish(scope)
    with pytest.raises(GuestOperationConflict):
        await service.execute(scope, 'denied')
    with pytest.raises(GuestOperationConflict):
        await service.execute(scope, 'model')
    if interrupt == "stop":
        await runtime.database.stop(actor, scope.session_id)
    elif interrupt == "revoke":
        from moyai.models import User
        async with runtime.database.sessions.begin() as db:
            (await db.get(User, actor.id)).enabled = False
    if interrupt != "lost_receipt":
        with pytest.raises(PermissionError):
            await service.execute(scope, 'first')
        with pytest.raises(PermissionError):
            await service.finish(scope)
        assert not output.exists()
        return
    with monkeypatch.context() as patch:
        async def lose_reply(*_):
            raise ConnectionError("lost before outer receipt")
        patch.setattr(guests, "retain_tool_result", lose_reply)
        with pytest.raises(ConnectionError):
            await service.execute(scope, "first")
    assert output.read_text() == "first\n"
    op = await service.execute(scope, 'first')
    assert await service.execute(scope, 'first') == op
    last = await service.execute(scope, 'model')
    model_op = await service.finish(scope)
    assert await service.finish(scope) == model_op
    assert output.read_text() == 'first\nmodel\n' and approved_scope == [op.id, last.id]
    actual, _ = await guests.model_input(replace(scope, guest=replace(scope.guest, operation_id=model_op.id)))
    assert [(p.tool_call_id, p.outcome) for p in actual[-1].parts] == [
        ('first', 'success'), ('denied', 'denied'), ('model', 'success')]
    assert [p.content for p in actual[-1].parts if p.outcome == 'success'] == ['Appended first', 'Appended model']

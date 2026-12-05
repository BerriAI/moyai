from dataclasses import replace

import pytest
from pydantic_ai import Conversation, ConversationTypeAdapter, DeferredToolRequests
from pydantic_ai.messages import ModelRequest, ModelResponse, ToolCallPart, ToolReturnPart
from temporalio.exceptions import ApplicationError

from moyai.guest_resume import resolved_input


def saved(prepared, *, approvals=None, calls=None, results):
    approvals, calls = approvals or [], calls or []
    conversation = Conversation(messages=[ModelRequest.user_text_prompt('Original request.'),
                                          ModelResponse(parts=[*calls, *approvals], finish_reason='tool_call')],
                                deferred_tool_requests=DeferredToolRequests(calls=calls, approvals=approvals))
    return replace(prepared, conversation=ConversationTypeAdapter.dump_json(conversation).decode(), prompt='',
                   deferred_results=results)


async def test_sdk_replays_human_answer_and_denial_without_a_provider_request(runtime, active, monkeypatch):
    ask = ToolCallPart('ask_user_question', {}, tool_call_id='question')
    write = ToolCallPart('write_file', {'path': 'should-never-run', 'content': 'no'}, tool_call_id='decision')
    prepared = saved(active[2], calls=[ask], approvals=[write],
                     results={'calls': {'question': 'Use the Tuesday schedule.'}, 'approvals': {'decision': False}})
    model = runtime.models[prepared.scope.model]
    async def no_request(*args, **kwargs):
        pytest.fail('Admission must stop before the model request.')
    monkeypatch.setattr(model, 'request', no_request)
    monkeypatch.setattr(model, 'request_stream', no_request)
    messages = await resolved_input(prepared, model)
    assert len([m for m in messages if isinstance(m, ModelResponse)]) == 1
    returns = {p.tool_call_id: p for p in messages[-1].parts if isinstance(p, ToolReturnPart)}
    assert returns['question'].content == 'Use the Tuesday schedule.'
    assert returns['decision'].outcome == 'denied'


@pytest.mark.parametrize('results', [{'approvals': {'decision': True}}, {'approvals': {'other': False}},
                                     {'calls': {'decision': 'approved'}}, {'approvals': {}}])
async def test_sdk_admission_cannot_replace_a_decision_or_dispatch_a_newly_approved_tool(runtime, active, results):
    pending = ToolCallPart('write_file', {}, tool_call_id='decision')
    prepared = saved(active[2], approvals=[pending], results=results)
    with pytest.raises(ApplicationError):
        await resolved_input(prepared, runtime.models[prepared.scope.model])

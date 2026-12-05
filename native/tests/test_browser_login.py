"""Supplementary native API/SDK regressions; live Modal evidence is separate."""
from types import SimpleNamespace

import pytest
from pydantic_ai import CallDeferred, Conversation, ConversationTypeAdapter, DeferredToolRequests
from pydantic_ai.messages import ModelRequest, ModelResponse, ToolCallPart, UserPromptPart
from test_shared_browser import running_browser, workspace

from moyai.browser_login import BrowserLogin


async def waiting_login(runtime, actor, *, extra=None, checkpoint_workspace=False):
    session, scope = await running_browser(runtime, actor)
    capability = BrowserLogin(runtime.database)
    tool = capability.get_toolset().tools["request_browser_login"]
    ctx = SimpleNamespace(deps=scope, workspace=workspace())
    with pytest.raises(CallDeferred) as deferred:
        await tool.function(ctx, "https://example.test/sign-in?private=value#secret", "Inspect the protected report.")
    assert deferred.value.metadata["site"] == "https://example.test"
    call = ToolCallPart("request_browser_login", {
        "url": "https://example.test", "reason": "Inspect the protected report.",
    }, tool_call_id="login")
    pending = DeferredToolRequests(
        calls=[call, *([extra] if extra else [])], metadata={"login": deferred.value.metadata},
    )
    conversation = Conversation(
        conversation_id=scope.conversation_id,
        messages=[ModelRequest(parts=[UserPromptPart("Inspect the report.")]), ModelResponse(parts=[call])],
        deferred_tool_requests=pending,
    )
    assert await runtime.database.save_result(
        scope, conversation=ConversationTypeAdapter.dump_json(conversation).decode(),
        output="", workspace={"provider": "modal", "id": "scoped-computer"}, usage={}, deferred=True,
        checkpoint_workspace=checkpoint_workspace,
    )
    return session, scope.turn_id

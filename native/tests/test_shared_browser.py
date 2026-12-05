"""Supplementary transport doubles; no browser, server or Modal launched here."""
from types import SimpleNamespace

import pytest
from pydantic import ValidationError
from pydantic_ai.workspaces import WorkspaceRef
from test_computer_stream import ready_computer

from moyai.browser import BrowserAction
from moyai.contracts import NewMessage
from moyai.models import new_id


async def running_browser(runtime, actor):
    session = await ready_computer(runtime, actor)
    turn = await runtime.admission.submit(actor, session.id, NewMessage(prompt="Browse", request_key=new_id()))
    await runtime.database.claim_next()
    prepared = await runtime.admission.prepare(turn.id)
    return session, prepared.scope


def workspace():
    return SimpleNamespace(ref=WorkspaceRef(provider="modal", id="scoped-computer"))


@pytest.mark.parametrize("command", [
    {"action": "evaluate", "expression": "alert(1)"},
    {"action": "open", "url": "file:///etc/passwd"},
    {"action": "open", "url": "javascript:alert(1)"},
    {"action": "open", "url": "https://user:secret@example.com"},
    {"action": "click"}, {"action": "click", "x": 1280, "y": 1},
    {"action": "fill", "text": "unobserved"},
    {"action": "key", "key": "Return; sh"},
    {"action": "select", "tab_id": "ws://127.0.0.1:9222/target"},
    {"action": "fill", "selector": "#a", "label": "also a"},
    {"action": "reload", "cdp": "Browser.close"},
])
def test_browser_contract_rejects_unstructured_or_unsafe_commands(command):
    with pytest.raises(ValidationError):
        BrowserAction.model_validate(command)

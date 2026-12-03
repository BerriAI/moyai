"""Connected interactive delegation retains mail delivery, without unattended work."""

from types import SimpleNamespace
from unittest.mock import AsyncMock

from moyai.worker import dispatch_once


async def test_connected_dispatch_delivers_agent_mail_without_background_work(runtime, monkeypatch):
    from moyai import worker

    runtime.settings.gateway_connection_mode = "connected"
    runtime.connect = AsyncMock(return_value=SimpleNamespace(start_workflow=AsyncMock()))
    mail = AsyncMock()
    background = {
        name: AsyncMock()
        for name in ("dispatch_missions", "dispatch_responsibilities", "dispatch_promises")
    }
    monkeypatch.setattr(worker, "dispatch_mail", mail)
    for name, dispatcher in background.items():
        monkeypatch.setattr(worker, name, dispatcher)
    runtime.database.goals.reconcile = AsyncMock()
    runtime.product_memory_review = SimpleNamespace(dispatch_pending=AsyncMock())
    runtime.product_automations = SimpleNamespace(dispatch_pending=AsyncMock())

    assert await dispatch_once(runtime) == 0
    mail.assert_awaited_once()
    assert mail.await_args.args[0] is runtime
    for dispatcher in background.values():
        dispatcher.assert_not_awaited()
    runtime.database.goals.reconcile.assert_not_awaited()
    runtime.product_memory_review.dispatch_pending.assert_not_awaited()
    runtime.product_automations.dispatch_pending.assert_not_awaited()

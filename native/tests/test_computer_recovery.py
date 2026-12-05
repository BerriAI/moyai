"""Supplementary recovery fences; actual Modal/UI proof is recorded separately."""
import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from test_browser_login import waiting_login

REFERENCE = {"provider": "modal", "id": "scoped-computer"}
REPLACEMENT = {"provider": "modal", "id": "restored-computer"}


async def saved_login(runtime, actor, monkeypatch):
    session, turn_id = await waiting_login(runtime, actor, checkpoint_workspace=True)
    monkeypatch.setattr(runtime.database.answers, "snapshots", SimpleNamespace(
        capture=AsyncMock(return_value="im-login-checkpoint"),
    ))
    await runtime.database.answers.save_computer(turn_id, REFERENCE, product=False)
    monkeypatch.setattr("moyai.computer_recovery.live_sandbox", AsyncMock(return_value=False))
    restored = AsyncMock(return_value=SimpleNamespace(
        object_id=REPLACEMENT["id"], poll=SimpleNamespace(aio=AsyncMock(return_value=None)),
    ))
    monkeypatch.setattr("moyai.computer_recovery.restored_sandbox", restored)
    guest = AsyncMock(return_value={"available": True})
    monkeypatch.setattr("moyai.computer_recovery.guest_request", guest)
    return session, turn_id, restored, guest


async def test_visible_desktop_maintenance_retries_and_stops_with_its_stream(monkeypatch):
    from moyai.computer_stream import keep_desktop_alive

    monkeypatch.setattr("moyai.computer_stream.DESKTOP_KEEPALIVE_SECONDS", .01)
    refreshed = asyncio.Event()
    process = SimpleNamespace(wait=SimpleNamespace(aio=AsyncMock(return_value=0)))
    attempts = 0
    async def execute(*args, **kwargs):
        nonlocal attempts
        assert args == ("/bin/true",) and kwargs == {"timeout": 10}
        attempts += 1
        if attempts == 1:
            raise TimeoutError("provider details must not be logged")
        refreshed.set()
        return process
    sandbox = SimpleNamespace(exec=SimpleNamespace(aio=execute))
    task = asyncio.create_task(keep_desktop_alive(sandbox))
    await asyncio.wait_for(refreshed.wait(), 1)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert attempts == 2

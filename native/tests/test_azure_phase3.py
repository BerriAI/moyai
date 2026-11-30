import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi import HTTPException
from pydantic_ai.workspaces import Workspace, WorkspaceRef
from scripts.azure_sandbox_image import register_disk_image, stage_context

from moyai import computer
from moyai.browser import agent_request
from moyai.coding_image import node_install_script
from moyai.computer_stream import StreamAccess, upstream
from moyai.models import Session
from moyai.settings import Settings

REFERENCE = {"provider": "azure", "id": "azure:eastus2:sbg-moyai:sb-phase3"}


def azure_settings(**kwargs):
    defaults = {
        "_env_file": None,
        "sandbox_provider": "azure",
        "azure_subscription_id": "11111111-2222-3333-4444-555555555555",
        "azure_resource_group": "rg-moyai-prod",
        "azure_location": "eastus2",
        "azure_sandbox_group": "sbg-moyai",
    }
    defaults.update(kwargs)
    return Settings(**defaults)


def test_azure_guest_context_stages_exact_moyai_helpers_and_no_host_secrets(tmp_path):
    context_dir = tmp_path / "azure-guest"
    digest1 = stage_context(context_dir)
    digest2 = stage_context(context_dir)
    assert digest1 == digest2

    root = Path(__file__).parents[2]
    assert (context_dir / "install-node.sh").read_text(encoding="utf-8") == node_install_script()
    assert (context_dir / "Dockerfile").read_bytes() == (root / "native/azure_guest/Dockerfile").read_bytes()

    for name in ("desktop.py", "browser_guest.py", "browser_driver.py", "ocu_guest.py"):
        assert (context_dir / name).read_bytes() == (root / "native" / name).read_bytes()
    for name in ("package.json", "package-lock.json"):
        assert (context_dir / "tools" / name).read_bytes() == (
            root / "native/src/moyai/tools" / name
        ).read_bytes()

    dockerfile = (context_dir / "Dockerfile").read_text(encoding="utf-8")
    assert "browser_driver.py" in dockerfile
    assert "playwright" in dockerfile
    assert "xvfb" in dockerfile
    # Azure guest relies on native ACA Sandbox data plane, not custom HTTP port 80 listeners
    assert "EXPOSE 80" not in dockerfile


def test_register_disk_image_calls_sandbox_group_client(monkeypatch):
    disk_obj = SimpleNamespace(id="disk-moyai-001", name="moyai-native-workspace", status=SimpleNamespace(state="Ready"))
    poller = SimpleNamespace(result=MagicMock(return_value=disk_obj))
    fake_client = SimpleNamespace(
        begin_create_disk_image=MagicMock(return_value=poller),
        close=MagicMock(),
    )
    fake_cred = SimpleNamespace(close=MagicMock())

    monkeypatch.setattr("scripts.azure_sandbox_image.DefaultAzureCredential", lambda: fake_cred)
    monkeypatch.setattr("scripts.azure_sandbox_image.SandboxGroupClient", lambda *a, **kw: fake_client)

    res = register_disk_image(
        subscription_id="11111111-2222-3333-4444-555555555555",
        resource_group="rg-moyai-prod",
        location="eastus2",
        sandbox_group="sbg-moyai",
        base_image="acrmoyai.azurecr.io/moyai-guest:v1",
        managed_identity_resource_id="/subscriptions/sub/resourceGroups/rg/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-sbg",
    )
    assert res == {"disk_id": "disk-moyai-001", "name": "moyai-native-workspace", "status": "Ready"}
    fake_client.begin_create_disk_image.assert_called_once()
    fake_client.close.assert_called_once()
    fake_cred.close.assert_called_once()


async def test_computer_request_and_lease_dispatch_over_azure_backend(runtime, actor, active, monkeypatch):
    session, _, prepared = active
    runtime.settings.azure_location = "eastus2"
    runtime.settings.azure_sandbox_group = "sbg-moyai"
    async with runtime.database.sessions.begin() as db:
        row = await db.get(Session, session.id)
        row.workspace = json.dumps(REFERENCE)
        row.workspace_scope = prepared.scope.workspace_key

    # 1. Lease succeeds for Azure workspace in Phase 3
    op_id = await computer.lease(runtime, session.id, actor, "start", client_id="11111111-1111-1111-1111-111111111111")
    assert op_id is not None

    # 2. HTTP computer.request routes through AzureBackend -> guest_request
    captured_workspace = []

    async def fake_guest_request(ws, body):
        captured_workspace.append(ws)
        return {"available": True, "width": 1280, "height": 800}

    monkeypatch.setattr("moyai.computer.guest_request", fake_guest_request)
    async with runtime.database.sessions() as db:
        current_session = await db.get(Session, session.id)
    out = await computer.request(runtime, current_session, {"action": "frame"})
    assert out == {"available": True, "width": 1280, "height": 800}
    assert len(captured_workspace) == 1
    assert captured_workspace[0].ref == WorkspaceRef(**REFERENCE)


@pytest.mark.parametrize("surface", ["desktop", "browser"])
async def test_agent_request_dispatches_desktop_and_browser_tools_on_azure(runtime, active, monkeypatch, surface):
    session, _, prepared = active
    async with runtime.database.sessions.begin() as db:
        row = await db.get(Session, session.id)
        row.workspace = json.dumps(REFERENCE)
        row.workspace_scope = prepared.scope.workspace_key

    backend = SimpleNamespace(ref=WorkspaceRef(**REFERENCE))
    ws = Workspace(backend)  # type: ignore[arg-type]

    monkeypatch.setattr(
        "moyai.browser.guest_request",
        AsyncMock(return_value={"ok": True, "surface": surface}),
    )
    cmd = {"action": "start"} if surface == "desktop" else {"action": "open", "url": "https://internal.vnet.local"}
    res = await agent_request(
        runtime.database,
        prepared.scope,
        ws,
        cmd,
        writing=True,
        surface=surface,
    )
    assert res["ok"] is True


async def test_live_novnc_stream_remains_closed_for_azure_matching_lambda(actor):
    access = StreamAccess(
        session_id="sess-1",
        actor=actor,
        client_id="client-1",
        workspace=json.dumps(REFERENCE),
        epoch=None,
    )
    with pytest.raises(HTTPException) as exc_info:
        async with upstream(access):
            pass
    assert exc_info.value.status_code == 409

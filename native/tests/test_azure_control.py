from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from azure.containerapps.sandbox import Sandbox
from azure.core.exceptions import HttpResponseError, ResourceNotFoundError
from pydantic_ai.workspaces import WorkspaceRef, WorkspaceUnavailableError

from moyai.azure_control import LAUNCH_LABEL, AzureControl, AzureVM
from moyai.lambda_workspace import WorkspaceProviders
from moyai.settings import Settings


def azure_settings(**kwargs):
    defaults = {
        "_env_file": None,
        "sandbox_provider": "azure",
        "azure_subscription_id": "11111111-2222-3333-4444-555555555555",
        "azure_resource_group": "rg-moyai-prod",
        "azure_location": "eastus2",
        "azure_sandbox_group": "sbg-moyai",
        "gateway_url": "https://litellm.internal.example",
        "gateway_key": "sk-test",
    }
    defaults.update(kwargs)
    return Settings(**defaults)


def test_validate_azure_workspace_accepts_valid_settings():
    configured = azure_settings(
        azure_sandbox_endpoint="https://eastus2.management.azuredevcompute.io",
        azure_client_id="aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    )
    configured.validate_worker()


@pytest.mark.parametrize("overrides,match", [
    ({"azure_subscription_id": ""}, "AZURE_SUBSCRIPTION_ID"),
    ({"azure_subscription_id": "not-a-uuid"}, "valid UUID"),
    ({"azure_client_id": "bad-client-id"}, "AZURE_CLIENT_ID"),
    ({"azure_location": "East US 2!"}, "AZURE_LOCATION"),
    ({"azure_sandbox_group": "INVALID_UPPER"}, "AZURE_SANDBOX_GROUP"),
    ({"azure_sandbox_endpoint": "http://insecure.example"}, "AZURE_SANDBOX_ENDPOINT"),
    ({"azure_sandbox_endpoint": "https://user:pass@example.com"}, "AZURE_SANDBOX_ENDPOINT"),
    ({"azure_sandbox_endpoint": "https://example.com/subpath"}, "AZURE_SANDBOX_ENDPOINT"),
    ({"azure_sandbox_disk": "", "azure_sandbox_disk_id": ""}, "AZURE_SANDBOX_DISK"),
])
def test_validate_azure_workspace_rejects_invalid_settings(overrides, match):
    configured = azure_settings(**overrides)
    with pytest.raises(ValueError, match=match):
        configured.validate_worker()


@pytest.mark.parametrize("identity", [
    "lambda:eastus2:sbg-moyai:sb-1",
    "azure:westus2:sbg-moyai:sb-1",
    "azure:eastus2:other-group:sb-1",
    "azure:eastus2:sbg-moyai:",
    "azure:only-two",
])
async def test_get_rejects_cross_group_or_malformed_identity(identity):
    control = AzureControl(azure_settings())
    control.get_sandbox = AsyncMock()
    with pytest.raises(ValueError):
        await control.get(identity)
    control.get_sandbox.assert_not_awaited()


@pytest.mark.parametrize("default,reference,expected", [
    ("azure", WorkspaceRef(provider="modal", id="sb-existing"), "modal"),
    ("azure", WorkspaceRef(provider="lambda", id="lambda:us-east-1:vm-1"), "lambda"),
    ("modal", WorkspaceRef(provider="azure", id="azure:eastus2:sbg-moyai:sb-1"), "azure"),
    ("azure", None, "azure"),
])
def test_workspace_providers_routes_azure_without_switching_stored_refs(default, reference, expected):
    modal = SimpleNamespace(get_workspace=lambda ctx, ref: "modal")
    providers = WorkspaceProviders(azure_settings(sandbox_provider=default), modal)
    providers.lambda_sandbox = SimpleNamespace(get_workspace=lambda ctx, ref: "lambda")
    providers.azure_sandbox = SimpleNamespace(get_workspace=lambda ctx, ref: "azure")
    assert providers.get_workspace(SimpleNamespace(), ref=reference) == expected


async def test_create_reuses_existing_live_sandbox_by_launch_label(monkeypatch):
    control = AzureControl(azure_settings())
    existing = Sandbox(id="sb-reused", state="Running")
    control.list_by_launch_key = AsyncMock(return_value=[
        Sandbox(id="sb-stopped", state="Stopped"),
        existing,
    ])
    monkeypatch.setattr(AzureVM, "running", AsyncMock())
    seen = []
    vm = await control.create("native:scope:run-1", created=seen.append)
    assert vm.id == "azure:eastus2:sbg-moyai:sb-reused"
    assert len(seen) == 1 and seen[0].id == vm.id


async def test_create_launches_microvm_with_memory_autosuspend_and_vnet(monkeypatch):
    configured = azure_settings(
        computer_idle_timeout=900,
        azure_sandbox_disk_id="disk-custom-123",
        azure_sandbox_vnet_connection="vnet-corp",
    )
    control = AzureControl(configured)
    control.list_by_launch_key = AsyncMock(return_value=[])

    poller = SimpleNamespace(result=AsyncMock(return_value=Sandbox(id="sb-new", state="Running")))
    group_client = SimpleNamespace(
        begin_create_sandbox=AsyncMock(return_value=poller),
        close=AsyncMock(),
    )
    cred = SimpleNamespace(close=AsyncMock())
    control._credential = lambda: cred
    control._group_client = lambda c: group_client
    monkeypatch.setattr(AzureVM, "running", AsyncMock())
    monkeypatch.setattr(AzureVM, "mkdir", AsyncMock())

    vm = await control.create("session:turn-1")
    assert vm.id == "azure:eastus2:sbg-moyai:sb-new"
    kwargs = group_client.begin_create_sandbox.await_args.kwargs
    assert kwargs["disk_id"] == "disk-custom-123"
    assert kwargs["disk"] is None
    assert kwargs["auto_suspend_seconds"] == 900
    assert kwargs["auto_suspend_mode"] == "Memory"
    assert kwargs["customer_vnet_connection_name"] == "vnet-corp"
    assert LAUNCH_LABEL in kwargs["labels"]


@pytest.mark.parametrize("conflict", [False, True])
async def test_suspended_sandbox_resumes_same_instance(monkeypatch, conflict):
    control = AzureControl(azure_settings())
    states = iter(["Suspended", "Resuming", "Running"])
    control.get_sandbox = AsyncMock(side_effect=lambda sid: Sandbox(id=sid, state=next(states)))
    monkeypatch.setattr("moyai.azure_control.asyncio.sleep", AsyncMock())

    vm = AzureVM(control, Sandbox(id="sb-live", state="Suspended"))
    if conflict:
        vm._with_sandbox_client = AsyncMock(side_effect=RuntimeError("Azure begin_resume failed: HTTP_409"))
    else:
        vm._with_sandbox_client = AsyncMock(return_value=None)

    await vm.running()
    assert vm.id == "azure:eastus2:sbg-moyai:sb-live"
    vm._with_sandbox_client.assert_awaited_once()


@pytest.mark.parametrize("state", ["Stopped", "Deleting"])
async def test_terminal_sandbox_raises_unavailable_without_recreating(state):
    control = AzureControl(azure_settings())
    control.get_sandbox = AsyncMock(return_value=Sandbox(id="sb-dead", state=state))
    vm = AzureVM(control, Sandbox(id="sb-dead", state=state))
    with pytest.raises(WorkspaceUnavailableError):
        await vm.running()


async def test_404_translates_to_workspace_unavailable_and_403_preserves_code():
    control = AzureControl(azure_settings())
    cred = SimpleNamespace(close=AsyncMock())
    not_found = ResourceNotFoundError(message="missing")
    forbidden = HttpResponseError(message="sensitive details")
    forbidden.status_code = 403
    forbidden.error = MagicMock(code="AuthorizationFailed")

    group_client = SimpleNamespace(
        get_sandbox=AsyncMock(side_effect=[not_found, forbidden]),
        close=AsyncMock(),
    )
    control._credential = lambda: cred
    control._group_client = lambda c: group_client

    with pytest.raises(WorkspaceUnavailableError):
        await control.get_sandbox("sb-missing")

    with pytest.raises(RuntimeError, match="AuthorizationFailed") as exc_info:
        await control.get_sandbox("sb-forbidden")
    assert "sensitive details" not in str(exc_info.value)


async def test_vm_locks_are_shared_per_canonical_id():
    control = AzureControl(azure_settings())
    first = AzureVM(control, Sandbox(id="sb-shared", state="Running"))
    second = AzureVM(control, Sandbox(id="sb-shared", state="Running"))
    assert first.lock is second.lock

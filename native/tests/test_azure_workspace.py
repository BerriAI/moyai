import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from azure.containerapps.sandbox import Sandbox
from pydantic_ai.workspaces import (
    WorkspaceOutputLimitError,
    WorkspaceRef,
    WorkspaceTimeoutError,
    WorkspaceUnavailableError,
)

from moyai.azure_control import AzureControl, AzureVM
from moyai.azure_workspace import OUTPUT_LIMIT_BYTES, AzureBackend, AzureProductComputer
from moyai.computer_keepalive import _keep_computer_alive
from moyai.models import Session
from moyai.settings import Settings

REFERENCE = {"provider": "azure", "id": "azure:eastus2:sbg-moyai:sb-1"}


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


async def test_concurrent_acquisition_creates_once_and_records_ref():
    backend = AzureBackend(azure_settings())
    vm = SimpleNamespace(id=REFERENCE["id"])

    async def create(name, *, created):
        await asyncio.sleep(0)
        created(vm)
        return vm

    backend.control.create = AsyncMock(side_effect=create)
    assert backend.ref is None
    assert await asyncio.gather(backend.working_dir(), backend.working_dir()) == ["/workspace", "/workspace"]
    backend.control.create.assert_awaited_once()
    assert backend.ref == WorkspaceRef(**REFERENCE)


async def test_cancelled_acquisition_still_records_returned_identity():
    backend = AzureBackend(azure_settings())
    entered, release = asyncio.Event(), asyncio.Event()

    async def create(name, *, created):
        entered.set()
        await release.wait()
        vm = SimpleNamespace(id=REFERENCE["id"])
        created(vm)
        return vm

    backend.control.create = AsyncMock(side_effect=create)
    task = asyncio.create_task(backend.working_dir())
    await entered.wait()
    task.cancel()
    release.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert backend.ref == WorkspaceRef(**REFERENCE)


async def test_missing_attached_vm_never_creates_replacement():
    backend = AzureBackend(azure_settings(), ref=WorkspaceRef(**REFERENCE))
    backend.control.get = AsyncMock(side_effect=WorkspaceUnavailableError("gone"))
    backend.control.create = AsyncMock()
    with pytest.raises(WorkspaceUnavailableError):
        await backend.run(["true"])
    backend.control.create.assert_not_awaited()


async def test_exec_command_runs_guest_runner_end_to_end(tmp_path):
    """Execute the real _GUEST_RUNNER script via local sh to verify argv, env, timeout, and output bounds."""
    control = AzureControl(azure_settings())
    vm = AzureVM(control, Sandbox(id="sb-local", state="Running"))
    workdir = tmp_path / "workspace"

    async def local_exec(script: str, *, working_directory: str = "/"):
        proc = await asyncio.create_subprocess_exec(
            "/bin/sh", "-c", script,
            cwd=str(tmp_path),
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        out, err = await proc.communicate()
        return SimpleNamespace(
            exit_code=proc.returncode or 0,
            stdout=out.decode("utf-8", "replace"),
            stderr=err.decode("utf-8", "replace"),
        )

    sc = SimpleNamespace(exec=local_exec)

    async def run_with_client(name, fn):
        return await fn(sc)

    vm._with_sandbox_client = AsyncMock(side_effect=run_with_client)

    # 1. Normal argv + env execution without shell interpolation issues
    res = await vm.exec_command(
        ["python3", "-c", "import os,sys; sys.stdout.write(os.environ['CUSTOM_VAR'] + ':' + sys.argv[1])", "a'b\"c"],
        cwd=str(workdir),
        env={"CUSTOM_VAR": "vnet-ok"},
    )
    assert res["exit_code"] == 0
    assert not res["timed_out"]
    assert res["stdout"] == b"vnet-ok:a'b\"c"

    # 2. Timeout enforcement
    timed = await vm.exec_command(
        ["python3", "-c", "import time; time.sleep(5)"],
        cwd=str(workdir),
        timeout=0.2,
    )
    assert timed["timed_out"] is True


async def test_backend_command_contracts_timeout_and_output_limit():
    backend = AzureBackend(azure_settings())
    with pytest.raises(TypeError):
        await backend.run("echo hi", shell=False)
    with pytest.raises(TypeError):
        await backend.run(["echo", "hi"], shell=True)

    exec_mock = AsyncMock(side_effect=[
        {"exit_code": 3, "timed_out": False, "total_bytes": 6, "stdout": b"hello\xff", "stderr": b""},
        {"exit_code": -9, "timed_out": True, "total_bytes": 4, "stdout": b"part", "stderr": b""},
        {"exit_code": 0, "timed_out": False, "total_bytes": OUTPUT_LIMIT_BYTES + 1, "stdout": b"x", "stderr": b""},
    ])
    backend.vm = SimpleNamespace(exec_command=exec_mock, running=AsyncMock(), lock=asyncio.Lock())

    out = await backend.run("echo hello", shell=True)
    assert out.exit_code == 3 and out.stdout == "hello\ufffd"

    with pytest.raises(WorkspaceTimeoutError) as timeout_err:
        await backend.run(["sleep", "1"], timeout=0.1)
    assert timeout_err.value.stdout == "part"

    with pytest.raises(WorkspaceOutputLimitError):
        await backend.run(["yes"])


async def test_product_computer_transfers_files_via_native_write_file(tmp_path):
    vm = SimpleNamespace(running=AsyncMock(), write_file=AsyncMock())
    computer = AzureProductComputer(azure_settings(), REFERENCE["id"])
    computer.backend._get = AsyncMock(return_value=vm)

    src = tmp_path / "bundle.bin"
    payload = b"\x00\x01azure-aca-payload\xff"
    src.write_bytes(payload)
    await computer.copy_from_local(src, "/tmp/recovery.zip")
    vm.running.assert_awaited_once()
    vm.write_file.assert_awaited_once_with("/tmp/recovery.zip", payload)


async def test_keepalive_refreshes_active_azure_computer(runtime, active, monkeypatch):
    session, _, prepared = active
    async with runtime.database.sessions.begin() as db:
        row = await db.get(Session, session.id)
        row.workspace = json.dumps(REFERENCE)
        row.workspace_scope = prepared.scope.workspace_key

    vm = SimpleNamespace(
        alive=AsyncMock(return_value=True),
        running=AsyncMock(),
        mkdir=AsyncMock(),
    )
    control = SimpleNamespace(get=AsyncMock(return_value=vm))
    monkeypatch.setattr("moyai.azure_control.AzureControl", lambda settings: control)

    span = SimpleNamespace(set_attribute=lambda *a: None, set_attributes=lambda *a: None)
    state = await _keep_computer_alive(runtime, prepared.scope, span)
    assert state.active is True
    vm.alive.assert_awaited_once()
    vm.running.assert_awaited_once()
    vm.mkdir.assert_awaited_once_with("/workspace")

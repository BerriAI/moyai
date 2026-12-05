import asyncio
import base64
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from pydantic_ai.workspaces import (
    CommandResult,
    WorkspaceRef,
    WorkspaceTimeoutError,
    WorkspaceUnavailableError,
)

from moyai.lambda_workspace import LambdaBackend, LambdaProductComputer
from moyai.settings import Settings

REFERENCE = {"provider": "lambda", "id": "lambda:us-east-1:microvm-original"}


def backend():
    return LambdaBackend(Settings(_env_file=None))


@pytest.mark.parametrize("method", ["write_bytes", "copy_from_local"])
async def test_product_binary_transfers_respect_linux_arguments_and_truncate(tmp_path, method):
    async def execute(command, **kwargs):
        assert max(len(arg.encode()) for arg in command) < 128 * 1024
        process = await asyncio.create_subprocess_exec(
            *command, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        )
        stdout, stderr = await process.communicate()
        return CommandResult(exit_code=process.returncode, stdout=stdout.decode(), stderr=stderr.decode())

    computer = LambdaProductComputer(Settings(_env_file=None), REFERENCE["id"])
    computer.backend = SimpleNamespace(run=execute)
    source, target = tmp_path / "source", tmp_path / "nested" / "quote's binary"
    data = bytes(range(256)) * 1536
    for value in (data, b"short", b""):
        if method == "write_bytes":
            await computer.write_bytes(value, str(target))
        else:
            source.write_bytes(value)
            await computer.copy_from_local(source, str(target))
        assert target.read_bytes() == value


async def test_concurrent_acquisition_creates_once_and_preserves_identity():
    value = backend()
    vm = SimpleNamespace(id=REFERENCE["id"])
    async def create(name, *, created):
        await asyncio.sleep(0)
        created(vm)
        return vm
    value.control.create = AsyncMock(side_effect=create)
    assert value.ref is None
    assert await asyncio.gather(value.working_dir(), value.working_dir()) == ["/workspace", "/workspace"]
    value.control.create.assert_awaited_once()
    assert value.ref == WorkspaceRef(**REFERENCE)


async def test_cancelled_acquisition_still_records_returned_identity():
    value = backend()
    entered, release = asyncio.Event(), asyncio.Event()
    async def create(name, *, created):
        entered.set()
        await release.wait()
        vm = SimpleNamespace(id=REFERENCE["id"])
        created(vm)
        return vm
    value.control.create = AsyncMock(side_effect=create)
    task = asyncio.create_task(value.working_dir())
    await entered.wait()
    task.cancel()
    release.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert value.ref.id == REFERENCE["id"]


async def test_missing_attached_vm_never_creates_another():
    value = LambdaBackend(Settings(_env_file=None), ref=WorkspaceRef(**REFERENCE))
    value.control.get = AsyncMock(side_effect=WorkspaceUnavailableError("gone"))
    value.control.create = AsyncMock()
    with pytest.raises(WorkspaceUnavailableError):
        await value.run(["true"])
    value.control.create.assert_not_awaited()


@pytest.mark.parametrize("timed_out", [False, True])
async def test_command_exit_and_partial_output(timed_out):
    value = backend()
    result = {"state": "done", "exit_code": 7, "timed_out": timed_out,
              "stdout": base64.b64encode(b"result\xff").decode(), "stderr": ""}
    request = AsyncMock(side_effect=[{}, result, {}] if timed_out else [{}, result])
    value.vm = SimpleNamespace(request=request, running=AsyncMock(), lock=asyncio.Lock())
    if timed_out:
        with pytest.raises(WorkspaceTimeoutError) as error:
            await value.run(["false"], timeout=.1)
        assert error.value.stdout == "result\ufffd"
    else:
        output = await value.run(["false"])
        assert output.exit_code == 7 and output.stdout == "result\ufffd"

"""Pydantic workspace capability for Azure Container Apps Sandboxes."""
from __future__ import annotations

import asyncio
import logging
from collections.abc import Mapping
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from uuid import uuid4

from pydantic_ai import RunContext
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.workspaces import (
    CommandResult,
    WorkspaceBackend,
    WorkspaceCommand,
    WorkspaceOutputLimitError,
    WorkspaceRef,
    WorkspaceTimeoutError,
    WorkspaceUnavailableError,
)
from pydantic_ai.workspaces.protocol import validate_timeout

from .azure_control import AzureControl, AzureVM
from .contracts import RunScope
from .settings import Settings

logger = logging.getLogger(__name__)
OUTPUT_LIMIT_BYTES = 32 * 1024 * 1024


class AzureSandbox(AbstractCapability[RunScope]):
    def __init__(self, settings: Settings):
        self.settings = settings

    def get_workspace(self, ctx: RunContext[RunScope], *, ref: WorkspaceRef | None) -> WorkspaceBackend | None:
        if ref is not None and ref.provider != "azure":
            return None
        return AzureBackend(self.settings, ref=ref, name=f"native:{ctx.deps.workspace_key}:{ctx.run_id}")

    async def destroy(self, ref: WorkspaceRef) -> None:
        if ref.provider != "azure":
            raise ValueError("Expected an Azure workspace")
        try:
            await (await AzureControl(self.settings).get(ref.id)).terminate()
        except WorkspaceUnavailableError:
            pass


class AzureProductComputer:
    """Product file-import and Git preparation adapter over the native Azure backend."""
    provider = "azure"

    def __init__(self, settings: Settings, identity: str):
        self.object_id = identity
        self.backend = AzureBackend(settings, ref=WorkspaceRef(provider="azure", id=identity))
        self.exec = SimpleNamespace(aio=self.execute)
        self.filesystem = SimpleNamespace(
            write_bytes=SimpleNamespace(aio=self.write_bytes),
            copy_from_local=SimpleNamespace(aio=self.copy_from_local),
        )

    async def execute(self, *command: str, timeout: float | None = None) -> Any:
        result = await self.backend.run(command, timeout=timeout)

        async def wait() -> int:
            return result.exit_code

        async def stdout() -> str:
            return result.stdout

        async def stderr() -> str:
            return result.stderr

        return SimpleNamespace(
            returncode=result.exit_code,
            wait=SimpleNamespace(aio=wait),
            stdout=SimpleNamespace(read=SimpleNamespace(aio=stdout)),
            stderr=SimpleNamespace(read=SimpleNamespace(aio=stderr)),
        )

    async def write_bytes(self, raw: bytes, path: str) -> None:
        vm = await self.backend._get()
        await vm.running()
        await vm.write_file(path, raw)

    async def copy_from_local(self, source: Path, destination: str) -> None:
        raw = await asyncio.to_thread(source.read_bytes)
        await self.write_bytes(raw, destination)


class AzureBackend:
    """Commands supply the SDK's built-in filesystem fallback on the same microVM."""
    def __init__(self, settings: Settings, *, ref: WorkspaceRef | None = None, name: str | None = None):
        if ref is not None and ref.provider != "azure":
            raise ValueError("Expected an Azure workspace")
        self.control = AzureControl(settings)
        self._ref = ref
        self.name = name or "native:" + uuid4().hex
        self.vm: AzureVM | None = None
        self.lock = asyncio.Lock()

    @property
    def ref(self) -> WorkspaceRef | None:
        return self._ref

    async def _get(self) -> AzureVM:
        async with self.lock:
            if self.vm is not None:
                return self.vm
            if self._ref is not None:
                self.vm = await self.control.get(self._ref.id)
                await self.vm.running()
                return self.vm

            def created(vm: AzureVM) -> None:
                self._ref = WorkspaceRef(provider="azure", id=vm.id)

            task = asyncio.create_task(self.control.create(self.name, created=created))
            try:
                self.vm = await asyncio.shield(task)
            except asyncio.CancelledError:
                # Finish recording the ref even when cancellation races sandbox creation.
                try:
                    self.vm = await task
                finally:
                    raise
            assert self.vm is not None
            return self.vm

    async def working_dir(self) -> str:
        await self._get()
        return "/workspace"

    async def run(
        self,
        command: WorkspaceCommand,
        *,
        shell: bool = False,
        env: Mapping[str, str] | None = None,
        timeout: float | None = None,
    ) -> CommandResult:
        validate_timeout(timeout)
        if isinstance(command, str):
            if not shell:
                raise TypeError("String commands require shell=True")
            argv = ["/bin/sh", "-c", command]
        else:
            if shell:
                raise TypeError("Argument sequences require shell=False")
            argv = list(command)
            if not argv or any(not isinstance(arg, str) for arg in argv):
                raise ValueError("Command must be a nonempty string sequence")
        vm = await self._get()
        async with vm.lock:
            # Wake a suspended microVM before submitting a command so mutations are never replayed.
            await vm.running()
            result = await vm.exec_command(
                argv,
                cwd="/workspace",
                env=env,
                timeout=timeout,
                max_output_bytes=OUTPUT_LIMIT_BYTES,
            )
            text = {
                "stdout": result["stdout"].decode("utf-8", "replace"),
                "stderr": result["stderr"].decode("utf-8", "replace"),
            }
            if result["total_bytes"] > OUTPUT_LIMIT_BYTES:
                raise WorkspaceOutputLimitError(
                    "Command output exceeds 32 MiB",
                    limit=OUTPUT_LIMIT_BYTES,
                    **text,
                )
            if result["timed_out"]:
                raise WorkspaceTimeoutError("Azure sandbox command timed out", **text)
            return CommandResult(exit_code=result["exit_code"], **text)

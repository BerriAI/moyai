"""Trusted Azure Container Apps Sandboxes control plane and guest transport.

Entra ID credentials remain strictly on the trusted host via DefaultAzureCredential;
no cloud or model tokens ever enter the hardware-isolated microVM guest.
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import logging
import shlex
import time
from collections.abc import Callable, Mapping
from typing import Any
from uuid import uuid4
from weakref import WeakValueDictionary

from azure.containerapps.sandbox import Sandbox, endpoint_for_region
from azure.containerapps.sandbox.aio import SandboxClient, SandboxGroupClient
from azure.core.exceptions import HttpResponseError, ResourceExistsError, ResourceNotFoundError
from azure.identity.aio import DefaultAzureCredential
from pydantic_ai.workspaces import WorkspaceUnavailableError

from .settings import Settings

logger = logging.getLogger(__name__)
LAUNCH_LABEL = "moyai-launch"
TERMINAL_STATES = {"Stopped", "Deleting"}
LOCKS: WeakValueDictionary[str, asyncio.Lock] = WeakValueDictionary()

# Bounded guest runner: decodes argv/env from base64, enforces timeout without
# shell injection, caps stdout/stderr at 32 MiB + 1 byte so the host can detect
# WorkspaceOutputLimitError, and emits a compact JSON envelope on stdout.
_GUEST_RUNNER = (
    "import base64,json,os,pathlib,subprocess,sys\n"
    "req=json.loads(base64.b64decode(sys.argv[1]).decode())\n"
    "cwd=pathlib.Path(req['cwd']); cwd.mkdir(parents=True,exist_ok=True)\n"
    "env=dict(os.environ); env.update(req.get('env') or {})\n"
    "cap=req['cap']; timed_out=False\n"
    "p=subprocess.Popen(req['argv'],cwd=str(cwd),env=env,stdin=subprocess.DEVNULL,"
    "stdout=subprocess.PIPE,stderr=subprocess.PIPE)\n"
    "try:\n"
    "    out,err=p.communicate(timeout=req.get('timeout'))\n"
    "    code=p.returncode\n"
    "except subprocess.TimeoutExpired:\n"
    "    timed_out=True; p.kill(); out,err=p.communicate(); code=-9\n"
    "total=len(out)+len(err)\n"
    "if total>cap:\n"
    "    out=out[:cap]; err=err[:max(0,cap-len(out))]\n"
    "sys.stdout.write(json.dumps({"
    "'exit_code':int(code),'timed_out':timed_out,'total_bytes':total,"
    "'stdout':base64.b64encode(out).decode(),"
    "'stderr':base64.b64encode(err).decode()}))\n"
)


def parse_azure_identity(settings: Settings, identity: str) -> str:
    parts = identity.split(":")
    if len(parts) != 4:
        raise ValueError("Invalid Azure workspace identity")
    kind, location, group, sandbox_id = parts
    if (
        kind != "azure"
        or location != settings.azure_location
        or group != settings.azure_sandbox_group
        or not sandbox_id
    ):
        raise ValueError("Workspace belongs to another Azure sandbox group")
    return sandbox_id


def parse_azure_snapshot(settings: Settings, checkpoint: str) -> str:
    parts = checkpoint.split(":")
    if len(parts) != 5:
        raise ValueError("Invalid Azure snapshot identity")
    kind, tag, location, group, snapshot_id = parts
    if (
        kind != "azure"
        or tag != "snapshot"
        or location != settings.azure_location
        or group != settings.azure_sandbox_group
        or not snapshot_id
    ):
        raise ValueError("Checkpoint belongs to another Azure sandbox group")
    return snapshot_id


class AzureControl:
    def __init__(self, settings: Settings):
        self.settings = settings

    def endpoint(self) -> str:
        if self.settings.azure_sandbox_endpoint:
            return self.settings.azure_sandbox_endpoint.rstrip("/")
        return endpoint_for_region(self.settings.azure_location)

    def _credential(self) -> DefaultAzureCredential:
        kwargs: dict[str, Any] = {}
        if self.settings.azure_client_id:
            kwargs["managed_identity_client_id"] = self.settings.azure_client_id
        return DefaultAzureCredential(**kwargs)

    def _group_client(self, credential: DefaultAzureCredential) -> SandboxGroupClient:
        return SandboxGroupClient(
            self.endpoint(),
            credential,
            subscription_id=self.settings.azure_subscription_id,
            resource_group=self.settings.azure_resource_group,
            sandbox_group=self.settings.azure_sandbox_group,
        )

    @staticmethod
    def _translate_error(method: str, error: HttpResponseError) -> BaseException:
        if isinstance(error, ResourceNotFoundError) or error.status_code == 404:
            return WorkspaceUnavailableError("Azure sandbox resource is missing")
        code = getattr(error, "error", None)
        label = getattr(code, "code", None) or f"HTTP_{error.status_code or 'unknown'}"
        # Never persist Azure response bodies or headers in Temporal history.
        return RuntimeError(f"Azure {method} failed: {label}")

    async def get_sandbox(self, sandbox_id: str) -> Sandbox:
        credential = self._credential()
        client = self._group_client(credential)
        try:
            return await client.get_sandbox(sandbox_id)
        except HttpResponseError as error:
            raise self._translate_error("get_sandbox", error) from None
        finally:
            await client.close()
            await credential.close()

    async def list_by_launch_key(self, launch_key: str) -> list[Sandbox]:
        credential = self._credential()
        client = self._group_client(credential)
        try:
            found: list[Sandbox] = []
            async for item in client.list_sandboxes(labels={LAUNCH_LABEL: launch_key}):
                found.append(item)
            return found
        except HttpResponseError as error:
            raise self._translate_error("list_sandboxes", error) from None
        finally:
            await client.close()
            await credential.close()

    async def check_connectivity(self) -> None:
        credential = self._credential()
        client = self._group_client(credential)
        try:
            if self.settings.azure_sandbox_disk_id:
                disk = await client.get_disk_image(self.settings.azure_sandbox_disk_id)
                if getattr(disk, "status", None) and getattr(disk.status, "state", "Ready") not in {"Succeeded", "Ready"}:
                    raise ValueError("The configured Azure sandbox disk image is not ready.")
            else:
                await client.get_public_disk_image(self.settings.azure_sandbox_disk)
        except HttpResponseError as error:
            raise self._translate_error("check_connectivity", error) from None
        finally:
            await client.close()
            await credential.close()

    async def get(self, identity: str) -> AzureVM:
        sandbox_id = parse_azure_identity(self.settings, identity)
        sandbox = await self.get_sandbox(sandbox_id)
        return AzureVM(self, sandbox)

    async def verify_snapshot(self, snapshot_id: str) -> None:
        credential = self._credential()
        client = self._group_client(credential)
        try:
            snap = await client.get_snapshot(snapshot_id)
            if not snap.id or (snap.status and snap.status not in {"Succeeded", "Ready", "Available"}):
                raise ValueError(f"Azure sandbox snapshot is not ready: {snap.status}")
        except HttpResponseError as error:
            raise self._translate_error("get_snapshot", error) from None
        finally:
            await client.close()
            await credential.close()

    async def create(
        self,
        name: str,
        *,
        checkpoint: str | None = None,
        created: Callable[[AzureVM], None] | None = None,
    ) -> AzureVM:
        """Launch label lookup resolves lost create replies across Temporal workers."""
        started = time.perf_counter()
        snapshot_id: str | None = None
        if checkpoint:
            snapshot_id = parse_azure_snapshot(self.settings, checkpoint)
            await self.verify_snapshot(snapshot_id)
        launch_key = hashlib.sha256(
            f"{name}:{snapshot_id or ''}".encode() if snapshot_id else name.encode()
        ).hexdigest()[:32]
        existing = [
            sb for sb in await self.list_by_launch_key(launch_key)
            if sb.id and sb.state not in TERMINAL_STATES
        ]
        if existing:
            vm = AzureVM(self, existing[0])
            if created:
                created(vm)
            await vm.running()
            return vm

        kwargs: dict[str, Any] = {
            "cpu": self.settings.azure_sandbox_cpu,
            "memory": self.settings.azure_sandbox_memory,
            "auto_suspend_seconds": min(self.settings.computer_idle_timeout, 28800),
            "auto_suspend_mode": "Memory",
            "labels": {LAUNCH_LABEL: launch_key},
        }
        if snapshot_id:
            kwargs["snapshot_id"] = snapshot_id
            kwargs["disk"] = None
        elif self.settings.azure_sandbox_disk_id:
            kwargs["disk_id"] = self.settings.azure_sandbox_disk_id
            kwargs["disk"] = None
        else:
            kwargs["disk"] = self.settings.azure_sandbox_disk
        if self.settings.azure_sandbox_vnet_connection:
            kwargs["customer_vnet_connection_name"] = self.settings.azure_sandbox_vnet_connection

        credential = self._credential()
        client = self._group_client(credential)
        try:
            poller = await client.begin_create_sandbox(**kwargs)
            sandbox = await poller.result()
        except HttpResponseError as error:
            raise self._translate_error("begin_create_sandbox", error) from None
        finally:
            await client.close()
            await credential.close()

        vm = AzureVM(self, sandbox)
        if created:
            created(vm)
        await vm.running()
        await vm.mkdir("/workspace")
        logger.info("Azure ACA sandbox setup completed: %s", json.dumps({
            "setup_seconds": time.perf_counter() - started,
            "restored": bool(checkpoint),
        }))
        return vm


class AzureVM:
    def __init__(self, control: AzureControl, sandbox: Sandbox):
        self.control = control
        self.sandbox = sandbox
        self.sandbox_id = sandbox.id
        self.id = (
            f"azure:{control.settings.azure_location}:"
            f"{control.settings.azure_sandbox_group}:{sandbox.id}"
        )
        self.lock = LOCKS.setdefault(self.id, asyncio.Lock())

    async def _with_sandbox_client(self, method_name: str, fn: Callable[[SandboxClient], Any]) -> Any:
        credential = self.control._credential()
        group_client = self.control._group_client(credential)
        sandbox_client = group_client.get_sandbox_client(self.sandbox_id)
        try:
            return await fn(sandbox_client)
        except HttpResponseError as error:
            raise self.control._translate_error(method_name, error) from None
        finally:
            await sandbox_client.close()
            await group_client.close()
            await credential.close()

    async def alive(self) -> bool:
        try:
            self.sandbox = await self.control.get_sandbox(self.sandbox_id)
        except WorkspaceUnavailableError:
            return False
        return self.sandbox.state not in TERMINAL_STATES

    async def running(self) -> None:
        resumed = False
        async with asyncio.timeout(180):
            while True:
                if not await self.alive():
                    raise WorkspaceUnavailableError("Azure sandbox workspace terminated")
                state = self.sandbox.state
                if state == "Running":
                    return
                if state == "Suspended" and not resumed:
                    try:
                        await self._with_sandbox_client(
                            "begin_resume",
                            lambda sc: _await_poller(sc.begin_resume()),
                        )
                    except RuntimeError as error:
                        if not any(tag in str(error) for tag in ("Conflict", "HTTP_409")):
                            raise
                    resumed = True
                elif state not in {"Creating", "Resuming", "Stopping", "Suspended"}:
                    raise RuntimeError(f"Unexpected Azure sandbox state: {state}")
                await asyncio.sleep(1)

    async def terminate(self) -> None:
        credential = self.control._credential()
        group_client = self.control._group_client(credential)
        try:
            poller = await group_client.begin_delete_sandbox(self.sandbox_id)
            await poller.result()
        except HttpResponseError as error:
            if isinstance(error, ResourceNotFoundError) or error.status_code == 404:
                return
            raise self.control._translate_error("begin_delete_sandbox", error) from None
        finally:
            await group_client.close()
            await credential.close()

    async def mkdir(self, path: str) -> None:
        await self._with_sandbox_client("mkdir", lambda sc: sc.mkdir(path))

    async def write_file(self, path: str, content: bytes) -> None:
        await self._with_sandbox_client(
            "write_file",
            lambda sc: sc.write_file(path, content, create_dirs=True),
        )

    async def read_file(self, path: str) -> bytes:
        return await self._with_sandbox_client("read_file", lambda sc: sc.read_file(path))

    async def exec_command(
        self,
        argv: list[str],
        *,
        cwd: str = "/workspace",
        env: Mapping[str, str] | None = None,
        timeout: float | None = None,
        max_output_bytes: int = 32 * 1024 * 1024,
    ) -> dict[str, Any]:
        payload = base64.b64encode(json.dumps({
            "argv": argv,
            "cwd": cwd,
            "env": dict(env or {}),
            "timeout": timeout,
            "cap": max_output_bytes,
        }).encode()).decode()
        # Execute via python3 (or python fallback) without interpolating user arguments into shell syntax.
        script = (
            f"(command -v python3 >/dev/null 2>&1 && exec python3 -I -c {shlex.quote(_GUEST_RUNNER)} {shlex.quote(payload)}) || "
            f"exec python -I -c {shlex.quote(_GUEST_RUNNER)} {shlex.quote(payload)}"
        )
        wait_window = (timeout + 30) if timeout is not None else None

        async def _call(sc: SandboxClient) -> Any:
            if wait_window is not None:
                async with asyncio.timeout(wait_window):
                    return await sc.exec(script, working_directory="/")
            return await sc.exec(script, working_directory="/")

        try:
            raw = await self._with_sandbox_client("exec", _call)
        except TimeoutError:
            return {
                "exit_code": -9,
                "timed_out": True,
                "total_bytes": 0,
                "stdout": b"",
                "stderr": b"",
            }
        try:
            envelope = json.loads(raw.stdout)
        except (ValueError, TypeError) as error:
            if not await self.alive():
                raise WorkspaceUnavailableError("Azure sandbox workspace terminated") from None
            raise RuntimeError(
                f"Azure guest command wrapper failed (exit {getattr(raw, 'exit_code', 'unknown')})"
            ) from error
        return {
            "exit_code": int(envelope["exit_code"]),
            "timed_out": bool(envelope.get("timed_out", False)),
            "total_bytes": int(envelope.get("total_bytes", 0)),
            "stdout": base64.b64decode(envelope["stdout"]),
            "stderr": base64.b64decode(envelope["stderr"]),
        }

    async def checkpoint(self) -> tuple[str, dict[str, Any]]:
        """Capture and verify a native ACA Sandbox snapshot."""
        async with self.lock:
            started = time.perf_counter()
            name = "moyai-" + uuid4().hex[:16]

            async def _snap(sc: SandboxClient) -> Any:
                try:
                    poller = await sc.begin_create_snapshot(name=name)
                except ResourceExistsError:
                    return await sc.create_snapshot(name=name + "-retry")
                return await poller.result()

            snap = await self._with_sandbox_client("begin_create_snapshot", _snap)
            if not snap.id:
                raise RuntimeError("Azure sandbox snapshot returned an empty identifier")
            await self.control.verify_snapshot(snap.id)
            elapsed = time.perf_counter() - started
            canonical = (
                f"azure:snapshot:{self.control.settings.azure_location}:"
                f"{self.control.settings.azure_sandbox_group}:{snap.id}"
            )
            logger.info("Azure ACA snapshot completed: %s", json.dumps({"total_seconds": elapsed}))
            return canonical, {"total_seconds": elapsed}


async def _await_poller(poller_coro: Any) -> Any:
    poller = await poller_coro
    return await poller.result()

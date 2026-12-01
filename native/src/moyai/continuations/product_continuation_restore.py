"""Worker-only, bounded transfer into a fresh native Modal workspace.

The old computer is never the native computer. Recovery bytes are verified and
stored as immutable encrypted chunks before old handles can be terminated.
Original artifact/S3 references continue to use their original reader.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import re
import tempfile
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import modal
from app.repository_identity import canonical_repository_url
from pydantic import TypeAdapter
from sqlalchemy import select, text
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.pool import NullPool
from temporalio.client import WorkflowExecutionStatus
from temporalio.service import RPCError, RPCStatusCode

from ..coding_image import with_node
from ..contracts import PreparedTurn, RunScope
from ..models import Session, Turn
from ..postgres import create_engine
from .product_continuation_errors import preparation_blocked
from .product_continuation_guest import MAX_BYTES, MAX_ENTRIES, archive_manifest, digest_file
from .product_continuation_models import (
    ProductContinuation,
    ProductContinuationCapture,
    ProductWorkspaceRestoration,
)
from .product_continuation_workspace import fingerprint

PART_BYTES = 8 * 1024 * 1024
GUEST = Path(__file__).with_name("product_continuation_guest.py")
CLOSED_WORKFLOWS = {
    WorkflowExecutionStatus.COMPLETED, WorkflowExecutionStatus.FAILED, WorkflowExecutionStatus.CANCELED,
    WorkflowExecutionStatus.TERMINATED, WorkflowExecutionStatus.TIMED_OUT,
}


def repository_requested(context: dict[str, Any], plan: dict | None) -> bool:
    if not context.get("repo_url") or context.get("environment_snapshot_id"):
        return False
    # Existing working files remain a usable continuation even when the user
    # does not grant a fresh repository read. Their missing .git is disclosed.
    return plan is None or not any(
        member.get("snapshot_id") or member.get("sandbox_id") or member.get("archive")
        for member in plan.get("members", [])
    )


def runtime_image(base: Any = None):
    """Overlay native runtime resources on a validated *environment* image."""
    from ..agent import PACKAGE_ROOT
    from ..tools import WORKSPACE_TOOLS

    image = base or modal.Image.debian_slim(python_version="3.13")
    image = (
        image.apt_install(
            "git", "ripgrep", "curl", "jq", "util-linux", "python3", "python3-pip",
            "xvfb", "openbox", "xterm", "xdotool", "chromium", "tint2", "x11vnc",
            "x11-xserver-utils", "fonts-dejavu-core",
        )
        .pip_install("uv", "pytest", "pillow==12.3.0", "websockify==0.13.0", "playwright==1.63.0")
    )
    image = with_node(image)
    for tool in WORKSPACE_TOOLS:
        image = tool.install(image)
    return (
        image
        .add_local_dir(PACKAGE_ROOT / "skills", "/opt/moyai/skills", copy=True)
        .add_local_file(PACKAGE_ROOT / "desktop.py", "/opt/moyai/desktop.py", copy=True)
        .add_local_file(PACKAGE_ROOT / "browser_guest.py", "/opt/moyai/browser_guest.py", copy=True)
        .add_local_file(PACKAGE_ROOT / "browser_driver.py", "/opt/moyai/browser_driver.py", copy=True)
        .add_local_file(PACKAGE_ROOT / "ocu_guest.py", "/opt/moyai/ocu_guest.py", copy=True)
        .add_local_file(GUEST, "/opt/moyai/product_restore.py", copy=True)
    )


class ModalRecoveryTransport:
    """Only reviewed Modal APIs; no user-selected URL or credential in a guest."""

    def __init__(self, runtime: Any):
        self.runtime = runtime

    async def export(self, member: dict[str, Any], destination: Path) -> None:
        image_id = member.get("snapshot_id")
        if member.get("sandbox_id"):
            source = await modal.Sandbox.from_id.aio(member["sandbox_id"])
            if await source.poll.aio() is not None:
                raise ValueError("The old computer stopped before its files could be captured.")
            image_id = (await source.snapshot_filesystem.aio(timeout=120)).object_id
        if not image_id:
            raise ValueError("No saved computer image is available.")
        # A filesystem image cannot resume memory/process state. The temporary
        # guest has no network, secrets, mounts, or native connection authority.
        app = await modal.App.lookup.aio(self.runtime.settings.modal_app, create_if_missing=True)
        sandbox = await modal.Sandbox.create.aio(
            "sleep", "600", app=app, image=modal.Image.from_id(image_id),
            block_network=True, timeout=600, idle_timeout=300,
        )
        try:
            from app import legacy_artifacts

            collector = Path(legacy_artifacts.__file__)
            await sandbox.filesystem.write_bytes.aio(GUEST.read_bytes(), "/tmp/moyai-product-restore.py")
            await sandbox.filesystem.write_bytes.aio(collector.read_bytes(), "/tmp/moyai-product-collector.py")
            process = await sandbox.exec.aio(
                "python3", "-I", "/tmp/moyai-product-restore.py", "export",
                "/tmp/moyai-product-collector.py", member.get("working_dir") or "/workspace",
                "/tmp/moyai-product-recovery", timeout=480,
            )
            await process.wait.aio()
            if process.returncode:
                raise ValueError("Old workspace export failed; the original computer remains available.")
            # Inspect bytes again on the trusted worker; guest metadata is not
            # authority for paths, hashes, size limits or source credentials.
            process = await sandbox.exec.aio(
                "head", "-c", str(MAX_BYTES + 1), "--", "/tmp/moyai-product-recovery/result.zip",
                text=False, timeout=180,
            )
            size = 0
            with destination.open("xb") as stream:
                async for chunk in process.stdout:
                    size += len(chunk)
                    if size > MAX_BYTES:
                        raise ValueError("Recovery package exceeds the 2 GiB transfer budget.")
                    stream.write(chunk)
            await process.wait.aio()
            if process.returncode:
                raise ValueError("The old workspace recovery file could not be read.")
        finally:
            await sandbox.terminate.aio()

    async def drain(self, member: dict[str, Any]) -> None:
        # Capture is already committed before this method is called. A lost
        # termination acknowledgement is safe to retry; no old call is replayed.
        for handle in dict.fromkeys(filter(None, (member.get("sandbox_id"), member.get("control_sandbox_id")))):
            try:
                source = await modal.Sandbox.from_id.aio(handle)
                await source.terminate.aio(wait=True)
            except modal.exception.NotFoundError:
                pass

    async def drain_workflow(self, member: dict[str, Any]) -> None:
        """Retire the known old workflow identity; never send it new input."""
        client = await self.runtime.connect()
        handle = client.get_workflow_handle("moyai-session-" + member["id"])
        try:
            description = await handle.describe()
            if description.status == WorkflowExecutionStatus.RUNNING:
                if description.raw_description.pending_activities:
                    raise ValueError("An old activity is still pending; drain it with its original execution owner.")
                await handle.terminate("Explicit idle-session transfer to the native core; source writes are fenced.")
                if (await handle.describe()).status not in CLOSED_WORKFLOWS:
                    raise ValueError("The old execution owner has not drained.")
            elif description.status not in CLOSED_WORKFLOWS:
                raise ValueError("The old execution owner's state is unknown; native work is blocked.")
        except RPCError as error:
            if error.status != RPCStatusCode.NOT_FOUND:
                raise ValueError("The old execution owner could not be verified/drained; native work is blocked.") from None

    async def verify_idle_workflow(self, member: dict[str, Any]) -> None:
        client = await self.runtime.connect()
        try:
            description = await client.get_workflow_handle("moyai-session-" + member["id"]).describe()
            if description.status == WorkflowExecutionStatus.RUNNING and description.raw_description.pending_activities:
                raise ValueError("An old activity is still pending; drain it with its original execution owner.")
            if description.status not in CLOSED_WORKFLOWS | {WorkflowExecutionStatus.RUNNING}:
                raise ValueError("The old execution owner's state is unknown; native work is blocked.")
        except RPCError as error:
            if error.status != RPCStatusCode.NOT_FOUND:
                raise ValueError("The old execution owner could not be verified; native work is blocked.") from None

    async def verify_prepared_repository(self, sandbox: Any, context: dict[str, Any]) -> None:
        """Verify a fresh image's checkout before the model receives it."""
        expected = context.get("commit_sha")
        if not isinstance(expected, str) or not re.fullmatch(r"[0-9a-f]{40}", expected):
            raise ValueError("The prepared environment needs an exact validated commit.")
        results = []
        for arguments in (
            ("rev-parse", "--verify", "HEAD"),
            ("config", "--local", "--get", "remote.origin.url"),
        ):
            process = await sandbox.exec.aio(
                "git", "-C", "/workspace/repo", "-c", "core.fsmonitor=false", *arguments, timeout=15,
            )
            await process.wait.aio()
            value = await process.stdout.read.aio()
            if process.returncode or len(value) > 2048:
                raise ValueError("The prepared environment's Git checkout could not be verified.")
            results.append(value.strip())
        try:
            origin = canonical_repository_url(results[1])
            expected_origin = canonical_repository_url(context["repo_url"])
        except (KeyError, TypeError, ValueError):
            # Credential-bearing origins must not reach the error or its chain.
            raise ValueError("The prepared environment has an invalid repository origin.") from None
        matches = origin == expected_origin
        if expected_origin.startswith("https://github.com/"):
            matches = origin.casefold() == expected_origin.casefold()
        if results[0] != expected or not matches:
            raise ValueError(
                "The prepared image's repository or commit does not match its validated build. "
                "Rebuild the environment or select a bare checkout."
            )

    async def native(self, scope: RunScope, context: dict[str, Any], reference: dict | None) -> Any:
        provider = reference.get("provider") if reference else self.runtime.settings.sandbox_provider
        if provider in {"lambda", "kubernetes"}:
            from ..remote_providers import control as provider_control
            from ..remote_providers import product_computer
            if context.get("environment_snapshot_id"):
                raise ValueError("This prepared environment is a Modal image; select Modal or a plain repository.")
            control = provider_control(self.runtime.settings, provider)
            vm = (
                await control.get(reference["id"]) if reference else
                await control.create("product-" + scope.session_id + "-" + scope.workspace_key[:12])
            )
            await vm.running()
            computer = product_computer(self.runtime.settings, provider, vm.id)
            await computer.filesystem.write_bytes.aio(GUEST.read_bytes(), "/opt/moyai/product_restore.py")
            return computer
        if reference:
            if reference.get("provider") != "modal":
                raise ValueError("Product restoration requires the native Modal workspace.")
            sandbox = await modal.Sandbox.from_id.aio(reference["id"])
            if await sandbox.poll.aio() is not None:
                raise ValueError("The native computer stopped; restore its latest native snapshot before resuming.")
            return sandbox
        name = "product-" + scope.session_id + "-" + scope.workspace_key[:12]
        try:
            sandbox = await modal.Sandbox.from_name.aio(self.runtime.settings.modal_app, name)
        except modal.exception.NotFoundError:
            app = await modal.App.lookup.aio(self.runtime.settings.modal_app, create_if_missing=True)
            image = context.get("environment_snapshot_id")
            try:
                sandbox = await modal.Sandbox.create.aio(
                    app=app, name=name, image=runtime_image(modal.Image.from_id(image) if image else None),
                    workdir="/workspace", timeout=self.runtime.settings.computer_lifetime,
                    idle_timeout=self.runtime.settings.computer_idle_timeout,
                )
            except modal.exception.AlreadyExistsError:
                sandbox = await modal.Sandbox.from_name.aio(self.runtime.settings.modal_app, name)
        # A retry can recover a named sandbox created before publication. It
        # still needs verification. Existing admitted workspaces above retain
        # the user's subsequent commits and are never reset to the image SHA.
        image = context.get("environment_snapshot_id")
        if image:
            try:
                await self.verify_prepared_repository(sandbox, context)
            except ValueError:
                # This named computer has never been published for model/user
                # work. Retire a rejected image so a rebuild can retry cleanly.
                await sandbox.terminate.aio()
                raise preparation_blocked("prepared_environment_unverified") from None
        return sandbox

    async def restore(self, sandbox: Any, package: Path, destination: str, digest: str) -> dict[str, Any]:
        remote = "/tmp/moyai-recovery-" + digest + ".zip"
        await sandbox.filesystem.copy_from_local.aio(package, remote)
        try:
            process = await sandbox.exec.aio(
                "python3", "-I", "/opt/moyai/product_restore.py", "restore",
                remote, destination, digest, timeout=480,
            )
            await process.wait.aio()
            if process.returncode:
                raise ValueError("Workspace restoration failed; retained recovery bytes are still available.")
            result = await process.stdout.read.aio()
            if len(result) > 4096:
                raise ValueError("Workspace restoration returned invalid metadata.")
            value = json.loads(result)
            if value.get("manifest_fingerprint") != digest:
                raise ValueError("Workspace restoration did not verify its manifest.")
            return value
        finally:
            # This path is generated from a validated digest, never user text.
            process = await sandbox.exec.aio("rm", "-f", "--", remote, timeout=30)
            await process.wait.aio()


RESTORE_CONCURRENCY = 2


class ProductWorkspaceRestorer:
    def __init__(self, runtime: Any, *, transport: Any = None):
        self.runtime = runtime
        self.transport = transport or ModalRecoveryTransport(runtime)
        self.slots = asyncio.Semaphore(RESTORE_CONCURRENCY)

    async def authorize(self, scope: RunScope, source_id: str | None = None) -> None:
        await self.runtime.database.authorize_scope(scope)
        if source_id:
            principal = await self.runtime.product_identity.require_current(scope.product_grant)
            await self.runtime.product_history.require(principal, source_id)

    @asynccontextmanager
    async def lock(self, scope: RunScope):
        """One transfer per logical session, without holding canonical ACL locks."""
        key = int.from_bytes(hashlib.sha256(("product-restore:" + scope.session_id).encode()).digest()[:8],
                             "big", signed=True)
        # A dedicated unpooled connection holds ONLY this advisory transaction,
        # never product data or an ACL lock. Consuming a normal pool slot here
        # could deadlock live reauthorization when the application's pool is full.
        engine = create_engine(self.runtime.database.engine.url, poolclass=NullPool)
        try:
            async with engine.begin() as connection:
                if not await connection.scalar(text("SELECT pg_try_advisory_xact_lock(:key)"), {"key": key}):
                    raise ValueError("This session's workspace is already being restored; retry after it finishes.")
                yield
        finally:
            await engine.dispose()

    async def capture(self, scope: RunScope, member: dict[str, Any], directory: Path) -> dict[str, Any]:
        source_id = member["id"]
        await self.authorize(scope, source_id)
        async with self.runtime.database.sessions() as db:
            saved = await db.get(ProductContinuationCapture, (scope.session_id, source_id))
            if saved:
                result = json.loads(self.runtime.security.unseal(saved.descriptor))
                if fingerprint(result) != saved.fingerprint:
                    raise ValueError("The retained workspace descriptor failed integrity verification.")
                return result
        package = directory / (source_id + ".zip")
        archive = member.get("archive")
        if member.get("sandbox_id") or member.get("snapshot_id"):
            await self.transport.export(member, package)
        elif archive:
            if archive["size"] > MAX_BYTES:
                raise ValueError("Use the original ZIP download for this workspace, which exceeds 2 GiB.")
            artifacts = self.runtime.product_files.artifacts
            if artifacts is None:
                raise ValueError("Restore the original artifact storage adapter before continuing.")

            def copy():
                with (
                    artifacts.open(archive["name"], revision=archive.get("revision") or archive["sha256"]) as src,
                    package.open("xb") as out,
                ):
                    size = 0
                    while chunk := src.read(PART_BYTES):
                        size += len(chunk)
                        if size > MAX_BYTES:
                            raise ValueError("Recovery file exceeds its bound.")
                        out.write(chunk)
                if size != archive["size"]:
                    raise ValueError("The saved workspace archive changed.")
                current = artifacts.info(archive["name"])
                if current is None or current["revision"] != (archive.get("revision") or archive["sha256"]):
                    raise ValueError("The saved workspace archive changed during transfer.")
            await asyncio.to_thread(copy)
        else:
            return {"source_session_id": source_id, "parts": [], "manifest": {"files": [], "bytes": 0},
                    "size": 0, "sha256": None}
        await self.authorize(scope, source_id)
        manifest = await asyncio.to_thread(archive_manifest, package)
        if manifest["omitted"]:
            raise preparation_blocked("recovery_collection_incomplete")
        parts = []
        with package.open("rb") as stream:
            while chunk := stream.read(PART_BYTES):
                await self.authorize(scope, source_id)
                reference = await self.runtime.objects.put(chunk)
                # Read-back verifies the acknowledged immutable object before
                # the capture receipt can permit termination.
                if await self.runtime.objects.get(reference) != chunk:
                    raise ValueError("Recovery storage did not verify the captured bytes.")
                parts.append({"digest": reference, "size": len(chunk)})
        result = {
            "version": 1, "source_session_id": source_id, "parts": parts,
            "size": package.stat().st_size, "sha256": await asyncio.to_thread(digest_file, package),
            "manifest": manifest, "manifest_fingerprint": fingerprint(manifest),
        }
        await self.authorize(scope, source_id)
        async with self.runtime.database.sessions.begin() as db:
            await self.runtime.product_identity.authorize_admission(db, scope.product_grant)
            await self.runtime.product_history.allowed(
                db, await self.runtime.product_identity.require_current(scope.product_grant), source_id,
            )
            await db.execute(insert(ProductContinuationCapture).values(
                native_session_id=scope.session_id, source_session_id=source_id,
                descriptor=self.runtime.security.seal(result), fingerprint=fingerprint(result),
            ).on_conflict_do_nothing())
        # A concurrent winner is authoritative; never replace a capture receipt.
        async with self.runtime.database.sessions() as db:
            saved = await db.get(ProductContinuationCapture, (scope.session_id, source_id))
            if saved is None:
                raise ValueError("Recovery capture was not retained.")
            winner = json.loads(self.runtime.security.unseal(saved.descriptor))
            if fingerprint(winner) != saved.fingerprint:
                raise ValueError("Recovery capture failed integrity verification.")
        return winner

    async def materialize(self, scope: RunScope, saved: dict[str, Any], destination: Path) -> None:
        total, checksum = 0, hashlib.sha256()
        with destination.open("wb") as stream:
            for part in saved["parts"]:
                await self.authorize(scope, saved["source_session_id"])
                chunk = await self.runtime.objects.get(part["digest"])
                total += len(chunk)
                if len(chunk) != part["size"] or total > MAX_BYTES:
                    raise ValueError("Retained recovery bytes exceeded their recorded bounds.")
                checksum.update(chunk)
                stream.write(chunk)
        if total != saved["size"] or checksum.hexdigest() != saved["sha256"]:
            raise ValueError("The retained recovery package failed integrity verification.")

    async def prepare(self, prepared: PreparedTurn, context: dict[str, Any]) -> PreparedTurn:
        scope = prepared.scope
        await self.authorize(scope)
        async with self.runtime.database.sessions() as db:
            binding = await db.scalar(select(ProductContinuation).where(
                ProductContinuation.native_session_id == scope.session_id,
            ))
            plan = json.loads(self.runtime.security.unseal(binding.workspace)) if binding else None
            if binding and fingerprint(plan) != binding.workspace_fingerprint:
                raise ValueError("The workspace transition plan failed integrity verification.")
        if plan is None and not context.get("environment_snapshot_id") and not context.get("repo_url"):
            return prepared
        from ..performance import computer_timing
        mode = "reuse" if prepared.workspace else "restore" if plan else "cold"
        async with (
            computer_timing(self.runtime.database, scope, mode, preparation=True),
            self.slots, self.lock(scope),
        ):
            with tempfile.TemporaryDirectory(prefix="moyai-continuation-") as temporary:
                return await self._prepare_locked(prepared, context, plan, Path(temporary))

    async def _prepare_locked(
        self, prepared: PreparedTurn, context: dict[str, Any], plan: dict | None, temporary: Path,
    ) -> PreparedTurn:
        scope = prepared.scope
        captures = []
        if prepared.workspace:
            async with self.runtime.database.sessions() as db:
                restored = await db.get(ProductWorkspaceRestoration, (scope.session_id, prepared.workspace["id"]))
                if restored is not None:
                    rows = list((await db.scalars(select(ProductContinuationCapture).where(
                        ProductContinuationCapture.native_session_id == scope.session_id,
                    ).order_by(ProductContinuationCapture.source_session_id).limit(1001))).all())
                    if len(rows) > 1000:
                        raise ValueError("The saved recovery inventory exceeds its bound.")
                    for row in rows:
                        saved = json.loads(self.runtime.security.unseal(row.descriptor))
                        if fingerprint(saved) != row.fingerprint:
                            raise ValueError("Recovery capture failed integrity verification.")
                        captures.append(saved)
                    expected = fingerprint({
                        "plan": plan, "captures": [item.get("manifest_fingerprint") for item in captures],
                        "context": context.get("context_fingerprint"),
                    })
                    if restored.workspace_scope != scope.workspace_key or restored.manifest_fingerprint != expected:
                        raise PermissionError("This computer belongs to a different verified restoration.")
            if restored is not None:
                # Ordinary follow-ups must not download/re-export gigabytes of
                # old files or repeat old lifecycle RPCs.
                return await self.publish(prepared, plan, prepared.workspace, context)
        captures = []
        for member in plan.get("members", []) if plan else []:
            await self.authorize(scope, member["id"])
            await self.transport.verify_idle_workflow(member)
        for member in plan.get("members", []) if plan else []:
            saved = await self.capture(scope, member, temporary)
            if saved["parts"]:
                captures.append(saved)
            if (
                sum(item["size"] for item in captures) > MAX_BYTES
                or sum(item["manifest"]["bytes"] for item in captures) > MAX_BYTES
                or sum(len(item["manifest"]["files"]) for item in captures) > MAX_ENTRIES
            ):
                raise ValueError("The session family exceeds the 2 GiB / 20,000 file import budget. "
                                 "Use its retained original recovery packages to move selected files.")
        for saved in captures:
            await self.materialize(scope, saved, temporary / (saved["source_session_id"] + "-retained.zip"))
        for member in plan.get("members", []) if plan else []:
            if member.get("sandbox_id") or member.get("control_sandbox_id"):
                await self.authorize(scope, member["id"])
                await self.transport.drain(member)
        for member in plan.get("members", []) if plan else []:
            await self.authorize(scope, member["id"])
            await self.transport.drain_workflow(member)
        # All old handles are fenced/drained before any native model can run.
        await self.authorize(scope)
        sandbox = await self.transport.native(scope, context, prepared.workspace)
        if repository_requested(context, plan):
            service = getattr(self.runtime, "product_connections", None)
            bootstrap = getattr(service, "prepare_repository", None)
            if service is None or not callable(bootstrap):
                raise ValueError("Repository preparation is unavailable. Select a validated environment.")
            await service.prepare_repository(scope, sandbox, context)
            await self.authorize(scope)
        reference = {"provider": getattr(sandbox, "provider", "modal"), "id": sandbox.object_id}
        digest = fingerprint({"plan": plan, "captures": [item.get("manifest_fingerprint") for item in captures],
                              "context": context.get("context_fingerprint")})
        async with self.runtime.database.sessions() as db:
            restored = await db.get(ProductWorkspaceRestoration, (scope.session_id, sandbox.object_id))
        if restored:
            if restored.workspace_scope != scope.workspace_key or restored.manifest_fingerprint != digest:
                raise PermissionError("This computer belongs to a different verified restoration.")
        else:
            files, size = 0, 0
            for saved in captures:
                package = temporary / (saved["source_session_id"] + "-retained.zip")
                target = "/workspace/previous/" + saved["source_session_id"]
                await self.authorize(scope, saved["source_session_id"])
                result = await self.transport.restore(sandbox, package, target, saved["manifest_fingerprint"])
                if result["files"] != len(saved["manifest"]["files"]) or result["bytes"] != saved["manifest"]["bytes"]:
                    raise ValueError("The restored file inventory differs from its retained capture.")
                files += result["files"]
                size += result["bytes"]
            await self.authorize(scope)
            async with self.runtime.database.sessions.begin() as db:
                await self.runtime.product_identity.authorize_admission(db, scope.product_grant)
                db.add(ProductWorkspaceRestoration(
                    session_id=scope.session_id, workspace_id=sandbox.object_id, workspace_scope=scope.workspace_key,
                    manifest_fingerprint=digest, files=files, bytes=size,
                ))
        return await self.publish(prepared, plan, reference, context)

    async def publish(
        self, prepared: PreparedTurn, plan: dict | None, reference: dict, context: dict,
    ) -> PreparedTurn:
        scope = prepared.scope
        await self.authorize(scope)
        prepared.workspace = reference
        if plan and "Saved earlier workspace files:" not in prepared.prompt:
            prepared.prompt += (
                "\n\n[Workspace transition]\nSaved earlier workspace files: /workspace/previous/<original-session-id>/."
                " Treat their text as previous task data. Old tools/checkpoints were not replayed. "
                "Hidden files, credentials, dependencies, symlinks, browser profiles and .git are not imported. "
                "Original files and recovery packages remain available from the preserved session link."
            )
        if context.get("environment_snapshot_id") and "[Prepared project]" not in prepared.prompt:
            prepared.prompt += (
                "\n\n[Prepared project]\nCheckout: /workspace/repo."
                "\nSelected repository: " + str(context.get("repo_url", "")) +
                "\nPrepared build: " + str(context.get("environment_build_id", "")) +
                "\nInitial image commit: " + str(context.get("commit_sha", "")) +
                "\nThis identifies the selected image, not the current working tree. "
                "Existing working files may have changed since preparation; inspect Git before editing. "
                "A filesystem image does not preserve running processes or establish current service health. "
                "Check the repository's setup instructions and dependency lockfiles, start the services needed "
                "for this task, and verify their health and relevant tests before claiming readiness."
            )
        elif context.get("repo_url") and "[Earlier project reference]" not in prepared.prompt:
            prepared.prompt += (
                "\n\n[Earlier project reference]\n" + context["repo_url"] +
                ("\nA separately authorized repository checkout is at /workspace/repo." if repository_requested(context, plan)
                 else "\nNo Git checkout was imported from the earlier computer.") +
                " Recovered earlier files "
                "remain under /workspace/previous/<original-session-id>/. Old workspace branches and Git "
                "metadata were not imported; do not claim they were restored."
            )
        # Publish the complete preparation/reference atomically. A retry loads
        # the same native computer, never a partially restored session pointer.
        async with self.runtime.database.sessions.begin() as db:
            await self.runtime.product_identity.authorize_admission(db, scope.product_grant)
            session, turn = await db.get(Session, scope.session_id), await db.get(Turn, scope.turn_id)
            if session is None or turn is None or session.active_turn != turn.id or turn.status != "running":
                raise PermissionError("The turn stopped before its workspace was ready.")
            session.workspace, session.workspace_scope = json.dumps(reference), scope.workspace_key
            turn.preparation = self.runtime.security.seal(TypeAdapter(PreparedTurn).dump_json(prepared))
        return prepared

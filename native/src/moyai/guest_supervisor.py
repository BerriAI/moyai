"""Trusted handoff to the protected worker on an admitted Lambda computer.

This boundary never returns a bearer credential to a workflow. Temporal and the
VM may report progress, but only the broker's retained results settle a turn.
"""
from __future__ import annotations

import base64
from collections.abc import Collection
from dataclasses import replace
from typing import TYPE_CHECKING, Self
from uuid import UUID

from fastapi import HTTPException
from pydantic import TypeAdapter
from pydantic_ai.messages import ModelMessage
from pydantic_ai.workspaces import WorkspaceRef, WorkspaceUnavailableError
from temporalio.client import Client
from temporalio.exceptions import ApplicationError

from .continuations.product_continuation_errors import preparation_blocked
from .contracts import CompletedTurn, GuestObservation, PreparedTurn, RunScope
from .guest_agent import GuestRunInput
from .guest_checkpoints import GuestCheckpoints
from .guest_contracts import (
    GUEST_PROTOCOL,
    ORDINARY_CHAT_PROFILE,
    SUPPORTED_GUEST_PROFILES,
    GuestAccessDenied,
    GuestBinding,
    GuestCompletion,
    GuestOperationConflict,
    WorkspaceProfile,
)
from .guest_temporal import GuestNamespaces, GuestTokenIssuer
from .guest_worker import GuestWorkerConfig, guest_tls, valid_broker_url
from .lambda_control import LambdaControl, LambdaVM
from .models import Session
from .storage import ObjectStore
from .worker_capacity import finish_cleanup

if TYPE_CHECKING:
    from .database import Database
    from .runtime import Runtime
    from .settings import Settings


def require_profile(profile: WorkspaceProfile | None, supported: Collection[str] = SUPPORTED_GUEST_PROFILES) -> None:
    if profile is not None and profile not in supported:
        raise preparation_blocked("guest_profile_unavailable")


def supervisor_admin_address(settings: Settings) -> str:
    address = settings.guest_temporal_admin_address or settings.guest_temporal_address
    if not (settings.guest_broker_enabled and settings.guest_temporal_address
            and settings.guest_temporal_signing_key.get_secret_value()
            and settings.guest_temporal_admin_key.get_secret_value() and valid_broker_url(settings.guest_broker_url)
            and settings.guest_temporal_admin_key != settings.temporal_api_key
            and all(a.strip().casefold() != settings.temporal_address.strip().casefold()
                    for a in (address, settings.guest_temporal_address))
            and not settings.lambda_execution_role_arn):
        raise preparation_blocked("guest_configuration_missing")
    return address


def qualify_guest_role(settings: Settings, role: str) -> WorkspaceProfile:
    """Offline fleet check; never returns keys or opens a connection."""
    require_profile(ORDINARY_CHAT_PROFILE)
    if not settings.guest_broker_enabled or not settings.uses_guest_agent(settings.sandbox_provider):
        raise preparation_blocked("guest_configuration_missing")
    if role == "worker":
        supervisor_admin_address(settings)
        GuestTokenIssuer(settings.guest_temporal_signing_key)
    elif settings.guest_temporal_admin_key.get_secret_value() or settings.guest_temporal_signing_key.get_secret_value():
        raise preparation_blocked("guest_configuration_missing")
    return ORDINARY_CHAT_PROFILE


async def protected_computer(control: LambdaControl, workspace: WorkspaceRef, *, profile: WorkspaceProfile | None = None,
                             observed: LambdaVM | None = None) -> LambdaVM:
    settings = control.settings
    if (workspace.provider != "lambda" or not settings.guest_broker_enabled
            or settings.lambda_execution_role_arn or not settings.guest_temporal_address):
        raise GuestAccessDenied()
    image = await control.image_version(settings.lambda_image, settings.lambda_image_version)
    vm = observed or await control.get(workspace.id)
    if observed is not None and vm.id != workspace.id:
        raise GuestAccessDenied()
    if (not image.get("imageArn") or image["imageArn"] != vm.vm.get("imageArn")
            or vm.vm.get("imageVersion") != settings.lambda_image_version
            or image.get("additionalOsCapabilities") != ["ALL"] or vm.vm.get("executionRoleArn")):
        raise GuestAccessDenied()
    await vm.running()
    health = await vm.request("/health", {})
    if not (vm.transport_token and health.get("guest_protocol") == GUEST_PROTOCOL
            and health.get("protected_agent") is True and health.get("bootstrapped") is True):
        raise GuestAccessDenied()
    profiles = health.get("guest_profiles")
    require_profile(profile, profiles if isinstance(profiles, list) else ())
    return vm


async def capture_guest_files(control: LambdaControl, workspace: WorkspaceRef) -> str:
    vm = await protected_computer(control, workspace)
    files, _timings = await vm.checkpoint()
    manifest = await control.manifest(files)
    if (manifest["image"], manifest["image_version"]) != (vm.vm["imageArn"], vm.vm["imageVersion"]):
        raise GuestOperationConflict()
    return files


async def terminate_unowned(database: Database, session_id: str, vm: LambdaVM) -> None:
    """A concurrent delivery may already have attached the same idempotent launch."""
    async with database.sessions() as db:
        session = await db.get(Session, session_id)
        if session and session.workspace and TypeAdapter(WorkspaceRef).validate_json(
            session.workspace
        ) == WorkspaceRef(provider="lambda", id=vm.id):
            return
    await vm.terminate()


class GuestSupervisor:
    def __init__(self, control: LambdaControl, namespaces: GuestNamespaces, issuer: GuestTokenIssuer,
                 objects: ObjectStore, *, broker_url: str):
        self.control, self.namespaces, self.issuer = control, namespaces, issuer
        self.broker_url, self.objects = broker_url, objects
        self.executions = namespaces.database.guests
        self.checkpoints = GuestCheckpoints(namespaces.database)

    @classmethod
    def for_runtime(cls, runtime: Runtime, *, namespace_admin: Client) -> Self:
        """The caller supplies a trusted, separately provisioned namespace admin."""
        settings = runtime.settings
        if not (settings.guest_broker_enabled and settings.guest_temporal_address
                and settings.guest_temporal_signing_key.get_secret_value()):
            raise GuestAccessDenied()
        return cls(LambdaControl(settings), GuestNamespaces(runtime.database, namespace_admin),
                   GuestTokenIssuer(settings.guest_temporal_signing_key), runtime.objects, broker_url=settings.guest_broker_url)

    @classmethod
    async def connect(cls, runtime: Runtime) -> Self:
        """Never borrow the coordinator's Temporal admin or pass it to a VM."""
        settings = runtime.settings
        if runtime.product_inference is None:
            raise preparation_blocked("guest_configuration_missing")
        admin = await Client.connect(
            supervisor_admin_address(settings), lazy=True,
            tls=guest_tls(settings.guest_temporal_ca),
            api_key=settings.guest_temporal_admin_key.get_secret_value(),
        )
        return cls.for_runtime(runtime, namespace_admin=admin)

    async def launch_or_refresh(self, scope: RunScope, workspace: WorkspaceRef,
                                messages: list[ModelMessage], *, profile: WorkspaceProfile | None = None,
                                resume: PreparedTurn | None = None) -> GuestBinding:
        """An ambiguous bootstrap reply is retried with the same admitted process ID."""
        # start validates the recorded workspace and original conversation on
        # retries. No caller-supplied workspace receives credentials otherwise.
        if not self.control.settings.guest_broker_enabled or workspace.provider != "lambda":
            raise GuestAccessDenied()
        require_profile(profile)
        vm = await protected_computer(self.control, workspace, profile=profile)
        credential = await self.executions.start(scope, workspace, messages=messages,
                                                 profile=profile, resume=resume, objects=self.objects)
        binding = GuestBinding(credential.execution_id, credential.incarnation, credential.model_operation_id)
        admitted = replace(scope, guest=binding)
        await self._bootstrap(admitted, vm)
        return binding

    async def _bootstrap(self, scope: RunScope, vm: LambdaVM) -> None:
        binding = scope.guest
        assert binding is not None
        namespace, namespace_id = await self.namespaces.ensure(scope)
        decisions = await self.executions.bootstrap_decisions(scope)
        credential = await self.executions.renew(scope)
        config = GuestWorkerConfig(
            broker_url=self.broker_url, broker_ca=self.control.settings.guest_broker_ca, execution_id=UUID(binding.execution_id), incarnation=UUID(binding.incarnation),
            broker_token=credential.token, temporal_address=self.control.settings.guest_temporal_address,
            temporal_namespace=namespace, temporal_namespace_id=namespace_id, temporal_token=self.issuer.issue(credential),
            temporal_ca=self.control.settings.guest_temporal_ca,
            request=GuestRunInput(credential.model_operation_id, credential.root_id, "Continue the admitted task.",
                                  credential.profile, decisions),
        )
        await vm.request("/agent/bootstrap", config.private_payload())

    async def observe(self, scope: RunScope, *, probe: bool, renew: bool) -> GuestObservation:
        """Trusted coordinator poll. Activity redelivery may follow a committed replacement."""
        previous = scope.guest
        if previous is None:
            raise GuestAccessDenied()
        binding = await self.executions.binding_for_cleanup(replace(scope, guest=None))
        if binding is None or (binding.execution_id, binding.operation_id) != (previous.execution_id, previous.operation_id):
            raise GuestAccessDenied()
        scope = replace(scope, guest=binding)
        if not (probe or renew or binding != previous or await self.executions.root_ready(scope)):
            return GuestObservation(binding)
        workspace = await self.executions.workspace(scope)
        vm = await self.control.get_if_present(workspace.id)
        if vm is None or vm.vm["state"] == "TERMINATED":
            return GuestObservation(await finish_cleanup(self._replace(scope)))
        if vm.vm["state"] == "TERMINATING":
            return GuestObservation(binding)
        profile = await self.executions.workspace_profile(scope)
        vm = await protected_computer(self.control, workspace, profile=profile, observed=vm)
        if renew or binding != previous:
            await self._bootstrap(scope, vm)
        return GuestObservation(binding, await self._receipt(scope, vm))

    async def _replace(self, scope: RunScope) -> GuestBinding:
        saved = await self.checkpoints.for_replacement(scope)
        profile = await self.executions.workspace_profile(scope)
        # Publish/retry one provider launch per immutable recovery point. The
        # restored host receives no broker or namespace grant before adoption.
        # The provider can terminate a restore attempt before its first boot.
        # Retries walk the same bounded sequence across activity redelivery.
        # An unobserved, suspended or terminating launch retains its slot.
        for attempt in range(3):
            name = saved.frontier.identity if attempt == 0 else f"{saved.frontier.identity}:retry:{attempt}"
            try:
                vm = await self.control.create(name, checkpoint=saved.files)
                break
            except WorkspaceUnavailableError:
                if attempt == 2 or not await self.control.launch_terminated(name):
                    raise
                if await self.checkpoints.for_replacement(scope) != saved:
                    raise GuestOperationConflict() from None
        else:
            raise AssertionError("A restore attempt must return or raise.")
        ref = WorkspaceRef(provider="lambda", id=vm.id)
        try:
            await protected_computer(self.control, ref, profile=profile, observed=vm)
            binding = await self.checkpoints.adopt(scope, saved, ref)
        except (PermissionError, HTTPException, ApplicationError):
            # Stop/revocation or a competing adopter can win during allocation.
            # Preserve a concurrent winner's machine, including after Stop.
            await terminate_unowned(self.namespaces.database, scope.session_id, vm)
            raise
        await self._bootstrap(replace(scope, guest=binding), vm)
        return binding

    async def completed(self, scope: RunScope) -> CompletedTurn | None:
        """Read the fixed agent receipt from its recorded VM, then verify broker state."""
        if scope.guest is None:
            raise GuestAccessDenied()
        workspace = await self.executions.workspace(scope)
        vm = await protected_computer(self.control, workspace)
        return await self._receipt(scope, vm)

    async def _receipt(self, scope: RunScope, vm: LambdaVM) -> CompletedTurn | None:
        assert scope.guest is not None
        receipt = await vm.request("/command/read", {"id": UUID(scope.guest.incarnation).hex})
        # /command/read returns its durable pre-completion marker while the
        # supervisor still owns the process. A lost process raises instead.
        # Neither observation is authority to start another agent.
        if receipt.get("state") in {"running", "uncertain"}:
            return None
        if receipt.get("state") != "done" or receipt.get("exit_code") != 0:
            raise GuestOperationConflict()
        try:
            raw = receipt["stdout"]
            if not isinstance(raw, str) or len(raw) > 1024:
                raise ValueError
            reported = GuestCompletion.model_validate_json(base64.b64decode(raw, validate=True))
        except (KeyError, TypeError, ValueError):
            raise GuestOperationConflict() from None
        terminal = replace(scope, guest=replace(scope.guest, operation_id=str(reported.terminal_operation_id)))
        return await self.executions.completed(terminal, self.objects)

    async def stop(self, scope: RunScope) -> None:
        if scope.guest is None:
            raise GuestAccessDenied()
        # Revoke first, even if AWS or the worker cannot be reached.
        workspace = await self.executions.retire(scope)
        await self.stop_worker(scope.guest, workspace)

    async def stop_worker(self, binding: GuestBinding, workspace: WorkspaceRef) -> None:
        vm = await protected_computer(self.control, workspace)
        await vm.request("/agent/stop", {"id": UUID(binding.incarnation).hex})

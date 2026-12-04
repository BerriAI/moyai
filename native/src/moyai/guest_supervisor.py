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

from pydantic_ai.messages import ModelMessage
from pydantic_ai.workspaces import WorkspaceRef
from temporalio.client import Client

from .continuations.product_continuation_errors import preparation_blocked
from .contracts import CompletedTurn, PreparedTurn, RunScope
from .guest_agent import GuestRunInput
from .guest_contracts import (
    GUEST_PROTOCOL,
    SUPPORTED_GUEST_PROFILES,
    GuestAccessDenied,
    GuestBinding,
    GuestCompletion,
    GuestOperationConflict,
    WorkspaceProfile,
)
from .guest_resume import HumanDecisions
from .guest_temporal import GuestNamespaces, GuestTokenIssuer
from .guest_worker import GuestWorkerConfig, guest_tls, valid_broker_url
from .lambda_control import LambdaControl, LambdaVM
from .storage import ObjectStore

if TYPE_CHECKING:
    from .runtime import Runtime


def require_profile(profile: WorkspaceProfile | None, supported: Collection[str] = SUPPORTED_GUEST_PROFILES) -> None:
    if profile is not None and profile not in supported:
        raise preparation_blocked("guest_profile_unavailable")


async def protected_computer(control: LambdaControl, workspace: WorkspaceRef, *, profile: WorkspaceProfile | None = None) -> LambdaVM:
    settings = control.settings
    if (workspace.provider != "lambda" or not settings.guest_broker_enabled
            or settings.lambda_execution_role_arn or not settings.guest_temporal_address):
        raise GuestAccessDenied()
    image = await control.image_version(settings.lambda_image, settings.lambda_image_version)
    vm = await control.get(workspace.id)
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


class GuestSupervisor:
    def __init__(self, control: LambdaControl, namespaces: GuestNamespaces, issuer: GuestTokenIssuer,
                 objects: ObjectStore, *, broker_url: str):
        self.control, self.namespaces, self.issuer = control, namespaces, issuer
        self.broker_url, self.objects = broker_url, objects
        self.executions = namespaces.database.guests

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
        admin_address = settings.guest_temporal_admin_address or settings.guest_temporal_address
        if not (settings.guest_broker_enabled and settings.guest_temporal_address
                and settings.guest_temporal_signing_key.get_secret_value()
                and settings.guest_temporal_admin_key.get_secret_value() and valid_broker_url(settings.guest_broker_url)
                and settings.guest_temporal_admin_key != settings.temporal_api_key
                and all(address.strip().casefold() != settings.temporal_address.strip().casefold()
                        for address in (admin_address, settings.guest_temporal_address))
                and not settings.lambda_execution_role_arn and runtime.product_inference is not None):
            raise preparation_blocked("guest_configuration_missing")
        admin = await Client.connect(
            admin_address, lazy=True,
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
        namespace, namespace_id = await self.namespaces.ensure(admitted)
        credential = await self.executions.renew(admitted)
        config = GuestWorkerConfig(
            broker_url=self.broker_url, broker_ca=self.control.settings.guest_broker_ca, execution_id=UUID(binding.execution_id), incarnation=UUID(binding.incarnation),
            broker_token=credential.token, temporal_address=self.control.settings.guest_temporal_address,
            temporal_namespace=namespace, temporal_namespace_id=namespace_id, temporal_token=self.issuer.issue(credential),
            temporal_ca=self.control.settings.guest_temporal_ca,
            request=GuestRunInput(binding.operation_id, credential.root_id, "Continue the admitted task.", credential.profile,
                                  tuple(HumanDecisions.load(resume).approved) if resume else ()),
        )
        await vm.request("/agent/bootstrap", config.private_payload())
        return binding

    async def completed(self, scope: RunScope) -> CompletedTurn | None:
        """Read the fixed agent receipt from its recorded VM, then verify broker state."""
        if scope.guest is None:
            raise GuestAccessDenied()
        workspace = await self.executions.workspace(scope)
        vm = await protected_computer(self.control, workspace)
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

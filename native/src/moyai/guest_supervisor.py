"""Trusted handoff to the protected worker on an admitted Lambda computer.

This boundary never returns a bearer credential to a workflow. Temporal and the
VM may report progress, but only the broker's retained results settle a turn.
"""
from __future__ import annotations

import base64
from dataclasses import replace
from typing import TYPE_CHECKING, Self
from uuid import UUID

from pydantic_ai.messages import ModelMessage
from pydantic_ai.workspaces import WorkspaceRef
from temporalio.client import Client

from .contracts import CompletedTurn, RunScope
from .guest_agent import GuestRunInput
from .guest_contracts import GUEST_PROTOCOL, GuestAccessDenied, GuestBinding, GuestCompletion, GuestOperationConflict
from .guest_temporal import GuestNamespaces, GuestTokenIssuer
from .guest_worker import GuestWorkerConfig
from .lambda_control import LambdaControl, LambdaVM
from .storage import ObjectStore

if TYPE_CHECKING:
    from .runtime import Runtime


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
        if not (settings.guest_execution_enabled and settings.guest_temporal_address
                and settings.guest_temporal_signing_key.get_secret_value()):
            raise GuestAccessDenied()
        broker_url = (runtime.product_config.legacy_settings().broker_base_url
                      if runtime.product_config and runtime.product_config.product_mode == "existing"
                      else settings.public_url)
        return cls(LambdaControl(settings), GuestNamespaces(runtime.database, namespace_admin),
                   GuestTokenIssuer(settings.guest_temporal_signing_key), runtime.objects, broker_url=broker_url)

    async def _computer(self, workspace: WorkspaceRef) -> LambdaVM:
        settings = self.control.settings
        if (workspace.provider != "lambda" or not settings.guest_execution_enabled
                or settings.lambda_execution_role_arn or not settings.guest_temporal_address):
            raise GuestAccessDenied()
        image = await self.control.image_version(settings.lambda_image, settings.lambda_image_version)
        vm = await self.control.get(workspace.id)
        if (not image.get("imageArn") or image["imageArn"] != vm.vm.get("imageArn")
                or vm.vm.get("imageVersion") != settings.lambda_image_version
                or image.get("additionalOsCapabilities") != ["ALL"] or vm.vm.get("executionRoleArn")):
            raise GuestAccessDenied()
        await vm.running()
        health = await vm.request("/health", {})
        if not (vm.transport_token and health.get("guest_protocol") == GUEST_PROTOCOL
                and health.get("protected_agent") is True and health.get("bootstrapped") is True):
            raise GuestAccessDenied()
        return vm

    async def launch_or_refresh(self, scope: RunScope, workspace: WorkspaceRef,
                                messages: list[ModelMessage]) -> GuestBinding:
        """An ambiguous bootstrap reply is retried with the same admitted process ID."""
        # start validates the recorded workspace and original conversation on
        # retries. No caller-supplied workspace receives credentials otherwise.
        if not self.control.settings.guest_execution_enabled or workspace.provider != "lambda":
            raise GuestAccessDenied()
        credential = await self.executions.start(scope, workspace, messages=messages)
        vm = await self._computer(workspace)
        binding = GuestBinding(credential.execution_id, credential.incarnation, credential.model_operation_id)
        admitted = replace(scope, guest=binding)
        namespace, namespace_id = await self.namespaces.ensure(admitted)
        credential = await self.executions.renew(admitted)
        config = GuestWorkerConfig(
            broker_url=self.broker_url, execution_id=UUID(binding.execution_id), incarnation=UUID(binding.incarnation),
            broker_token=credential.token, temporal_address=self.control.settings.guest_temporal_address,
            temporal_namespace=namespace, temporal_namespace_id=namespace_id, temporal_token=self.issuer.issue(credential),
            request=GuestRunInput(binding.operation_id, credential.root_id, "Continue the admitted task."),
        )
        await vm.request("/agent/bootstrap", config.private_payload())
        return binding

    async def completed(self, scope: RunScope) -> CompletedTurn | None:
        """Read the fixed agent receipt from its recorded VM, then verify broker state."""
        if scope.guest is None:
            raise GuestAccessDenied()
        workspace = await self.executions.workspace(scope)
        vm = await self._computer(workspace)
        receipt = await vm.request("/command/read", {"id": UUID(scope.guest.incarnation).hex})
        if receipt.get("state") == "running":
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
        vm = await self._computer(workspace)
        await vm.request("/agent/stop", {"id": UUID(scope.guest.incarnation).hex})

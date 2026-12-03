"""Immutable receipt views and explicit entrypoint configuration resolution.

The installer constructs views from its already locked receipt. Only the CLI
adapter below reads files; neither ProductConfig nor Runtime discovers state.
"""

from __future__ import annotations

import json
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import TYPE_CHECKING
from uuid import UUID

from .deployment_config import InstallationError
from .temporal_identity import parse_namespace_id

if TYPE_CHECKING:
    from .product_config import ProductConfig


@dataclass(frozen=True)
class InstallationContext:
    scope: str
    revision: str
    image_revision: str
    phase: str
    temporal_namespace_id: UUID | None = None
    gateway_installation_id: UUID | None = None
    upgrade_phase: str | None = None
    upgrade_source: str | None = None
    upgrade_target: str | None = None
    activation_pending: bool = False
    _resume_command: str | None = field(default=None, repr=False)

    @classmethod
    def from_state(
        cls, state: Mapping, *, revision: str, require_temporal_identity: bool = False,
    ) -> InstallationContext:
        identity = parse_namespace_id(state["temporal_namespace_id"]) if "temporal_namespace_id" in state else None
        if require_temporal_identity and identity is None:
            raise InstallationError("The installation requires a recorded Temporal namespace identity.")
        upgrade = state.get("upgrade")
        if upgrade is not None and (
            not isinstance(upgrade, Mapping)
            or upgrade.get("phase") not in {"requesting_drain", "drained", "migrating", "awaiting_resume", "resuming"}
            or not isinstance(upgrade.get("source"), str)
            or not isinstance(upgrade.get("target"), str)
        ):
            raise InstallationError("The installation upgrade journal is invalid.")
        upgrade = upgrade if upgrade is not None else {}
        command = upgrade.get("resume_command") if upgrade else state.get("activation_command")
        return cls(
            scope=state["scope"], revision=state["revision"], image_revision=revision,
            phase=state["phase"], temporal_namespace_id=identity,
            gateway_installation_id=UUID(state["gateway_installation_id"]) if state.get("gateway_installation_id") else None,
            upgrade_phase=upgrade.get("phase"), upgrade_source=upgrade.get("source"),
            upgrade_target=upgrade.get("target"), activation_pending=state.get("activation_pending", False),
            _resume_command=json.dumps(command, sort_keys=True) if command is not None else None,
        )

    def require_operation(self, operation: str) -> None:
        """Phase checks are operation-specific; a UUID alone never authorizes work."""
        if operation in {"status", "pause", "request", "validate"}:
            return
        if operation == "apply-upgrade":
            if (
                self.phase == "upgrading" and self.upgrade_phase == "drained"
                and self.upgrade_target == self.image_revision and self.upgrade_source == self.revision
            ):
                return
            raise InstallationError("Use the recorded target image after the source installation has drained.")
        if operation == "recover-setup":
            if self.phase in {"prepared", "failed"} and self.revision == self.image_revision:
                return
            raise InstallationError("Setup recovery requires the original failed installation and image.")
        if operation not in {"serve", "check", "verify", "ready", "activate", "resume", "provision"}:
            raise InstallationError("Unsupported installation operation.")
        if self.phase != "initialized" or self.revision != self.image_revision:
            raise InstallationError("Use the initialized image revision or explicit installation recovery.")
        if self.upgrade_phase is not None:
            if operation in {"serve", "check", "verify", "resume"} and (
                self.upgrade_phase in {"awaiting_resume", "resuming"}
                and self.upgrade_target == self.image_revision
            ):
                return
            raise InstallationError("Complete the pending maintenance upgrade before this operation.")
        if operation == "ready" and self.activation_pending:
            raise InstallationError("Complete installation activation before readiness.")

    def require_resume(self, command: Mapping) -> None:
        self.require_operation("resume")
        if self.upgrade_phase is not None and self.upgrade_phase != "resuming":
            raise InstallationError("Persist the original upgrade resume command before execution.")
        if (self.upgrade_phase is not None or self.activation_pending) and (
            self._resume_command is None or json.dumps(dict(command), sort_keys=True) != self._resume_command
        ):
            raise InstallationError("Resume must use the original persisted maintenance command.")


def load_entrypoint_config(
    environment: Mapping[str, str], *, operation: str, role: str | None = None,
) -> ProductConfig:
    """Resolve installed CLI input, preserving explicit receipt-free deployments."""
    from .configuration_policy import ConfigurationPolicyError, validate_install_environment
    from .deployment_config import configuration, read_state
    from .product_config import ProductConfigurationError, load_product_config

    try:
        validate_install_environment(environment)
    except ConfigurationPolicyError as error:
        raise ProductConfigurationError(str(error)) from None
    state = read_state(environment)
    if state is None:
        config = load_product_config(environment)
        if operation != "validate":
            _ = config.expected_temporal_namespace_id
        return config
    values = configuration(
        environment, state, role=role or environment.get("MOYAI_RUNTIME_ROLE", "coordinator"),
    )
    installation = InstallationContext.from_state(
        state, revision=values["MOYAI_BUILD_SHA"],
        require_temporal_identity=values.get("MOYAI_TEMPORAL_REQUIRE_IDENTITY", "false") == "true",
    )
    if environment.get("MOYAI_FLEET_PROVIDER") == "kubernetes" and environment.get("MOYAI_FLEET_REQUIRED") == "true":
        if installation.temporal_namespace_id is not None:
            raise InstallationError("Temporal-bound singleton installations cannot use external fleets.")
        # FleetAdmission, not the singleton receipt's revision, admits candidates.
        # configuration() still validates this projected receipt's data/key scope.
        return load_product_config(values)
    if installation.temporal_namespace_id is not None and operation in {"resume", "provision"}:
        raise ProductConfigurationError(
            "Bound installations require deployment activate/resume or the installation recovery/upgrade command."
        )
    installation.require_operation(operation)
    return load_product_config(values, installation=installation)

"""Private paired receipts for operator-owned, coordinated installation recovery.

The manifest names the operator's frozen data versions; it does not restore data
or prove that every external object was restored. Runtime authority remains in
installation.json and the existing database maintenance receipt.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import re
from pathlib import Path

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from . import deployment_bootstrap
from .deployment_config import (
    InstallationError,
    read_private_bytes,
    read_private_json,
    state_path,
    validate_state,
    write_private_bytes,
)


class ReceiptFile(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    path: str = Field(min_length=1)
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")


class Release(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    revision: str = Field(pattern=r"^[0-9a-f]{40}$")
    image: str = Field(pattern=r"^(?:[^@\s]+@)?sha256:[0-9a-f]{64}$")
    chart: str = Field(pattern=r"^sha256:[0-9a-f]{64}$")
    configuration: str = Field(min_length=1)


class DataVersions(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    app_database: str = Field(min_length=1)
    temporal_default: str = Field(min_length=1)
    temporal_visibility: str = Field(min_length=1)
    objects: str = Field(min_length=1)
    private_state: str = Field(min_length=1)


class Checkpoint(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    version: int = Field(ge=1, le=1)
    operation: str = Field(pattern=r"^[0-9a-f]{32}$")
    source: Release
    target: Release
    r0: ReceiptFile
    r1: ReceiptFile
    data: DataVersions


def _digest(content: bytes) -> str:
    return hashlib.sha256(content).hexdigest()


def capture_source(environment: dict[str, str], state: dict, operation: str) -> dict:
    """Called under begin-upgrade's existing lock, before publishing its journal."""
    if state["phase"] != "initialized" or state.get("upgrade") or state.get("activation_pending"):
        raise InstallationError("Capture requires the settled initialized source receipt.")
    content = read_private_bytes(state_path(environment))
    if json.loads(content) != state or not re.fullmatch(r"[0-9a-f]{32}", operation):
        raise InstallationError("The source receipt changed before checkpoint capture.")
    relative = f"upgrade-backups/{operation}/source.json"
    write_private_bytes(state_path(environment).parent / relative, content, replace=False)
    return {"path": relative, "sha256": _digest(content)}


def verify_before_image(environment: dict[str, str], state: dict) -> dict:
    upgrade = state.get("upgrade", {})
    try:
        reference = ReceiptFile.model_validate(upgrade["before_image"])
        operation = upgrade["intent"]
        if not re.fullmatch(r"[0-9a-f]{32}", operation):
            raise ValueError
        if reference.path != f"upgrade-backups/{operation}/source.json":
            raise ValueError
        content = read_private_bytes(state_path(environment).parent / reference.path)
        if _digest(content) != reference.sha256:
            raise ValueError
        source = validate_state(json.loads(content))
        _pair(source, state, drained=False)
        return source
    except (OSError, KeyError, TypeError, ValueError):
        raise InstallationError("The recorded source before-image is missing or invalid; do not recapture it.") from None


def _pair(source: dict, current: dict, *, drained: bool) -> None:
    if (
        source["phase"] != "initialized" or source.get("upgrade")
        or source.get("activation_pending") is not False
        or (drained and "temporal_namespace_id" not in source)
    ):
        raise InstallationError("The checkpoint source is not a settled bound installation.")
    upgrade = current.get("upgrade", {})
    if upgrade.get("source") != source["revision"] or upgrade.get("target") == source["revision"]:
        raise InstallationError("The checkpoint release pair does not match its upgrade.")
    if drained and (current["phase"] != "upgrading" or upgrade.get("phase") != "drained"):
        raise InstallationError("The checkpoint must contain the completed source drain.")
    original = {key: value for key, value in source.items() if key != "phase"}
    comparison = {key: value for key, value in current.items() if key not in {"phase", "upgrade"}}
    if original != comparison:
        raise InstallationError("Only the phase and new upgrade journal may differ between paired receipts.")


def load_checkpoint(path: Path) -> tuple[Checkpoint, dict, dict]:
    try:
        manifest = Checkpoint.model_validate(read_private_json(path))
        receipts = []
        for reference in (manifest.r0, manifest.r1):
            candidate = path.parent / reference.path
            if Path(reference.path).is_absolute() or not candidate.resolve().is_relative_to(path.parent.resolve()):
                raise ValueError
            content = read_private_bytes(candidate)
            if _digest(content) != reference.sha256:
                raise ValueError
            receipts.append(validate_state(json.loads(content)))
        source, drained = receipts
        _pair(source, drained, drained=True)
        upgrade = drained["upgrade"]
        if (
            source["revision"] != manifest.source.revision or upgrade["target"] != manifest.target.revision
            or upgrade["intent"] != manifest.operation
            or upgrade["before_image"]["sha256"] != manifest.r0.sha256
            or upgrade["before_image"]["path"] != f"upgrade-backups/{manifest.operation}/source.json"
        ):
            raise ValueError
        return manifest, source, drained
    except (OSError, KeyError, TypeError, ValueError, ValidationError):
        raise InstallationError("The private checkpoint manifest or paired receipts are incomplete or invalid.") from None


async def verify_checkpoint(
    environment: dict[str, str], values: dict[str, str], state: dict, *, manifest_path: Path, recipe: str,
) -> dict:
    from .deployment import confirms, control, installation_context, verify_identity
    from .product_drain import drain_request_fingerprint

    manifest, source, drained = load_checkpoint(manifest_path)
    if recipe not in {"source", "target"}:
        raise InstallationError("Select the source or target checkpoint recipe.")
    expected = source if recipe == "source" else drained
    reference = manifest.r0 if recipe == "source" else manifest.r1
    if (
        values["MOYAI_BUILD_SHA"] != manifest.source.revision or state != expected
        or _digest(read_private_bytes(state_path(environment))) != reference.sha256
    ):
        raise InstallationError("Verify restored source data with the source image and the selected exact receipt.")
    context = installation_context(values, state)
    try:
        async with asyncio.timeout(deployment_bootstrap.SCHEMA_OPERATION_TIMEOUT_SECONDS):
            async with deployment_bootstrap.installation_lock(values), deployment_bootstrap.stopped_runtime(values):
                await verify_identity(values, state)
                await deployment_bootstrap.verify(values, installation=context)
                status = await control(values, "status", state=state)
                upgrade = drained["upgrade"]
                if (
                    not confirms(status, upgrade["drain_command"], paused=True)
                    or status.get("request_fingerprint") != drain_request_fingerprint(upgrade["drain_command"], paused=True)
                    or status["generation"] != upgrade["generation"]
                    or status["state"] != "drained" or status["workers"]
                    or any(status["counts"].get(key) != 0 for key in ("unsafe_turns", "effects", "requests"))
                ):
                    raise InstallationError("The restored database does not confirm the exact frozen drain.")
                if _digest(read_private_bytes(state_path(environment))) != reference.sha256:
                    raise InstallationError("The installation receipt changed during checkpoint verification.")
    except TimeoutError:
        raise InstallationError(
            "Checkpoint verification timed out; keep the installation suspended and inspect "
            "database/Temporal health before retrying verification."
        ) from None
    return {
        "checkpoint": "verified", "recipe": recipe, "source_revision": manifest.source.revision,
        "generation": status["generation"], "data_restore": "operator_managed",
    }

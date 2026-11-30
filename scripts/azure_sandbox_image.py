"""Stage the native Moyai guest build context and register an ACA Sandbox DiskImage."""
from __future__ import annotations

import argparse
import hashlib
import json
import shutil
from pathlib import Path
from typing import Any

from azure.containerapps.sandbox import SandboxGroupClient, endpoint_for_region
from azure.identity import DefaultAzureCredential

from moyai.coding_image import node_install_script

ROOT = Path(__file__).resolve().parents[1]


def stage_context(destination: Path) -> str:
    """Materialize a clean Docker build context containing only untrusted guest assets."""
    if destination.exists():
        shutil.rmtree(destination)
    destination.mkdir(parents=True, exist_ok=True)
    (destination / "install-node.sh").write_text(node_install_script(), encoding="utf-8")
    shutil.copy2(ROOT / "native/azure_guest/Dockerfile", destination / "Dockerfile")
    for name in ("desktop.py", "browser_guest.py", "browser_driver.py", "ocu_guest.py"):
        shutil.copy2(ROOT / "native" / name, destination / name)
    tools_dir = destination / "tools"
    tools_dir.mkdir(parents=True, exist_ok=True)
    for name in ("package.json", "package-lock.json"):
        shutil.copy2(ROOT / "native/src/moyai/tools" / name, tools_dir / name)
    for path in sorted((ROOT / "native/skills").rglob("*")):
        if path.is_file() and "__pycache__" not in path.parts:
            rel = path.relative_to(ROOT / "native")
            target = destination / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(path, target)

    hasher = hashlib.sha256()
    for file_path in sorted(p for p in destination.rglob("*") if p.is_file()):
        hasher.update(str(file_path.relative_to(destination)).encode("utf-8"))
        hasher.update(b"\0")
        hasher.update(file_path.read_bytes())
    return hasher.hexdigest()


def register_disk_image(
    *,
    subscription_id: str,
    resource_group: str,
    location: str,
    sandbox_group: str,
    base_image: str,
    name: str | None = None,
    managed_identity_resource_id: str | None = None,
    endpoint: str | None = None,
) -> dict[str, Any]:
    """Convert an OCI image in ACR/public registry into a bootable ACA Sandbox DiskImage."""
    credential = DefaultAzureCredential()
    resolved_endpoint = (endpoint or endpoint_for_region(location)).rstrip("/")
    client = SandboxGroupClient(
        resolved_endpoint,
        credential,
        subscription_id=subscription_id,
        resource_group=resource_group,
        sandbox_group=sandbox_group,
    )
    try:
        poller = client.begin_create_disk_image(
            base_image,
            name=name,
            managed_identity_resource_id=managed_identity_resource_id,
        )
        disk = poller.result()
        status = getattr(getattr(disk, "status", None), "state", None)
        return {"disk_id": disk.id, "name": getattr(disk, "name", name), "status": status}
    finally:
        client.close()
        credential.close()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--context-dir", type=Path, default=ROOT / ".data/azure-guest-context")
    parser.add_argument("--register", action="store_true", help="Register OCI image as an ACA Sandbox DiskImage")
    parser.add_argument("--subscription-id")
    parser.add_argument("--resource-group")
    parser.add_argument("--location")
    parser.add_argument("--sandbox-group")
    parser.add_argument("--base-image", help="ACR or public OCI image URI (e.g. myacr.azurecr.io/moyai-guest:v1)")
    parser.add_argument("--name", default="moyai-native-workspace")
    parser.add_argument("--managed-identity-resource-id", help="ARM ID of Managed Identity with AcrPull on the SandboxGroup")
    parser.add_argument("--endpoint", help="Optional custom data-plane endpoint")
    args = parser.parse_args()

    digest = stage_context(args.context_dir)
    print(json.dumps({"context_dir": str(args.context_dir), "sha256": digest}))
    if args.register:
        missing = [
            flag for flag, val in (
                ("--subscription-id", args.subscription_id),
                ("--resource-group", args.resource_group),
                ("--location", args.location),
                ("--sandbox-group", args.sandbox_group),
                ("--base-image", args.base_image),
            ) if not val
        ]
        if missing:
            parser.error(f"--register requires {', '.join(missing)}")
        result = register_disk_image(
            subscription_id=args.subscription_id,
            resource_group=args.resource_group,
            location=args.location,
            sandbox_group=args.sandbox_group,
            base_image=args.base_image,
            name=args.name,
            managed_identity_resource_id=args.managed_identity_resource_id,
            endpoint=args.endpoint,
        )
        print(json.dumps(result))


if __name__ == "__main__":
    main()

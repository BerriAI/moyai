"""One build context for the Lambda and Kubernetes workspace transports."""
from __future__ import annotations

import json
import subprocess
from dataclasses import dataclass
from pathlib import Path

from moyai.coding_image import node_install_script
from moyai.desktop_bundle import read_bundle, revision
from moyai.guest_contracts import GUEST_PROTOCOL

ROOT = Path(__file__).resolve().parents[1]
BASE_IMAGES = {
    "debian": "public.ecr.aws/docker/library/python:3.13-slim",
    "ubuntu": (
        "public.ecr.aws/docker/library/ubuntu:24.04"
        "@sha256:562111b88caa79c71391c0c4d3c2114a7d5c35915c20561fd893cb1e07929e6b"
    ),
}
ARCHITECTURES = {"arm64": "ARM_64", "amd64": "X86_64"}


@dataclass(frozen=True)
class WorkspaceImage:
    # Preserve existing programmatic callers; the new Lambda CLI recommends
    # Ubuntu/nonroot explicitly. Existing checkpoints retain their pinned image.
    distribution: str = "debian"
    user: str = "root"
    transport: str = "lambda"
    guest_agent: bool = False

    def __post_init__(self):
        if self.distribution not in BASE_IMAGES:
            raise ValueError("Workspace distribution must be debian or ubuntu")
        if self.user not in {"root", "nonroot"}:
            raise ValueError("Workspace user must be root or nonroot")
        if self.transport not in {"lambda", "kubernetes"}:
            raise ValueError("Unknown workspace transport")
        if self.transport == "kubernetes" and self.user != "root":
            raise ValueError("The Kubernetes provider currently requires its root workspace image")
        if self.guest_agent and (self.transport != "lambda" or self.distribution != "ubuntu"):
            raise ValueError("The protected guest agent requires the Lambda Ubuntu image")

    @property
    def port(self) -> int:
        return 8443 if self.transport == "kubernetes" else 80 if self.user == "root" else 8080

    def files(self) -> dict[str, bytes]:
        files = {"install-node.sh": node_install_script().encode()}
        for name in ("service.py", "checkpoint.py", "workspace_runtime.py"):
            files[name] = (ROOT / "native/lambda_guest" / name).read_bytes()
        desktop = read_bundle(ROOT / "native")
        files.update(desktop)
        files["desktop.version"] = revision(desktop).encode("ascii")
        for name in ("package.json", "package-lock.json"):
            files["tools/" + name] = (ROOT / "native/src/moyai/tools" / name).read_bytes()
        for path in sorted((ROOT / "native/skills").rglob("*")):
            if path.is_file() and "__pycache__" not in path.parts:
                files[path.relative_to(ROOT / "native").as_posix()] = path.read_bytes()
        files["transport.py"] = (
            (ROOT / "native/kubernetes_guest/service.py").read_bytes()
            if self.transport == "kubernetes"
            else b"import service\n\nservice.main()\n"
        )
        # Dockerfile ARG defaults are the only generated image instructions.
        # Both providers consume the same dependency installation and guest code.
        defaults = {
            "PYTHON_IMAGE": BASE_IMAGES[self.distribution],
            "WORKSPACE_USER": "root" if self.user == "root" else "moyai",
            "RUNTIME_USER": "root" if self.guest_agent or self.user == "root" else "moyai",
            "RUNTIME_STAGE": "agent-runtime" if self.guest_agent else "workspace-runtime",
            "GUEST_PORT": str(self.port),
        }
        source = (ROOT / "native/lambda_guest/Dockerfile").read_text()
        for name, value in defaults.items():
            marker = next(line for line in source.splitlines() if line.startswith("ARG " + name + "="))
            source = source.replace(marker, f"ARG {name}={value}", 1)
        files["Dockerfile"] = source.encode()
        files["workspace.json"] = json.dumps({
            "distribution": self.distribution, "uid": 0 if self.user == "root" else 10001,
            **({"guest_protocol": GUEST_PROTOCOL} if self.guest_agent else {}),
        }).encode()
        files["guest-agent/requirements.txt"] = b""
        if self.guest_agent:
            # uv owns dependency selection, platform markers and hashes. Do not
            # maintain another lock or manually walk transitive dependencies.
            exported = subprocess.run(
                [
                    "uv", "export", "--locked", "--package", "moyai-pydantic", "--only-group", "guest",
                    "--no-emit-workspace", "--no-header",
                ],
                cwd=ROOT, check=True, capture_output=True,
            )
            files["guest-agent/requirements.txt"] = exported.stdout
            for module in (
                "__init__", "guest_agent", "guest_agent_spec", "guest_contracts", "guest_worker",
                "guest_workflow", "delegation_limits", "temporal_identity",
            ):
                files[f"guest-agent/moyai/{module}.py"] = (
                    ROOT / "native/src/moyai" / f"{module}.py"
                ).read_bytes()
        return files


DEFAULT_IMAGE = WorkspaceImage()

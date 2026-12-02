"""One build context for the Lambda and Kubernetes workspace transports."""
from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path

from moyai.coding_image import node_install_script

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

    def __post_init__(self):
        if self.distribution not in BASE_IMAGES:
            raise ValueError("Workspace distribution must be debian or ubuntu")
        if self.user not in {"root", "nonroot"}:
            raise ValueError("Workspace user must be root or nonroot")
        if self.transport not in {"lambda", "kubernetes"}:
            raise ValueError("Unknown workspace transport")
        if self.transport == "kubernetes" and self.user != "root":
            raise ValueError("The Kubernetes provider currently requires its root workspace image")

    @property
    def port(self) -> int:
        return 8443 if self.transport == "kubernetes" else 80 if self.user == "root" else 8080

    def files(self) -> dict[str, bytes]:
        files = {"install-node.sh": node_install_script().encode()}
        for name in ("service.py", "checkpoint.py"):
            files[name] = (ROOT / "native/lambda_guest" / name).read_bytes()
        for name in ("desktop.py", "browser_guest.py", "browser_driver.py", "ocu_guest.py"):
            files[name] = (ROOT / "native" / name).read_bytes()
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
            "GUEST_PORT": str(self.port),
        }
        source = (ROOT / "native/lambda_guest/Dockerfile").read_text()
        for name, value in defaults.items():
            marker = next(line for line in source.splitlines() if line.startswith("ARG " + name + "="))
            source = source.replace(marker, f"ARG {name}={value}", 1)
        files["Dockerfile"] = source.encode()
        files["workspace.json"] = json.dumps({
            "distribution": self.distribution, "uid": 0 if self.user == "root" else 10001,
        }).encode()
        return files


DEFAULT_IMAGE = WorkspaceImage()

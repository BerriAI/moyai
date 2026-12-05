"""An OCI workspace with separate user, process, mount and network namespaces.

Only the trusted supervisor invokes Podman. A dedicated UID/GID range maps
workspace root away from both the supervisor and the protected agent. The
container's mounted filesystem is the only input to the checkpoint service.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess

WORKSPACE_UID = 10001
AGENT_UID = 10002
CONTAINER = "moyai-workspace"
IMAGE = "localhost/moyai-workspace:bundled"
STORAGE = Path("/var/lib/moyai-workspace/storage")
STATE = Path("/run/moyai-workspace")


class PodmanWorkspace:
    def __init__(self, uid: int):
        if uid not in (0, WORKSPACE_UID):
            raise ValueError("Unsupported workspace user")
        self.uid = uid

    @staticmethod
    def argv(*args: str) -> list[str]:
        return [
            "/usr/bin/env", "-i", "--chdir=/", "HOME=/root", "PATH=/usr/sbin:/usr/bin:/sbin:/bin",
            "/usr/bin/podman", "--root", str(STORAGE), "--runroot", str(STATE),
            "--storage-driver=vfs", "--cgroup-manager=cgroupfs", *args,
        ]

    def call(self, *args: str, timeout: int = 60, image_setup: bool = False) -> str:
        completed = subprocess.run(self.argv(*args), capture_output=True, text=True, timeout=timeout)
        if completed.returncode:
            # Image preparation runs before the first session or credential.
            detail = completed.stderr.strip()[:2048] if image_setup else ""
            raise RuntimeError(f"Workspace runtime {args[0]} exited {completed.returncode}. {detail}".rstrip())
        return completed.stdout.strip()

    def prepare(self) -> Path:
        if os.geteuid() != 0:
            raise RuntimeError("The workspace supervisor requires its image identity")
        if not self.call("images", "--quiet", IMAGE):
            self.call("import", "/opt/moyai-workspace.tar.gz", IMAGE, timeout=600, image_setup=True)
        if not self.call("ps", "--all", "--quiet", "--filter", f"name=^{CONTAINER}$"):
            self.call(
                "create", "--name", CONTAINER, "--hostname", "moyai", "--pull=never",
                "--userns=auto:size=65536", "--cgroups=disabled", "--http-proxy=false",
                "--network=slirp4netns:allow_host_loopback=false", "--security-opt=no-new-privileges",
                "--env-file", "/etc/moyai-desktop.env", "--env", f"HOME={'/root' if self.uid == 0 else '/home/moyai'}",
                "--user", str(self.uid), "--workdir=/workspace", IMAGE, "/usr/bin/sleep", "infinity",
                timeout=600, image_setup=True,
            )
        config = json.loads(self.call("inspect", "--format", "{{json .HostConfig.IDMappings}}", CONTAINER))
        expected = ["0:524288:65536"]
        if not isinstance(config, dict) or config.get("UidMap") != expected or config.get("GidMap") != expected:
            raise RuntimeError("Workspace is missing its dedicated user namespace")
        root = Path(self.call("mount", CONTAINER)).resolve(strict=True)
        if not root.is_relative_to(STORAGE) or root == STORAGE or not root.is_dir():
            raise RuntimeError("Unexpected workspace filesystem mount")
        return root

    def start(self) -> None:
        state = self.call("inspect", "--format", "{{.State.Status}}", CONTAINER)
        if state in {"configured", "created"}:
            self.call("start", CONTAINER)
        elif state != "running":
            raise RuntimeError("Workspace container is unavailable")

    def command(self, command: list[str], env: dict[str, str]) -> list[str]:
        return self.argv(
            "exec", "--user", str(self.uid), "--workdir=/workspace",
            *(option for key, value in env.items() for option in ("--env", f"{key}={value}")),
            "--", CONTAINER, *command,
        )

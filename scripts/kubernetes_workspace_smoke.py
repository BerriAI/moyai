"""Exercise the built guest's real TLS, authentication and command endpoints.

This is a container smoke test with synthetic transport credentials, not EKS
isolation or a substitute for actual Moyai application E2E qualification.
"""
from __future__ import annotations

import argparse
import base64
import json
import secrets
import ssl
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path
from uuid import uuid4


def run(image: str, output: Path) -> None:
    container = "moyai-workspace-smoke-" + uuid4().hex[:12]
    with tempfile.TemporaryDirectory(prefix="moyai-workspace-") as directory:
        transport = Path(directory)
        subprocess.run([
            "openssl", "req", "-x509", "-newkey", "ed25519", "-nodes",
            "-keyout", str(transport / "tls.key"), "-out", str(transport / "tls.crt"),
            "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1",
        ], check=True, capture_output=True)
        token, pod_uid = secrets.token_urlsafe(32), str(uuid4())
        (transport / "token").write_text(token)
        (transport / "pod-uid").write_text(pod_uid)
        try:
            subprocess.run([
                "docker", "run", "--detach", "--name", container,
                "--publish", "127.0.0.1::8443",
                "--mount", f"type=bind,src={transport},dst=/run/moyai-transport,readonly",
                "--env", "MOYAI_GUEST_POD_UID=" + pod_uid,
                "--env", "MOYAI_GUEST_IDLE_TIMEOUT=300", image,
            ], check=True, capture_output=True)
            port = subprocess.check_output(["docker", "port", container, "8443/tcp"], text=True).strip()
            context = ssl.create_default_context(cafile=str(transport / "tls.crt"))
            opener = urllib.request.build_opener(
                urllib.request.ProxyHandler({}), urllib.request.HTTPSHandler(context=context),
            )

            def request(path, body=None, *, authenticated=True):
                headers = {"Content-Type": "application/json"}
                if authenticated:
                    headers["X-Moyai-Sandbox-Token"] = token
                req = urllib.request.Request(
                    "https://" + port + path,
                    data=json.dumps(body).encode() if body is not None else None,
                    headers=headers,
                )
                with opener.open(req, timeout=10) as response:
                    return json.load(response)

            deadline = time.monotonic() + 240
            while True:
                try:
                    if request("/health", authenticated=False)["bootstrapped"]:
                        break
                except (OSError, ValueError, KeyError):
                    pass
                if time.monotonic() >= deadline:
                    raise RuntimeError("Workspace did not become ready") from None
                time.sleep(1)
            try:
                request("/health", {}, authenticated=False)
            except urllib.error.HTTPError as error:
                if error.code != 401:
                    raise RuntimeError("Unexpected authentication status") from None
            else:
                raise RuntimeError("Workspace accepted an unauthenticated request")
            operation = uuid4().hex
            request("/initialize", {"id": operation})
            deadline = time.monotonic() + 60
            while True:
                result = request("/job", {"id": operation})
                if result["state"] == "done":
                    break
                if result["state"] == "failed" or time.monotonic() >= deadline:
                    raise RuntimeError("Workspace initialization failed")
                time.sleep(.2)
            command = uuid4().hex
            request("/command", {
                "id": command,
                "command": ["bash", "-lc", "node --version && git --version && printf WORKSPACE_SMOKE_OK"],
                "timeout": 30,
            })
            deadline = time.monotonic() + 45
            while True:
                result = request("/command/read", {"id": command})
                if result["state"] == "done":
                    break
                if time.monotonic() >= deadline:
                    raise RuntimeError("Workspace command timed out")
                time.sleep(.2)
            stdout = base64.b64decode(result["stdout"]).decode()
            if result["exit_code"] != 0 or "WORKSPACE_SMOKE_OK" not in stdout:
                raise RuntimeError("Workspace tool execution failed")
            evidence = {
                "image": image, "tls": "verified", "unauthenticated": 401,
                "initialized": True, "exit_code": result["exit_code"], "stdout": stdout,
            }
            output.parent.mkdir(parents=True, exist_ok=True)
            output.write_text(json.dumps(evidence, indent=2) + "\n")
            print(json.dumps(evidence))
        finally:
            subprocess.run(["docker", "rm", "--force", container], capture_output=True, check=False)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("image")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    run(args.image, args.output)

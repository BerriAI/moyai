"""Exercise real guest identity, commands, browser and filesystem recovery.

This container check supplements the actual-app AWS acceptance run. It does not
claim to test AWS isolation, IAM, networking or model behavior.
"""
from __future__ import annotations

import argparse
import base64
import json
import subprocess
import tempfile
import time
import urllib.request
from contextlib import contextmanager
from pathlib import Path
from uuid import uuid4


@contextmanager
def computer(image: str, port: int):
    name = "moyai-lambda-smoke-" + uuid4().hex[:12]
    try:
        subprocess.run([
            "docker", "run", "--detach", "--name", name,
            "--publish", f"127.0.0.1::{port}", image,
        ], check=True, capture_output=True)
        address = subprocess.check_output(["docker", "port", name, f"{port}/tcp"], text=True).strip()
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

        def request(path, body=None):
            req = urllib.request.Request(
                "http://" + address + path, headers={"Content-Type": "application/json"},
                data=None if body is None else json.dumps(body).encode(),
            )
            with opener.open(req, timeout=10) as response:
                return json.load(response)

        deadline = time.monotonic() + 240
        while True:
            try:
                request("/health")
                break
            except (OSError, ValueError):
                if time.monotonic() >= deadline:
                    raise RuntimeError("Guest did not become ready") from None
                time.sleep(.5)
        request("/bootstrap", {})
        while True:
            try:
                if request("/health")["bootstrapped"]:
                    break
            except (OSError, ValueError):
                pass
            if time.monotonic() >= deadline:
                raise RuntimeError("Guest did not finish bootstrap")
            time.sleep(.2)
        yield name, request
    finally:
        subprocess.run(["docker", "rm", "--force", name], capture_output=True, check=False)


def job(request, path, **body):
    identity = uuid4().hex
    request(path, {"id": identity, **body})
    deadline = time.monotonic() + 180
    while True:
        value = request("/job", {"id": identity})
        if value["state"] == "done":
            return identity, value["result"]
        if value["state"] == "failed" or time.monotonic() >= deadline:
            raise RuntimeError(f"Guest {path} failed: {value}")
        time.sleep(.2)


def command(request, argv):
    identity = uuid4().hex
    request("/command", {"id": identity, "command": argv, "timeout": 120})
    deadline = time.monotonic() + 150
    while True:
        value = request("/command/read", {"id": identity})
        if value["state"] == "done":
            stdout = base64.b64decode(value["stdout"]).decode()
            if value["exit_code"]:
                raise RuntimeError("Guest command failed: " + base64.b64decode(value["stderr"]).decode() + stdout)
            return stdout
        if time.monotonic() >= deadline:
            raise RuntimeError("Guest command timed out")
        time.sleep(.2)


def run(image: str, user: str, output: Path):
    uid, port = (0, 80) if user == "root" else (10001, 8080)
    with tempfile.TemporaryDirectory(prefix="moyai-lambda-smoke-") as directory:
        archive = Path(directory) / "checkpoint.tar.gz"
        with computer(image, port) as (name, request):
            job(request, "/initialize")
            probe = json.loads(command(request, ["python", "-c", """
import json,os,platform,pathlib
target=pathlib.Path('/etc/moyai-root-probe')
try:
    target.write_text('root mode')
    privileged=True
except PermissionError:
    privileged=False
print(json.dumps({'uid':os.geteuid(),'machine':platform.machine(),
 'os':platform.freedesktop_os_release()['ID'],'root_write':privileged,
 'no_new_privs':next(x.split(':')[1].strip() for x in pathlib.Path('/proc/self/status').read_text().splitlines() if x.startswith('NoNewPrivs:'))}))
"""]))
            assert probe["uid"] == uid and probe["os"] == "ubuntu"
            assert probe["root_write"] == (uid == 0)
            if uid:
                assert probe["no_new_privs"] == "1"
            command(request, ["bash", "-lc",
                ("uv venv /workspace/venv && uv pip install --python /workspace/venv/bin/python six==1.17.0"
                " && printf WORKSPACE_RESTORED > /workspace/proof"
                " && printf HOME_RESTORED > \"$HOME/proof\"")])
            browser = json.loads(command(request, [
                "python", "/opt/moyai/desktop.py", json.dumps({
                    "action": "browser", "command": {"action": "open", "url": "data:text/html,<title>Workspace smoke</title>"},
                }),
            ]))
            assert "error" not in browser
            checkpoint, result = job(request, "/checkpoint", timeout=180)
            subprocess.run(["docker", "cp", f"{name}:/var/lib/moyai-runtime/operations/{checkpoint}/archive.tar.gz", str(archive)],
                           check=True, capture_output=True)
            request("/checkpoint/finish", {"id": checkpoint})
        # Exercise the real restore implementation in a fresh, identical image.
        # S3 transport and application recovery are covered by the AWS E2E run.
        with computer(image, port) as (name, request):
            with archive.open("rb") as source:
                subprocess.run(["docker", "exec", "-i", name, "sh", "-c",
                                "cat > /var/lib/moyai-runtime/restore.tar.gz"],
                               stdin=source, check=True, capture_output=True)
            subprocess.run(["docker", "exec", name, "python", "-c",
                ("import sys;from pathlib import Path;sys.path.insert(0,'/opt/moyai-lambda');import service,checkpoint;"
                "service.prepare();checkpoint.restore(Path('/var/lib/moyai-runtime/restore.tar.gz'),"
                f"expected_sha256={result['sha256']!r})")], check=True, capture_output=True)
            job(request, "/initialize")
            restored = command(request, ["bash", "-lc",
                ("cat /workspace/proof \"$HOME/proof\""
                " && /workspace/venv/bin/python -c 'import six; print(six.__version__)'")])
            assert "WORKSPACE_RESTORED" in restored and "HOME_RESTORED" in restored and "1.17.0" in restored
    evidence = {"image": image, "identity": probe, "browser": "passed", "checkpoint_restore": "passed"}
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(evidence, indent=2) + "\n")
    print(json.dumps(evidence))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("image")
    parser.add_argument("--user", choices=["root", "nonroot"], required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    run(args.image, args.user, args.output)

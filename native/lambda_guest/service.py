"""Command and checkpoint transport for the native Pydantic workspace.

Port 80 must stay behind AWS authenticated MicroVM ingress. Guest runners receive
only incarnation-scoped broker and Temporal credentials in /run, never host keys.
"""
import ctypes
import hashlib
import hmac
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from uuid import UUID

import checkpoint

ROOT = Path("/var/lib/moyai-runtime")
LOCK = threading.RLock()
JOBS = {}
PROCESSES = {}
FROZEN = {}
BUSY = None
ACTIVE = set()
BOOTSTRAPPED = sys.argv[1:] == ["bootstrapped"]
CACHE = checkpoint.ContentCache()
MAX_ARCHIVE = 4 * 1024**3
AGENT_DIRECTORY = Path("/run/moyai")
WORKSPACE = None
CHECKPOINT_ROOT = Path("/")
AGENT_PROTOCOL = None
AGENT_PROFILES = ()
TRANSPORT_TOKEN = Path("/run/moyai-transport-token")


def identity(value):
    if not isinstance(value, str) or len(value) != 32:
        raise ValueError("Invalid operation identity")
    canonical = UUID(hex=value).hex
    if value != canonical:
        raise ValueError("Invalid operation identity")
    return canonical


def atomic(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(value))
    temporary.replace(path)


def process_state(pid):
    try:
        fields = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
        return fields[19], fields[0]
    except (FileNotFoundError, ProcessLookupError):
        return None, None


def thaw():
    for pid, started in list(FROZEN.items()):
        if process_state(pid)[0] == started:
            try:
                os.kill(pid, signal.SIGCONT)
            except ProcessLookupError:
                pass
    FROZEN.clear()


def freeze():
    """The subreaper owns even double-forked commands; AWS daemons stay live."""
    try:
        for _ in range(30):
            processes = {}
            for path in Path("/proc").iterdir():
                if not path.name.isdigit():
                    continue
                try:
                    fields = (path / "stat").read_text().rsplit(")", 1)[1].split()
                    processes[int(path.name)] = (int(fields[1]), fields[19], fields[0])
                except (FileNotFoundError, ProcessLookupError):
                    continue
            owned = {os.getpid()}
            while True:
                children = {pid for pid, (parent, _, _) in processes.items() if parent in owned}
                if children <= owned:
                    break
                owned |= children
            changed = False
            for pid in owned - {os.getpid()}:
                _, started, state = processes[pid]
                if state != "Z" and pid not in FROZEN:
                    FROZEN[pid] = started
                    try:
                        os.kill(pid, signal.SIGSTOP)
                        changed = True
                    except ProcessLookupError:
                        pass
            if not changed and all(process_state(pid)[1] in {None, "T", "t", "Z"} for pid in FROZEN):
                return
            time.sleep(.02)
        raise RuntimeError("Commands did not quiesce")
    except BaseException:
        thaw()
        raise


def transfer(url, path, *, upload=False, checksum=None):
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args):
            return None
    if not url.startswith("https://"):
        raise ValueError("Transfer requires HTTPS")
    opener = urllib.request.build_opener(NoRedirect())
    if upload:
        with path.open("rb") as stream:
            request = urllib.request.Request(url, data=stream, method="PUT", headers={
                "Content-Length": str(path.stat().st_size),
                "x-amz-checksum-sha256": checksum, "x-amz-server-side-encryption": "AES256",
            })
            with opener.open(request, timeout=60) as response:
                if response.status != 200:
                    raise RuntimeError("Upload failed")
    else:
        with opener.open(url, timeout=60) as response, path.open("wb") as stream:
            size = 0
            while chunk := response.read(1024 * 1024):
                size += len(chunk)
                if size > MAX_ARCHIVE:
                    raise ValueError("Archive exceeds limit")
                stream.write(chunk)


def receipt(job_id, value):
    JOBS[job_id] = value
    atomic(ROOT / "operations" / job_id / "receipt.json", value)


def perform(path, body):
    global BUSY
    job_id = identity(body["id"])
    directory = ROOT / "operations" / job_id
    try:
        if path == "/initialize":
            restored = body.get("restore")
            if restored:
                archive = directory / "restore.tar.gz"
                transfer(restored["url"], archive)
                if archive.stat().st_size != restored["size"]:
                    raise ValueError("Archive length mismatch")
                checkpoint.restore(archive, root=CHECKPOINT_ROOT, expected_sha256=restored["sha256"])
                archive.unlink()
            if WORKSPACE is not None:
                WORKSPACE.start()
            atomic(ROOT / "initialized.json", {"id": job_id})
            result = {"ready": True}
        elif path == "/checkpoint":
            freeze()
            def progress(value):
                with LOCK:
                    if JOBS[job_id]["state"] == "running":
                        JOBS[job_id]["progress"] = value
            result = checkpoint.pack(
                directory / "archive.tar.gz", root=CHECKPOINT_ROOT, baseline_path=checkpoint.BASELINE,
                max_bytes=MAX_ARCHIVE, content_cache=CACHE, progress=progress,
            )
        elif path == "/upload":
            archive = ROOT / "operations" / identity(body["checkpoint"]) / "archive.tar.gz"
            transfer(body["url"], archive, upload=True, checksum=body["checksum"])
            result = {"uploaded": True}
        else:
            raise ValueError("Unknown operation")
        with LOCK:
            if JOBS[job_id]["state"] != "failed":
                receipt(job_id, {"state": "done", "result": result})
            if path == "/initialize":
                BUSY = None
    except BaseException as error:
        with LOCK:
            receipt(job_id, {"state": "failed", "error": type(error).__name__})
            if path == "/upload" and BUSY:
                JOBS[BUSY] = {"state": "failed", "error": "UploadFailed"}
    finally:
        with LOCK:
            ACTIVE.discard(job_id)
            if not ACTIVE and BUSY and JOBS.get(BUSY, {}).get("state") == "failed" and path != "/initialize":
                thaw()
                BUSY = None


def expire(job_id, timeout):
    time.sleep(timeout)
    with LOCK:
        if BUSY == job_id:
            receipt(job_id, {"state": "failed", "error": "CheckpointExpired"})
            if not ACTIVE:
                thaw()


def start_job(path, body):
    global BUSY
    job_id = identity(body["id"])
    saved = ROOT / "operations" / job_id / "receipt.json"
    if job_id in JOBS:
        return JOBS[job_id]
    if saved.exists():
        return json.loads(saved.read_text())
    if path == "/initialize" and (ROOT / "initialized.json").exists():
        if json.loads((ROOT / "initialized.json").read_text())["id"] != job_id:
            raise RuntimeError("VM belongs to another launch")
        return {"state": "done", "result": {"ready": True}}
    if path == "/upload":
        if BUSY != body["checkpoint"] or JOBS[BUSY]["state"] != "done":
            raise RuntimeError("Checkpoint not ready")
    elif BUSY:
        raise RuntimeError("Workspace busy")
    else:
        BUSY = job_id
    receipt(job_id, {"state": "failed", "error": "UncertainOperation"})
    JOBS[job_id] = {"state": "running"}
    ACTIVE.add(job_id)
    threading.Thread(target=perform, args=(path, body), daemon=True).start()
    if path == "/checkpoint":
        threading.Thread(target=expire, args=(job_id, min(body["timeout"], 900)), daemon=True).start()
    return {"state": "running"}


def stop_process(job_id):
    process = PROCESSES.get(job_id)
    if process and process.poll() is None:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass


def workspace_process(body, stdio):
    argv = body["command"]
    if not isinstance(argv, list) or not argv or not all(isinstance(arg, str) for arg in argv):
        raise ValueError("Workspace commands require an argument vector")
    if WORKSPACE is not None:
        return subprocess.Popen(
            WORKSPACE.command(argv, body.get("env", {})), cwd="/", env={"PATH": "/usr/sbin:/usr/bin:/sbin:/bin"},
            **stdio,
        )
    # A legacy VM is itself the workspace. Run as its image user; neither a
    # requested program nor its descendants may gain privileges through exec.
    return subprocess.Popen(
        ["/usr/bin/setpriv", "--no-new-privs", "--", *argv], cwd="/workspace",
        env={**os.environ, **body.get("env", {})}, **stdio,
    )


def agent_argv(config_path):
    return [sys.executable, "-m", "moyai.guest_worker", str(config_path)]


def agent_process(config_path, stdio):
    from workspace_runtime import AGENT_UID

    if WORKSPACE is None:
        raise RuntimeError("The agent requires an isolated workspace")
    return subprocess.Popen(
        agent_argv(config_path), cwd="/home/agent",
        env={"PATH": os.environ["PATH"], "PYTHONPATH": "/opt/moyai-agent",
             "PYTHONNOUSERSITE": "1", "HOME": "/home/agent"},
        user=AGENT_UID, group=AGENT_UID, extra_groups=(), **stdio,
    )


def command(body, *, agent_config=None):
    job_id = identity(body["id"])
    directory = ROOT / "commands" / job_id
    fingerprint = hashlib.sha256(json.dumps(
        [{"id": job_id, "command": agent_argv(agent_config)}, "protected-agent"] if agent_config is not None else body,
        sort_keys=True,
    ).encode()).hexdigest()
    saved = directory / "receipt.json"
    if saved.exists():
        value = json.loads(saved.read_text())
        if value["fingerprint"] != fingerprint:
            raise ValueError("Command identity collision")
        return value
    directory.mkdir(parents=True, exist_ok=True)
    atomic(saved, {"fingerprint": fingerprint, "state": "uncertain"})
    with (directory / "stdout").open("wb") as stdout, (directory / "stderr").open("wb") as stderr:
        stdio = {"stdin": subprocess.DEVNULL, "stdout": stdout, "stderr": stderr, "start_new_session": True}
        try:
            process = agent_process(agent_config, stdio) if agent_config is not None else workspace_process(body, stdio)
        except FileNotFoundError:
            atomic(saved, {"fingerprint": fingerprint, "state": "done", "exit_code": 127})
            return {"state": "done"}
    PROCESSES[job_id] = process
    def wait():
        timed_out = False
        try:
            code = process.wait(timeout=body.get("timeout"))
        except subprocess.TimeoutExpired:
            timed_out = True
            stop_process(job_id)
            code = process.wait()
        atomic(saved, {"fingerprint": fingerprint, "state": "done", "exit_code": code, "timed_out": timed_out})
    threading.Thread(target=wait, daemon=True).start()
    return {"state": "running"}


def bootstrap_agent(body):
    """Push scoped credentials through authenticated control, not command env."""
    from workspace_runtime import AGENT_UID

    from moyai.guest_worker import GuestWorkerConfig

    if WORKSPACE is None:
        raise RuntimeError("The agent requires an isolated workspace")

    config = GuestWorkerConfig.model_validate(body)
    if config.local_rehearsal:
        raise ValueError("A remote VM cannot use a local rehearsal configuration")
    job_id = config.incarnation.hex
    if (AGENT_DIRECTORY / f"{job_id}.stopped").exists():
        raise RuntimeError("Guest incarnation has been stopped")
    directory = AGENT_DIRECTORY / job_id
    # Only the supervisor can replace a bootstrap file or change its parent.
    directory.mkdir(mode=0o710, parents=True, exist_ok=True)
    os.chown(directory, 0, AGENT_UID)
    path = directory / "bootstrap.json"
    if path.exists():
        previous = GuestWorkerConfig.model_validate_json(path.read_bytes())
        excluded = {"broker_token", "temporal_token"}
        if previous.model_dump(exclude=excluded) != config.model_dump(exclude=excluded):
            raise ValueError("Guest bootstrap identity changed")
    with tempfile.NamedTemporaryFile(mode="w", dir=directory, delete=False) as handle:
        temporary = Path(handle.name)
        try:
            handle.write(config.private_json())
            handle.flush()
            os.fchown(handle.fileno(), 0, AGENT_UID)
            os.fchmod(handle.fileno(), 0o440)
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)
    return command({"id": job_id}, agent_config=path)


def dispatch(path, body):
    global BUSY
    with LOCK:
        if path == "/health":
            diagnostics = checkpoint.BASELINE.with_suffix(".diagnostics.json")
            return {
                "version": 1, "bootstrapped": BOOTSTRAPPED,
                "protected_agent": WORKSPACE is not None, "guest_protocol": AGENT_PROTOCOL, "guest_profiles": AGENT_PROFILES,
                "image_baseline": json.loads(diagnostics.read_text()) if diagnostics.exists() else None,
            }
        if not BOOTSTRAPPED:
            raise RuntimeError("Bootstrap required")
        if path == "/agent/stop":
            if WORKSPACE is None:
                raise RuntimeError("The agent requires an isolated workspace")
            job_id = identity(body["id"])
            # Under the same lock as bootstrap: a delayed launch or credential
            # refresh cannot revive a stopped incarnation, even after re-exec.
            (AGENT_DIRECTORY / f"{job_id}.stopped").touch(mode=0o600, exist_ok=True)
            bootstrap = AGENT_DIRECTORY / job_id / "bootstrap.json"
            if bootstrap.exists():
                stop_process(job_id)
                bootstrap.unlink()
            return {"ok": True}
        if path == "/job":
            job_id = identity(body["id"])
            return JOBS.get(job_id) or json.loads((ROOT / "operations" / job_id / "receipt.json").read_text())
        if path == "/checkpoint/finish":
            if BUSY == identity(body["id"]):
                if ACTIVE:
                    raise RuntimeError("Checkpoint still running")
                thaw()
                shutil.rmtree(ROOT / "operations" / BUSY, ignore_errors=True)
                BUSY = None
            return {"ok": True}
        if path in {"/initialize", "/checkpoint", "/upload"}:
            return start_job(path, body)
        if BUSY or not (ROOT / "initialized.json").exists():
            raise RuntimeError("Workspace is not ready")
        if path == "/agent/bootstrap":
            return bootstrap_agent(body)
        if path == "/command":
            return command(body)
        if path == "/command/stop":
            stop_process(identity(body["id"]))
            return {"ok": True}
        if path == "/command/read":
            directory = ROOT / "commands" / identity(body["id"])
            saved = json.loads((directory / "receipt.json").read_text())
            result = {key: saved[key] for key in ("state", "exit_code", "timed_out") if key in saved}
            import base64
            for stream in ("stdout", "stderr"):
                with (directory / stream).open("rb") as handle:
                    offset = body.get(stream, 0)
                    if type(offset) is not int or offset < 0:
                        raise ValueError("Invalid stream offset")
                    handle.seek(offset)
                    result[stream] = base64.b64encode(handle.read(128 * 1024)).decode()
            if saved["state"] == "uncertain" and body["id"] not in PROCESSES:
                raise RuntimeError("Command outcome uncertain after service restart")
            return result
        raise ValueError("Unknown operation")


def lifecycle(action):
    """Native suspension preserves the interpreter and all command receipts."""
    global CACHE
    with LOCK:
        if action == "suspend":
            os.sync()
        elif action == "resume":
            if not BOOTSTRAPPED or not checkpoint.BASELINE.exists() or not (ROOT / "initialized.json").exists():
                raise RuntimeError("Cannot resume an uninitialized workspace")
            # Revalidate hashes after a wall-clock jump; do not re-exec or clear
            # command/process state. Model credentials stay on the trusted host,
            # and each transport request opens a fresh connection.
            CACHE = checkpoint.ContentCache()
        else:
            raise ValueError("Unknown lifecycle hook")


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, code, value):
        raw = json.dumps(value).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        ready = self.path in {"/health", "/aws/lambda-microvms/runtime/v1/ready"}
        self.reply(200 if ready else 404, {
            "version": 1, "bootstrapped": BOOTSTRAPPED, "protected_agent": WORKSPACE is not None,
        })

    def do_POST(self):
        if self.path == "/aws/lambda-microvms/runtime/v1/ready":
            return self.reply(200, {"ready": True})
        if self.path in {"/aws/lambda-microvms/runtime/v1/suspend", "/aws/lambda-microvms/runtime/v1/resume"}:
            try:
                lifecycle(self.path.rsplit("/", 1)[1])
            except Exception:
                return self.reply(503, {"error": "Workspace lifecycle hook failed"})
            return self.reply(200, {"ready": True})
        if WORKSPACE is not None:
            token = self.headers.get("X-Moyai-Sandbox-Token", "")
            if self.path == "/bootstrap" and not BOOTSTRAPPED:
                try:
                    bind_transport(token)
                except (ValueError, PermissionError):
                    return self.reply(401, {"error": "Unauthorized"})
            elif not TRANSPORT_TOKEN.exists() or not hmac.compare_digest(
                token, TRANSPORT_TOKEN.read_text(),
            ):
                return self.reply(401, {"error": "Unauthorized"})
        if self.path == "/bootstrap":
            self.reply(200, {"ok": True})
            self.wfile.flush()
            if not BOOTSTRAPPED:
                os.execv(sys.executable, [sys.executable, __file__, "bootstrapped"])
            return
        try:
            length = int(self.headers.get("Content-Length", 0))
            if not 0 < length <= 2 * 1024 * 1024:
                return self.reply(413, {"error": "Request too large"})
            self.connection.settimeout(30)
            self.reply(200, dispatch(self.path, json.loads(self.rfile.read(length))))
        except FileNotFoundError:
            self.reply(404, {"error": "Operation not found"})
        except Exception:
            self.reply(409, {"error": "Workspace operation failed"})


def bind_transport(token):
    """Bind once, before workspace code starts, through AWS-authenticated ingress."""
    if not 32 <= len(token) <= 128 or not token.isascii():
        raise ValueError("Invalid transport credential")
    with LOCK:
        if TRANSPORT_TOKEN.exists():
            if not hmac.compare_digest(token, TRANSPORT_TOKEN.read_text()):
                raise PermissionError("Transport already belongs to another launch")
            return
        with open(TRANSPORT_TOKEN, "x", opener=lambda name, flags: os.open(name, flags, 0o600)) as handle:
            handle.write(token)


def prepare():
    """Enforce the image's Unix identity before accepting any workspace work."""
    global WORKSPACE, CHECKPOINT_ROOT, AGENT_PROTOCOL, AGENT_PROFILES
    image = json.loads(Path("/etc/moyai-workspace.json").read_text())
    protected = "guest_protocol" in image
    if os.geteuid() != (0 if protected else image["uid"]):
        raise RuntimeError("Workspace process user does not match its pinned image")
    if ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0):
        raise OSError(ctypes.get_errno(), "Could not own guest processes")
    if protected:
        from workspace_runtime import AGENT_UID, PodmanWorkspace

        from moyai.guest_contracts import GUEST_PROTOCOL, SUPPORTED_GUEST_PROFILES

        if image["guest_protocol"] != GUEST_PROTOCOL:
            raise RuntimeError("Guest runner and image protocol do not match")
        AGENT_PROTOCOL = GUEST_PROTOCOL
        AGENT_PROFILES = SUPPORTED_GUEST_PROFILES
        WORKSPACE = PodmanWorkspace(image["uid"])
        # Use the workspace as the archive root for inventory, extraction and
        # resolved-path checks. The supervisor filesystem is never a target.
        CHECKPOINT_ROOT = WORKSPACE.prepare()
        AGENT_DIRECTORY.mkdir(mode=0o710, parents=True, exist_ok=True)
        os.chown(AGENT_DIRECTORY, 0, AGENT_UID)
    else:
        if ctypes.CDLL(None, use_errno=True).prctl(38, 1, 0, 0, 0):
            raise OSError(ctypes.get_errno(), "Could not disable privilege escalation")
        if image["uid"] != 0:
            checkpoint.SCOPES = ("home/moyai", "workspace")
            checkpoint.BASELINE = ROOT / "base.json"
            os.environ.update(HOME="/home/moyai", USER="moyai", LOGNAME="moyai")
    ROOT.mkdir(parents=True, exist_ok=True, mode=0o700)
    if not checkpoint.BASELINE.exists():
        if BOOTSTRAPPED:
            raise RuntimeError("Immutable image baseline missing")
        checkpoint.baseline(root=CHECKPOINT_ROOT, target=checkpoint.BASELINE)


def main():
    prepare()
    ThreadingHTTPServer(("0.0.0.0", int(os.environ.get("MOYAI_GUEST_PORT", "80"))), Handler).serve_forever()


if __name__ == "__main__":
    main()

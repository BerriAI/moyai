"""Command construction checks; isolation itself requires Linux/provider proof."""
import importlib.util
import json
import threading
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest.mock import Mock

import pytest
from test_lambda_lifecycle import guest as guest_fixture

guest = guest_fixture

SOURCE = Path(__file__).parents[1] / "lambda_guest" / "workspace_runtime.py"
spec = importlib.util.spec_from_file_location("workspace_runtime", SOURCE)
assert spec and spec.loader
runtime = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runtime)


@pytest.mark.parametrize("uid", [0, 10001])
def test_commands_cannot_set_outer_runtime_flags_or_environment(uid):
    workspace = runtime.PodmanWorkspace(uid)
    command = ["--privileged", "--user=0", "sh", "-c", "echo test"]
    argv = workspace.command(command, {"LD_PRELOAD": "/workspace/library.so", "HOME": "/root"})
    separator = argv.index("--", argv.index("exec"))
    assert argv[separator + 1:] == [runtime.CONTAINER, *command]
    assert argv[argv.index("exec") + 1:][:2] == ["--user", str(uid)]
    assert "LD_PRELOAD=/workspace/library.so" not in argv[:argv.index("exec")]
    assert argv[:3] == ["/usr/bin/env", "-i", "--chdir=/"]


def test_unknown_workspace_identity_is_refused():
    with pytest.raises(ValueError, match="Unsupported workspace user"):
        runtime.PodmanWorkspace(10002)


@pytest.mark.parametrize("mappings", [
    {},
    {"UidMap": [], "GidMap": []},
    {"UidMap": ["0:524288:65536"], "GidMap": ["0:0:65536"]},
])
def test_preparation_refuses_unmapped_workspace_before_mount(monkeypatch, mappings):
    workspace = runtime.PodmanWorkspace(0)
    monkeypatch.setattr(runtime.os, "geteuid", lambda: 0)
    call = Mock(side_effect=["image", "container", json.dumps(mappings)])
    monkeypatch.setattr(workspace, "call", call)
    with pytest.raises(RuntimeError, match="user namespace"):
        workspace.prepare()
    assert all(invocation.args[0] != "mount" for invocation in call.call_args_list)


def test_bootstrap_requires_isolation_before_writing_credentials(guest, tmp_path, monkeypatch):
    monkeypatch.setattr(guest, "AGENT_DIRECTORY", tmp_path / "credentials")
    with pytest.raises(RuntimeError, match="isolated workspace"):
        guest.bootstrap_agent({})
    assert not (tmp_path / "credentials").exists()


@pytest.fixture
def protected_transport(guest, tmp_path, monkeypatch):
    monkeypatch.setattr(guest, "WORKSPACE", object())
    monkeypatch.setattr(guest, "TRANSPORT_TOKEN", tmp_path / "transport-token")
    server = ThreadingHTTPServer(("127.0.0.1", 0), guest.Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    def request(path, *, token=None):
        connection = HTTPConnection(*server.server_address, timeout=5)
        headers = {"Content-Type": "application/json"}
        if token is not None:
            headers["X-Moyai-Sandbox-Token"] = token
        try:
            connection.request("POST", path, body=b"{}", headers=headers)
            response = connection.getresponse()
            return response.status, json.loads(response.read())
        finally:
            connection.close()

    yield request
    server.shutdown()
    server.server_close()
    thread.join(timeout=5)


@pytest.mark.parametrize("path", ["/bootstrap", "/command", "/agent/bootstrap", "/command/read", "/initialize"])
def test_protected_transport_rejects_missing_or_wrong_token(guest, protected_transport, monkeypatch, path):
    dispatch = Mock(return_value={"ok": True})
    monkeypatch.setattr(guest, "dispatch", dispatch)
    guest.bind_transport("a" * 43)
    for token in (None, "", "b" * 43):
        assert protected_transport(path, token=token) == (401, {"error": "Unauthorized"})
    dispatch.assert_not_called()
    assert guest.TRANSPORT_TOKEN.stat().st_mode & 0o077 == 0


def test_bootstrap_binds_once_and_reuses_token_after_restart(guest, protected_transport, monkeypatch):
    monkeypatch.setattr(guest, "BOOTSTRAPPED", False)
    restart = Mock()
    monkeypatch.setattr(guest.os, "execv", restart)
    assert protected_transport("/bootstrap", token="a" * 43)[0] == 200
    assert guest.TRANSPORT_TOKEN.read_text() == "a" * 43
    assert protected_transport("/bootstrap", token="b" * 43)[0] == 401
    assert guest.TRANSPORT_TOKEN.read_text() == "a" * 43
    # A new interpreter sees the bound credential on disk, not a module global.
    monkeypatch.setattr(guest, "BOOTSTRAPPED", True)
    dispatch = Mock(return_value={"state": "running"})
    monkeypatch.setattr(guest, "dispatch", dispatch)
    assert protected_transport("/command", token="a" * 43) == (200, {"state": "running"})
    dispatch.assert_called_once_with("/command", {})


def test_legacy_workspace_keeps_aws_authenticated_transport(guest, protected_transport, monkeypatch):
    monkeypatch.setattr(guest, "WORKSPACE", None)
    dispatch = Mock(return_value={"state": "running"})
    monkeypatch.setattr(guest, "dispatch", dispatch)
    assert protected_transport("/command") == (200, {"state": "running"})
    dispatch.assert_called_once_with("/command", {})

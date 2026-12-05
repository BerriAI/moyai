import json
import zipfile
from pathlib import Path

import pytest
from botocore.session import Session
from botocore.validate import validate_parameters
from scripts.lambda_image import image_request, package
from scripts.workspace_image import WorkspaceImage

from moyai.coding_image import node_install_script


def test_native_image_package_contains_exact_current_browser_and_guest_sources(tmp_path):
    from moyai.computer import DESKTOP_VERSION
    destination = tmp_path / "image.zip"
    package(destination)
    root = Path(__file__).parents[2]
    with zipfile.ZipFile(destination) as archive:
        assert archive.read("install-node.sh").decode() == node_install_script()
        assert archive.read("desktop.version").decode() == DESKTOP_VERSION
        for name in ("desktop.py", "browser_guest.py", "browser_driver.py", "ocu_guest.py"):
            assert archive.read(name) == (root / "native" / name).read_bytes()
        for name in ("package.json", "package-lock.json"):
            assert archive.read("tools/" + name) == (root / "native/src/moyai/tools" / name).read_bytes()
        for name in ("checkpoint.py", "service.py", "Dockerfile"):
            assert archive.read(name) == (root / "native/lambda_guest" / name).read_bytes()
        assert not any(name.startswith(("agent/", "sandbox/")) for name in archive.namelist())
        assert "browser_driver.py" in archive.read("Dockerfile").decode()


@pytest.mark.parametrize("architecture,aws_architecture", [("arm64", "ARM_64"), ("amd64", "X86_64")])
@pytest.mark.parametrize("user,uid,port", [("root", 0, 80), ("nonroot", 10001, 8080)])
def test_ubuntu_image_and_aws_request_agree_on_user_and_transport(tmp_path, architecture, aws_architecture, user, uid, port):
    image = WorkspaceImage(distribution="ubuntu", user=user)
    path = tmp_path / "guest.zip"
    first = package(path, image)
    assert package(path, image) == first
    with zipfile.ZipFile(path) as archive:
        assert all(entry.external_attr >> 16 == 0o100644 for entry in archive.infolist())
        config = json.loads(archive.read("workspace.json"))
        dockerfile = archive.read("Dockerfile").decode()
        assert config == {"distribution": "ubuntu", "uid": uid}
        assert "ubuntu:24.04@sha256:" in dockerfile
        assert f"ARG GUEST_PORT={port}\n" in dockerfile
        assert f"ARG WORKSPACE_USER={'root' if uid == 0 else 'moyai'}\n" in dockerfile
        assert f"ARG RUNTIME_USER={'root' if uid == 0 else 'moyai'}\n" in dockerfile
        assert "USER ${RUNTIME_USER}" in dockerfile
    request = image_request("us-east-1", "workspace", "private", "image.zip", "arn:aws:iam::123456789012:role/build",
                            architecture=architecture, image=image)
    validate_parameters(request, Session().get_service_model("lambda-microvms").operation_model("CreateMicrovmImage").input_shape)
    assert request["cpuConfigurations"] == [{"architecture": aws_architecture}]
    assert request["baseImageVersion"] == "4"
    assert request["hooks"]["port"] == port
    assert "additionalOsCapabilities" not in request


def test_kubernetes_uses_identical_guest_sources_without_zip_repackaging(tmp_path):
    from scripts.kubernetes_image import package as kubernetes_package
    kubernetes_package(tmp_path)
    shared = WorkspaceImage().files()
    for name in ("service.py", "checkpoint.py", "desktop.py", "install-node.sh"):
        assert (tmp_path / name).read_bytes() == shared[name]
    assert b"import service as guest" in (tmp_path / "transport.py").read_bytes()
    assert "ARG GUEST_PORT=8443" in (tmp_path / "Dockerfile").read_text()


def test_opt_in_guest_image_uses_the_shared_lock_and_only_the_guest_modules(tmp_path):
    root = Path(__file__).parents[2]
    path = tmp_path / "guest-agent.zip"
    package(path, WorkspaceImage(distribution="ubuntu", user="nonroot", guest_agent=True))
    with zipfile.ZipFile(path) as archive:
        assert json.loads(archive.read("workspace.json"))["guest_protocol"] == 2
        requirements = archive.read("guest-agent/requirements.txt").decode()
        assert "pydantic-ai-slim==2.55.0" in requirements
        assert "pydantic-ai-harness==0.55.0" in requirements
        assert "temporalio==1.34.0" in requirements
        assert "--hash=sha256:" in requirements
        assert not any(name in requirements for name in ("boto3==", "sqlalchemy==", "modal==", "agentchat"))
        assert archive.read("guest-agent/moyai/guest_worker.py") == (
            root / "native/src/moyai/guest_worker.py"
        ).read_bytes()
        assert "guest-agent/moyai/runtime.py" not in archive.namelist()
        dockerfile = archive.read("Dockerfile").decode()
        assert "--require-hashes" in dockerfile
        assert "/run/moyai" in dockerfile
        assert "ARG RUNTIME_STAGE=agent-runtime" in dockerfile
        assert "ARG RUNTIME_USER=root" in dockerfile
        assert archive.read("workspace_runtime.py") == (root / "native/lambda_guest/workspace_runtime.py").read_bytes()
    request = image_request(
        "us-east-1", "protected-agent", "private", "image.zip", "arn:aws:iam::123456789012:role/build",
        image=WorkspaceImage(distribution="ubuntu", user="nonroot", guest_agent=True),
    )
    assert request["additionalOsCapabilities"] == ["ALL"]


@pytest.mark.parametrize("options", [
    {"distribution": "other"}, {"user": "sudo"}, {"transport": "other"},
    {"transport": "kubernetes", "user": "nonroot"},
    {"transport": "kubernetes", "guest_agent": True, "distribution": "ubuntu"},
    {"distribution": "debian", "guest_agent": True},
])
def test_invalid_image_modes_are_rejected_before_packaging(options):
    with pytest.raises(ValueError):
        WorkspaceImage(**options)

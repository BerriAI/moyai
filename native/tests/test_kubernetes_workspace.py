"""Supplementary contract tests; real-app/kind and EKS qualification are separate."""
import asyncio
import base64
import json
from copy import deepcopy
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from pydantic_ai import Conversation, ConversationTypeAdapter
from pydantic_ai.workspaces import WorkspaceRef, WorkspaceUnavailableError

from moyai.activities import save_computer
from moyai.contracts import NewMessage
from moyai.kubernetes_checkpoints import CheckpointConflict, KubernetesCheckpoints
from moyai.kubernetes_control import OWNER, KubernetesComputer, KubernetesControl
from moyai.kubernetes_transport import credentials
from moyai.kubernetes_workspace import KubernetesBackend
from moyai.lambda_workspace import WorkspaceProviders
from moyai.models import Session
from moyai.settings import Settings
from moyai.workspace_recovery import checkpoint, prepare_workspace

IMAGE = "ghcr.io/berriai/moyai-workspace@sha256:" + "a" * 64
UID = "12345678-1234-1234-1234-123456789abc"
NAME = "moyai-" + "a" * 32
REF = {"provider": "kubernetes", "id": f"kubernetes:isolated:{NAME}:{UID}"}


def settings(**kwargs):
    return Settings(
        _env_file=None, kubernetes_namespace="isolated", kubernetes_image=IMAGE,
        artifact_bucket="private-test", encryption_key="kubernetes-test-key-" + "x" * 32, **kwargs,
    )


def job(control, **changes):
    result = control.job_spec({"name": NAME, "launch": "b" * 32, "image": IMAGE, "architecture": "amd64"})
    result["metadata"].update({"uid": UID, "creationTimestamp": "2026-11-30T00:00:00Z", **changes})
    return result


def test_job_is_an_isolated_non_restarting_computer_with_no_host_credentials():
    control = KubernetesControl(settings())
    spec = job(control)["spec"]
    pod = spec["template"]["spec"]
    assert pod["runtimeClassName"] == "isolated-sandbox"
    assert pod["automountServiceAccountToken"] is False
    assert pod["restartPolicy"] == "Never" and spec["backoffLimit"] == 0
    assert spec["activeDeadlineSeconds"] == 3600 and spec["ttlSecondsAfterFinished"] > 0
    container, = pod["containers"]
    assert container["image"] == IMAGE
    assert container["resources"]["requests"] == container["resources"]["limits"]
    assert "exec" in container["readinessProbe"] and "httpGet" not in container["readinessProbe"]
    assert container["resources"]["limits"]["ephemeral-storage"] == "20Gi"
    assert "envFrom" not in container
    assert {v["name"] for v in container["env"]} == {"MOYAI_GUEST_IDLE_TIMEOUT", "MOYAI_GUEST_POD_UID"}
    assert not any(key in pod for key in ("hostNetwork", "hostPID", "hostIPC"))
    assert all("hostPath" not in volume for volume in pod["volumes"])


def test_transport_identity_is_stable_across_workers_and_distinct_per_computer():
    first = KubernetesControl(settings())
    original = credentials(first.settings, job(first), UID)
    assert original == credentials(settings(), job(first), UID)
    replacement = credentials(first.settings, job(first), "22345678-1234-1234-1234-123456789abc")
    assert original["token"] != replacement["token"]
    assert original["tls.key"] != replacement["tls.key"]
    assert original["tls.crt"] != replacement["tls.crt"]


@pytest.mark.parametrize("overrides", [
    {"kubernetes_image": "workspace:latest"},
    {"kubernetes_namespace": "../another"},
    {"kubernetes_runtime_class": "runc"},
    {"kubernetes_local_development": True},
    {"kubernetes_cpu": 3},
    {"kubernetes_memory_gib": 7},
    {"kubernetes_checkpoint_prefix": "../other"},
])
def test_invalid_or_unisolated_configuration_fails_before_allocation(overrides):
    value = settings().model_copy(update=overrides)
    with pytest.raises(ValueError):
        value.validate_kubernetes()


def test_only_an_explicit_loopback_dev_cluster_can_use_the_local_runtime():
    value = settings(kubernetes_api_url="https://127.0.0.1:5443", kubernetes_local_development=True)
    value.validate_kubernetes()
    assert "runtimeClassName" not in job(KubernetesControl(value))["spec"]["template"]["spec"]

def test_workspace_package_uses_the_authenticated_kubernetes_entrypoint(tmp_path):
    from scripts.kubernetes_image import package

    package(tmp_path)
    dockerfile = (tmp_path / "Dockerfile").read_text()
    assert 'CMD ["python", "/opt/moyai-lambda/transport.py"]' in dockerfile
    assert 'ARG GUEST_PORT=8443' in dockerfile
    assert 'EXPOSE ${GUEST_PORT}' in dockerfile
    assert 'CMD ["python", "/opt/moyai-lambda/service.py"]' not in dockerfile
    assert (tmp_path / "transport.py").read_bytes() == (
        Path(__file__).parents[1] / "kubernetes_guest/service.py"
    ).read_bytes()
    assert (tmp_path / "checkpoint.py").is_file()
    assert (tmp_path / "browser_guest.py").is_file()


async def test_cluster_preflight_rejects_eks_134_before_s3_or_job_calls():
    control = KubernetesControl(settings())
    control.api.request = AsyncMock(return_value={"major": "1", "minor": "34+"})
    control.store.s3 = AsyncMock()
    with pytest.raises(ValueError, match="1.36"):
        await control.check()
    control.api.request.assert_awaited_once_with("GET", "/version")
    control.store.s3.assert_not_awaited()


@pytest.mark.parametrize("reference", [
    f"kubernetes:other:{NAME}:{UID}", f"kubernetes:isolated:../secrets:{UID}",
    f"lambda:isolated:{NAME}:{UID}",
])
async def test_workspace_cannot_address_other_namespaces_or_resources(reference):
    control = KubernetesControl(settings())
    control.api.request = AsyncMock()
    with pytest.raises(ValueError):
        await control.get(reference)
    control.api.request.assert_not_awaited()


async def test_job_name_reuse_never_attaches_an_old_reference_to_a_new_computer():
    control = KubernetesControl(settings())
    control.api.request = AsyncMock(return_value=job(control, uid="22345678-1234-1234-1234-123456789abc"))
    with pytest.raises(WorkspaceUnavailableError, match="identity"):
        await control.get(REF["id"])

async def test_replacement_pod_cannot_rebind_a_computer_after_worker_restart():
    control = KubernetesControl(settings())
    binding = {"job_uid": UID, "name": NAME + "-pod", "uid": UID}
    control.store.read = AsyncMock(return_value=binding)
    control.store.write = AsyncMock()
    control.api.request = AsyncMock(return_value={"metadata": {
        "uid": "22345678-1234-1234-1234-123456789abc", "name": binding["name"],
        "namespace": "isolated", "labels": {OWNER: control.owner},
        "ownerReferences": [{"uid": UID}],
    }, "status": {"phase": "Running", "podIP": "10.0.0.2"}})
    # Even a new worker with no cached Pod must honor the durable first binding.
    computer = KubernetesComputer(control, job(control), allow_bind=True)
    with pytest.raises(WorkspaceUnavailableError, match="identity changed"):
        await computer.pod()
    control.store.write.assert_not_awaited()


async def test_foreign_installation_label_is_not_enough_to_authorize_a_computer():
    control = KubernetesControl(settings())
    control.api.request = AsyncMock(return_value=job(control, labels={OWNER: "another-installation"}))
    with pytest.raises(PermissionError):
        await control.get(REF["id"])


async def test_lost_create_ack_is_observed_once_and_expired_receipt_never_allocates_again(monkeypatch):
    control = KubernetesControl(settings())
    control.check = AsyncMock()
    records, jobs, creates = {}, {}, []

    async def write(key, value, *, create=False):
        if create and key in records:
            raise CheckpointConflict()
        records[key] = deepcopy(value)

    async def read(key):
        if key not in records:
            raise WorkspaceUnavailableError("missing")
        return deepcopy(records[key])

    async def api(method, path, body=None):
        if method == "POST" and path == control.jobs:
            creates.append(deepcopy(body))
            created = deepcopy(body)
            created["metadata"].update(uid=UID, creationTimestamp="2026-11-30T00:00:00Z")
            jobs[path + "/" + body["metadata"]["name"]] = created
            raise httpx.ReadTimeout("lost reply")
        if path.endswith("/secrets"):
            return body
        if "/pods?" in path:
            return {"items": [{"metadata": {
                "uid": UID, "name": NAME + "-pod", "namespace": "isolated", "labels": {OWNER: control.owner},
                "ownerReferences": [{"uid": UID}],
            }}]}
        if path not in jobs:
            raise WorkspaceUnavailableError("gone")
        return deepcopy(jobs[path])

    control.store.write, control.store.read = write, read
    control.api.request = AsyncMock(side_effect=api)
    monkeypatch.setattr(KubernetesComputer, "running", AsyncMock())
    monkeypatch.setattr(KubernetesComputer, "job_operation", AsyncMock(return_value={"ready": True}))
    first = await control.create("one-admitted-operation")
    assert (await control.create("one-admitted-operation")).id == first.id
    assert len(creates) == 1
    jobs.clear()
    with pytest.raises(WorkspaceUnavailableError):
        await control.create("one-admitted-operation")
    assert len(creates) == 1


async def test_lost_command_reply_is_resolved_without_reexecuting_a_write():
    backend = KubernetesBackend(settings(), ref=WorkspaceRef(**REF))
    backend.vm = SimpleNamespace(
        lock=asyncio.Lock(), running=AsyncMock(),
        request=AsyncMock(side_effect=[
            httpx.ReadTimeout("lost reply"),
            {"state": "done", "exit_code": 0, "stdout": base64.b64encode(b"created once").decode(), "stderr": ""},
        ]),
    )
    assert (await backend.run(["touch", "/workspace/proof"])).stdout == "created once"
    assert [call.args[0] for call in backend.vm.request.await_args_list] == ["/command", "/command/read"]


@pytest.mark.parametrize("default,provider", [("modal", "kubernetes"), ("kubernetes", "modal"), ("kubernetes", "lambda")])
def test_default_provider_changes_preserve_existing_computer_references(default, provider):
    modal = SimpleNamespace(get_workspace=lambda ctx, ref: "modal")
    providers = WorkspaceProviders(settings(sandbox_provider=default), modal)
    providers.lambda_sandbox = SimpleNamespace(get_workspace=lambda ctx, ref: "lambda")
    providers.kubernetes = SimpleNamespace(get_workspace=lambda ctx, ref: "kubernetes")
    assert providers.get_workspace(SimpleNamespace(), ref=WorkspaceRef(provider=provider, id="existing")) == provider


@pytest.mark.parametrize("reference", [
    "kubernetes:other:private-test:moyai-kubernetes/checkpoints/" + "a" * 32 + ".json",
    "kubernetes:isolated:other:moyai-kubernetes/checkpoints/" + "a" * 32 + ".json",
    "kubernetes:isolated:private-test:moyai-kubernetes/checkpoints/../other.json",
])
async def test_checkpoints_cannot_cross_namespace_bucket_or_prefix(reference):
    store = KubernetesCheckpoints(settings())
    store.read = AsyncMock()
    with pytest.raises(ValueError):
        await store.manifest(reference)
    store.read.assert_not_awaited()


async def test_archive_is_not_published_when_uploaded_checksum_disagrees():
    control = KubernetesControl(settings())
    control.store.url = AsyncMock(return_value="https://scoped.invalid/checkpoint")
    control.store.s3 = AsyncMock(return_value={"ContentLength": 3, "ChecksumSHA256": "wrong"})
    control.store.write = AsyncMock()
    computer = KubernetesComputer(control, job(control))
    computer.job_operation = AsyncMock(side_effect=[
        {"size": 3, "sha256": "a" * 64, "checksum": "expected"}, {"uploaded": True},
    ])
    computer.request = AsyncMock(return_value={})
    with pytest.raises(RuntimeError, match="verification"):
        await computer.checkpoint()
    control.store.write.assert_not_awaited()
    assert computer.request.await_args.args[0] == "/checkpoint/finish"


async def test_settled_answer_checkpoint_restores_a_missing_kubernetes_computer(runtime, actor, active, monkeypatch):
    session, turn, prepared = active
    monkeypatch.setattr("moyai.activities.current", lambda: runtime)
    conversation = ConversationTypeAdapter.dump_json(Conversation(
        conversation_id=prepared.scope.conversation_id,
    )).decode()
    assert await runtime.database.save_result(
        prepared.scope, conversation=conversation, output="Saved", workspace=REF, usage={}, checkpoint_workspace=True,
    )
    checkpoint_id = "kubernetes:isolated:private-test:moyai-kubernetes/checkpoints/" + "a" * 32 + ".json"
    runtime.database.answers.snapshots = SimpleNamespace(capture=AsyncMock(return_value=checkpoint_id))
    await save_computer(turn.id, REF)
    async with runtime.database.sessions() as db:
        saved = await db.get(Session, session.id)
        assert checkpoint(saved.snapshot).workspace == REF
        assert saved.status == "idle" and not saved.save_warning
    followup = await runtime.admission.submit(actor, session.id, NewMessage(prompt="Read the file", request_key="next"))
    await runtime.database.claim_next()
    prepared = await runtime.admission.prepare(followup.id)
    control = SimpleNamespace(
        get=AsyncMock(side_effect=WorkspaceUnavailableError("expired")),
        create=AsyncMock(return_value=SimpleNamespace(id=REF["id"].replace(UID, "22345678-1234-1234-1234-123456789abc"))),
    )
    monkeypatch.setattr("moyai.kubernetes_control.KubernetesControl", lambda settings: control)
    result = await prepare_workspace(runtime, prepared)
    assert result.workspace["provider"] == "kubernetes" and result.workspace != REF
    assert control.create.await_args.kwargs["checkpoint"] == checkpoint_id
    async with runtime.database.sessions() as db:
        saved = await db.get(Session, session.id)
        assert saved.snapshot is None and json.loads(saved.workspace) == result.workspace

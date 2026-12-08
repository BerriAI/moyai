"""Allocate isolated Kubernetes Jobs without replaying uncertain launches.

Job UIDs fence references against name/IP reuse. Jobs never restart failed
computers. An accepted S3 filesystem checkpoint is the only authority to restore
a missing computer, and the durable allocation receipt outlives Job TTL cleanup.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import re
import time
from collections.abc import Callable
from typing import Any
from uuid import uuid4
from weakref import WeakValueDictionary

import httpx
from pydantic_ai.workspaces import WorkspaceUnavailableError

from .kubernetes_checkpoints import CheckpointConflict, KubernetesCheckpoints
from .kubernetes_transport import (
    MAX_RESPONSE,
    KubernetesAPI,
    KubernetesError,
    credentials,
    endpoint,
    guest_tls,
)
from .lambda_control import ObservationError
from .settings import Settings

logger = logging.getLogger(__name__)
LOCKS: WeakValueDictionary[str, asyncio.Lock] = WeakValueDictionary()
OWNER = "moyai.ai/sandbox-owner"


class KubernetesControl:
    def __init__(self, settings: Settings):
        self.settings = settings
        self.api = KubernetesAPI(settings)
        self.store = KubernetesCheckpoints(settings)
        self.namespace = settings.kubernetes_namespace
        self.jobs = f"/apis/batch/v1/namespaces/{self.namespace}/jobs"
        self.core = f"/api/v1/namespaces/{self.namespace}"
        self.owner = hashlib.sha256(
            f"{self.namespace}:{self.store.bucket}:{self.store.prefix}".encode(),
        ).hexdigest()[:32]

    async def check(self) -> None:
        self.settings.validate_kubernetes()
        if not self.settings.artifact_bucket:
            raise ValueError("Kubernetes sandboxes require OBJECT_STORAGE_BUCKET for durable checkpoints.")
        if not self.settings.kubernetes_local_development:
            runtime_class = self.settings.kubernetes_runtime_class
            minimum_minor = 36 if runtime_class == "isolated-sandbox" else 29
            version = await self.api.request("GET", "/version")
            minor = re.match(r"\d+", version.get("minor", ""))
            if version.get("major") != "1" or not minor or int(minor[0]) < minimum_minor:
                raise ValueError(f"{runtime_class} sandboxes require Kubernetes 1.{minimum_minor} or newer.")
            try:
                await self.api.request("GET", f"/apis/node.k8s.io/v1/runtimeclasses/{runtime_class}")
            except WorkspaceUnavailableError as error:
                raise WorkspaceUnavailableError(f"Kubernetes RuntimeClass {runtime_class!r} is missing.") from error
        await self.store.s3("head_bucket", Bucket=self.store.bucket)

    def owned(self, job: dict[str, Any], uid: str | None = None) -> None:
        metadata = job["metadata"]
        if metadata.get("namespace") != self.namespace or metadata.get("labels", {}).get(OWNER) != self.owner:
            raise PermissionError("Kubernetes computer belongs to another installation")
        if uid is not None and metadata.get("uid") != uid:
            raise WorkspaceUnavailableError("Kubernetes computer identity has changed")

    async def get(self, identity: str) -> KubernetesComputer:
        provider, namespace, name, uid = identity.split(":")
        if (
            provider != "kubernetes" or namespace != self.namespace
            or not re.fullmatch(r"moyai-[0-9a-f]{32}", name)
            or not re.fullmatch(r"[0-9a-f-]{36}", uid)
        ):
            raise ValueError("Workspace belongs to another Kubernetes installation")
        job = await self.api.request("GET", self.jobs + "/" + name)
        self.owned(job, uid)
        return KubernetesComputer(self, job)

    def job_spec(self, record: dict[str, Any]) -> dict[str, Any]:
        name = record["name"]
        labels = {OWNER: self.owner, "moyai.ai/sandbox": "true"}
        pod: dict[str, Any] = {
            "automountServiceAccountToken": False, "restartPolicy": "Never", "enableServiceLinks": False,
            "terminationGracePeriodSeconds": 30,
            "nodeSelector": {"kubernetes.io/arch": record["architecture"]},
            "securityContext": {"seccompProfile": {"type": "RuntimeDefault"}},
            "containers": [{
                "name": "computer", "image": record["image"], "imagePullPolicy": "IfNotPresent",
                "ports": [{"name": "transport", "containerPort": 8443}],
                "env": [
                    {"name": "MOYAI_GUEST_IDLE_TIMEOUT", "value": str(self.settings.computer_idle_timeout)},
                    {"name": "MOYAI_GUEST_POD_UID", "valueFrom": {"fieldRef": {"fieldPath": "metadata.uid"}}},
                ],
                "resources": {
                    kind: {
                        "cpu": str(self.settings.kubernetes_cpu), "memory": f"{self.settings.kubernetes_memory_gib}Gi",
                        "ephemeral-storage": "20Gi",
                    }
                    for kind in ("requests", "limits")
                },
                "securityContext": {
                    "runAsUser": 0, "allowPrivilegeEscalation": False,
                    "capabilities": {"drop": ["ALL"], "add": [
                        "CHOWN", "DAC_OVERRIDE", "FOWNER", "FSETID", "SETGID", "SETUID", "SETFCAP",
                    ]},
                },
                "volumeMounts": [{"name": "transport", "mountPath": "/run/moyai-transport", "readOnly": True}],
                "readinessProbe": {
                    # EKS sandbox kubelet probes must execute inside the guest.
                    "exec": {"command": ["python3", "-I", "-c",
                        ("import ssl,urllib.request; "
                        "c=ssl.create_default_context(cafile='/run/moyai-transport/tls.crt'); "
                        "c.check_hostname=False; "
                        "urllib.request.urlopen('https://127.0.0.1:8443/health',context=c,timeout=2).close()")]},
                    "periodSeconds": 5, "timeoutSeconds": 3,
                },
            }],
            "volumes": [{"name": "transport", "secret": {"secretName": name + "-transport", "defaultMode": 256}}],
        }
        if not self.settings.kubernetes_local_development:
            pod["runtimeClassName"] = self.settings.kubernetes_runtime_class
        return {
            "apiVersion": "batch/v1", "kind": "Job",
            "metadata": {"name": name, "namespace": self.namespace, "labels": labels,
                         "annotations": {"moyai.ai/launch": record["launch"]}},
            "spec": {
                "backoffLimit": 0, "podReplacementPolicy": "Failed",
                "activeDeadlineSeconds": self.settings.computer_lifetime,
                "ttlSecondsAfterFinished": 300,
                "template": {"metadata": {"labels": labels}, "spec": pod},
            },
        }

    async def create(
        self, name: str, *, checkpoint: str | None = None,
        created: Callable[[KubernetesComputer], None] | None = None,
    ) -> KubernetesComputer:
        await self.check()
        manifest = await self.store.manifest(checkpoint) if checkpoint else None
        key = self.store.key("machines/" + hashlib.sha256(name.encode()).hexdigest() + ".json")
        record = {
            "version": 1, "name": "moyai-" + uuid4().hex, "launch": uuid4().hex,
            "namespace": self.namespace, "checkpoint": checkpoint,
            "image": manifest["image"] if manifest else self.settings.kubernetes_image,
            "architecture": manifest["architecture"] if manifest else self.settings.kubernetes_architecture,
        }
        fresh = True
        try:
            await self.store.write(key, record, create=True)
        except CheckpointConflict:
            fresh = False
            record = await self.store.read(key)
            if record.get("namespace") != self.namespace or record.get("checkpoint") != checkpoint:
                raise ValueError("Launch name has conflicting provenance")
        if fresh:
            try:
                job = await self.api.request("POST", self.jobs, self.job_spec(record))
            except (httpx.TransportError, KubernetesError) as error:
                if isinstance(error, KubernetesError) and error.status not in {409, 429, 500, 502, 503, 504}:
                    raise
                job = await self.observe_launch(record)
        else:
            # A missing expired Job is never permission to replay an allocation.
            job = await self.observe_launch(record)
        self.owned(job, record.get("uid"))
        if job["metadata"].get("annotations", {}).get("moyai.ai/launch") != record["launch"]:
            raise PermissionError("Kubernetes launch receipt does not match its Job")
        computer = KubernetesComputer(self, job, allow_bind=True)
        if created:
            created(computer)
        await self.store.write(key, {**record, "uid": job["metadata"]["uid"]})
        async with asyncio.timeout(self.settings.kubernetes_startup_timeout):
            while True:
                try:
                    await computer.bind()
                    break
                except ObservationError:
                    await asyncio.sleep(1)
        secret = {
            "apiVersion": "v1", "kind": "Secret", "type": "Opaque", "immutable": True,
            "metadata": {
                "name": record["name"] + "-transport", "namespace": self.namespace,
                "labels": {OWNER: self.owner},
                "ownerReferences": [{
                    "apiVersion": "batch/v1", "kind": "Job", "name": record["name"],
                    "uid": job["metadata"]["uid"], "controller": True, "blockOwnerDeletion": False,
                }],
            },
            "stringData": computer.auth,
        }
        try:
            await self.api.request("POST", self.core + "/secrets", secret)
        except KubernetesError as error:
            if error.status != 409:
                raise
            existing = await self.api.request("GET", self.core + "/secrets/" + secret["metadata"]["name"])
            if existing["metadata"].get("ownerReferences") != secret["metadata"]["ownerReferences"]:
                raise PermissionError("Sandbox transport belongs to another computer") from None
        await computer.running()
        body: dict[str, Any] = {"id": record["launch"]}
        if manifest:
            body["restore"] = {**manifest, "url": await self.store.url("get_object", manifest["key"])}
        await computer.job_operation("/initialize", body, timeout=self.settings.lambda_checkpoint_timeout)
        return computer

    async def observe_launch(self, record: dict[str, Any]) -> dict[str, Any]:
        # A parallel owner may still be submitting the one authorized create.
        for attempt in range(15):
            try:
                return await self.api.request("GET", self.jobs + "/" + record["name"])
            except WorkspaceUnavailableError:
                if record.get("uid") or attempt == 14:
                    raise
                await asyncio.sleep(1)
        raise AssertionError("Unreachable")


class KubernetesComputer:
    def __init__(self, control: KubernetesControl, job: dict[str, Any], *, allow_bind: bool = False):
        self.control, self.job = control, job
        self.name, self.uid = job["metadata"]["name"], job["metadata"]["uid"]
        self.id = f"kubernetes:{control.namespace}:{self.name}:{self.uid}"
        self.lock = LOCKS.setdefault(self.id, asyncio.Lock())
        self._pod: dict[str, Any] | None = None
        self.allow_bind = allow_bind
        self.auth: dict[str, str] = {}

    async def bind(self) -> None:
        if self._pod is not None:
            return
        key = self.control.store.key("computers/" + self.uid + ".json")
        try:
            binding = await self.control.store.read(key)
        except WorkspaceUnavailableError:
            if not self.allow_bind:
                raise
            value = await self.control.api.request(
                "GET", self.control.core + "/pods?labelSelector=batch.kubernetes.io/controller-uid%3D" + self.uid,
            )
            if len(value.get("items", [])) != 1:
                raise ObservationError("Kubernetes sandbox is waiting for capacity or startup") from None
            pod = value["items"][0]
            self.owned_pod(pod)
            binding = {"job_uid": self.uid, "name": pod["metadata"]["name"], "uid": pod["metadata"]["uid"]}
            try:
                await self.control.store.write(key, binding, create=True)
            except CheckpointConflict:
                binding = await self.control.store.read(key)
        if (
            binding.get("job_uid") != self.uid or not re.fullmatch(r"[a-z0-9][-a-z0-9]{0,252}", binding.get("name", ""))
            or not re.fullmatch(r"[0-9a-f-]{36}", binding.get("uid", ""))
        ):
            raise ValueError("Invalid Kubernetes Pod binding")
        self._pod = {"metadata": {"name": binding["name"], "uid": binding["uid"]}}
        self.auth = credentials(self.control.settings, self.job, binding["uid"])

    def owned_pod(self, pod: dict[str, Any]) -> None:
        if (
            pod["metadata"].get("namespace") != self.control.namespace
            or pod["metadata"].get("labels", {}).get(OWNER) != self.control.owner
            or not any(ref.get("uid") == self.uid for ref in pod["metadata"].get("ownerReferences", []))
        ):
            raise PermissionError("Sandbox Pod belongs to another computer")

    async def alive(self) -> bool:
        try:
            job = await self.control.api.request("GET", self.control.jobs + "/" + self.name)
            self.control.owned(job, self.uid)
        except WorkspaceUnavailableError:
            return False
        self.job = job
        if job["metadata"].get("deletionTimestamp") or any(
            condition["type"] in {"Complete", "Failed"} and condition["status"] == "True"
            for condition in job.get("status", {}).get("conditions", [])
        ):
            return False
        try:
            await self.pod()
        except WorkspaceUnavailableError:
            return False
        except ObservationError:
            pass
        return True

    async def pod(self) -> dict[str, Any]:
        await self.bind()
        assert self._pod is not None
        pod = await self.control.api.request("GET", self.control.core + "/pods/" + self._pod["metadata"]["name"])
        if pod["metadata"]["uid"] != self._pod["metadata"]["uid"]:
            raise WorkspaceUnavailableError("Kubernetes sandbox Pod identity changed")
        self.owned_pod(pod)
        status = pod.get("status", {})
        if pod["metadata"].get("deletionTimestamp") or status.get("phase") in {"Failed", "Succeeded"}:
            raise WorkspaceUnavailableError("Kubernetes computer stopped")
        if status.get("phase") != "Running" or not status.get("podIP"):
            raise ObservationError("Kubernetes sandbox is waiting for capacity or startup")
        self._pod = pod
        return pod

    async def running(self) -> None:
        async with asyncio.timeout(self.control.settings.kubernetes_startup_timeout):
            while True:
                if not await self.alive():
                    raise WorkspaceUnavailableError("Kubernetes computer stopped")
                try:
                    if (await self.request("/health", {})).get("bootstrapped"):
                        return
                except (ObservationError, httpx.TransportError):
                    pass
                await asyncio.sleep(1)

    async def terminate(self) -> None:
        try:
            await self.control.api.request("DELETE", self.control.jobs + "/" + self.name, {
                "apiVersion": "v1", "kind": "DeleteOptions",
                "preconditions": {"uid": self.uid}, "propagationPolicy": "Foreground",
            })
        except WorkspaceUnavailableError:
            return

    async def request(self, path: str, body: dict[str, Any]) -> dict[str, Any]:
        if path not in {
            "/health", "/initialize", "/job", "/command", "/command/read", "/command/stop",
            "/checkpoint", "/upload", "/checkpoint/finish",
        }:
            raise ValueError("Unsupported sandbox operation")
        pod = await self.pod()
        async with endpoint(self.control.settings, pod) as origin, httpx.AsyncClient(
            verify=guest_tls(self.auth), timeout=60, follow_redirects=False, trust_env=False,
        ) as client, client.stream(
            "POST", origin + path, json=body, headers={"X-Moyai-Sandbox-Token": self.auth["token"]},
        ) as response:
            if response.status_code == 404:
                raise FileNotFoundError("Sandbox operation not found")
            if response.status_code in {429, 500, 502, 503, 504}:
                raise ObservationError(f"Sandbox transport returned HTTP {response.status_code}")
            if response.status_code != 200:
                raise RuntimeError(f"Sandbox transport returned HTTP {response.status_code}")
            raw = bytearray()
            async for chunk in response.aiter_bytes():
                raw.extend(chunk)
                if len(raw) > MAX_RESPONSE:
                    raise ValueError("Sandbox response exceeds limit")
            return json.loads(raw)

    async def job_operation(self, path: str, body: dict[str, Any], *, timeout: int) -> dict[str, Any]:
        async with asyncio.timeout(timeout):
            try:
                await self.request(path, body)
            except (ObservationError, httpx.TransportError):
                pass
            while True:
                try:
                    value = await self.request("/job", {"id": body["id"]})
                except (ObservationError, httpx.TransportError):
                    await asyncio.sleep(1)
                    continue
                if value["state"] == "failed":
                    raise RuntimeError("Sandbox operation failed: " + value.get("error", "unknown"))
                if value["state"] == "done":
                    return value["result"]
                await asyncio.sleep(1)

    async def checkpoint(self) -> tuple[str, dict[str, Any]]:
        async with self.lock:
            store = self.control.store
            identity, started = uuid4().hex, time.perf_counter()
            key = store.key("checkpoints/" + identity)
            timeout = self.control.settings.lambda_checkpoint_timeout
            try:
                async with asyncio.timeout(timeout):
                    meta = await self.job_operation("/checkpoint", {"id": identity, "timeout": timeout}, timeout=timeout)
                    url = await store.url(
                        "put_object", key + ".tar.gz", ChecksumSHA256=meta["checksum"], ServerSideEncryption="AES256",
                    )
                    await self.job_operation("/upload", {
                        "id": uuid4().hex, "checkpoint": identity, "url": url, "checksum": meta["checksum"],
                    }, timeout=timeout)
                    saved = await store.s3(
                        "head_object", Bucket=store.bucket, Key=key + ".tar.gz", ChecksumMode="ENABLED",
                    )
                    if saved["ContentLength"] != meta["size"] or saved.get("ChecksumSHA256") != meta["checksum"]:
                        raise RuntimeError("Kubernetes checkpoint verification failed")
                    spec = self.job["spec"]["template"]["spec"]
                    await store.write(key + ".json", {
                        "version": 1, "namespace": self.control.namespace,
                        "key": key + ".tar.gz", "sha256": meta["sha256"], "size": meta["size"],
                        "image": spec["containers"][0]["image"], "architecture": spec["nodeSelector"]["kubernetes.io/arch"],
                    }, create=True)
            finally:
                await asyncio.shield(self.request("/checkpoint/finish", {"id": identity}))
            timings = {"total_seconds": time.perf_counter() - started, "archive_bytes": meta["size"]}
            logger.info("Kubernetes checkpoint completed: %s", json.dumps(timings))
            return store.reference(key + ".json"), timings

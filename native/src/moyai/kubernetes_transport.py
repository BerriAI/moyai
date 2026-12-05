"""Bounded Kubernetes REST calls and per-computer TLS credentials.

The service account token is read for each call so projected tokens can rotate.
Only the trusted host contacts the API server; guests receive their own TLS key
and one sandbox-scoped token, never a Kubernetes, storage, or model credential.
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import ipaddress
import json
import re
import ssl
import tempfile
from contextlib import asynccontextmanager
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

import httpx
from cryptography import x509
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ed25519
from cryptography.x509.oid import NameOID
from pydantic_ai.workspaces import WorkspaceUnavailableError

from .settings import Settings

MAX_RESPONSE = 2 * 1024 * 1024


class KubernetesError(RuntimeError):
    def __init__(self, status: int):
        self.status = status
        # API responses can include the original submitted Secret. Never copy
        # their body, request headers or object spec into diagnostics/history.
        super().__init__(f"Kubernetes API returned HTTP {status}")


class KubernetesAPI:
    def __init__(self, settings: Settings):
        self.settings = settings

    async def request(self, method: str, path: str, body: Any = None) -> dict[str, Any]:
        context = ssl.create_default_context(cafile=str(self.settings.kubernetes_ca_file))
        token = self.settings.kubernetes_token_file.read_text().strip()
        async with (
            httpx.AsyncClient(verify=context, timeout=30, follow_redirects=False, trust_env=False) as client,
            client.stream(
                method, self.settings.kubernetes_api_url.rstrip("/") + path,
                json=body if body is not None else None,
                headers={"Authorization": "Bearer " + token, "Accept": "application/json"},
            ) as response,
        ):
            if response.status_code == 404:
                raise WorkspaceUnavailableError("Kubernetes resource is missing")
            if response.status_code not in {200, 201, 202}:
                raise KubernetesError(response.status_code)
            raw = bytearray()
            async for chunk in response.aiter_bytes():
                raw.extend(chunk)
                if len(raw) > MAX_RESPONSE:
                    raise ValueError("Kubernetes response exceeds limit")
            value = json.loads(raw)
            if not isinstance(value, dict):
                raise TypeError("Invalid Kubernetes response")
            return value


def credentials(settings: Settings, job: dict[str, Any], pod_uid: str) -> dict[str, str]:
    uid = job["metadata"]["uid"]
    prefix = f"moyai-kubernetes:{settings.kubernetes_namespace}:{uid}:{pod_uid}:".encode()
    key = ed25519.Ed25519PrivateKey.from_private_bytes(
        hmac.digest(settings.master_key, prefix + b"tls", "sha256"),
    )
    subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "moyai-" + uid)])
    created = datetime.fromisoformat(job["metadata"]["creationTimestamp"])
    cert = (
        x509.CertificateBuilder().subject_name(subject).issuer_name(subject).public_key(key.public_key())
        .serial_number(int.from_bytes(hashlib.sha256(prefix).digest()[:19], "big"))
        .not_valid_before(created - timedelta(minutes=5))
        .not_valid_after(created + timedelta(seconds=job["spec"]["activeDeadlineSeconds"], days=1))
        .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
        .sign(key, algorithm=None)
    )
    return {
        "tls.crt": cert.public_bytes(serialization.Encoding.PEM).decode(),
        "tls.key": key.private_bytes(
            serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption(),
        ).decode(),
        "token": base64.urlsafe_b64encode(hmac.digest(settings.master_key, prefix + b"auth", "sha256")).decode(),
        "pod-uid": pod_uid,
    }


def guest_tls(values: dict[str, str]) -> ssl.SSLContext:
    # Trust only this job's key. The sandbox IP can change; a different job's
    # certificate cannot authenticate even if Kubernetes reuses the old IP.
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.check_hostname = False
    context.load_verify_locations(cadata=values["tls.crt"])
    return context


@asynccontextmanager
async def endpoint(settings: Settings, pod: dict[str, Any]):
    address = str(ipaddress.ip_address(pod["status"]["podIP"]))
    if not settings.kubernetes_local_development:
        yield f"https://[{address}]:8443" if ":" in address else f"https://{address}:8443"
        return
    # A real local kind cluster has no host route to Pod IPs on macOS. Forward
    # the encrypted guest connection without forwarding API authorization to
    # the guest. This code path requires the explicit loopback-only dev opt-in.
    with tempfile.TemporaryDirectory(prefix="moyai-kube-forward-") as directory:
        config = Path(directory) / "config"
        config.write_text(json.dumps({
            "apiVersion": "v1", "kind": "Config", "current-context": "sandbox",
            "clusters": [{"name": "sandbox", "cluster": {
                "server": settings.kubernetes_api_url,
                "certificate-authority": str(settings.kubernetes_ca_file.resolve()),
            }}],
            "users": [{"name": "sandbox", "user": {"tokenFile": str(settings.kubernetes_token_file.resolve())}}],
            "contexts": [{"name": "sandbox", "context": {
                "cluster": "sandbox", "user": "sandbox", "namespace": settings.kubernetes_namespace,
            }}],
        }))
        config.chmod(0o600)
        process = await asyncio.create_subprocess_exec(
            "kubectl", "--kubeconfig", str(config), "port-forward",
            "pod/" + pod["metadata"]["name"], ":8443", "--address=127.0.0.1",
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
        )
        try:
            async with asyncio.timeout(20):
                assert process.stdout is not None
                line = await process.stdout.readline()
                match = re.fullmatch(rb"Forwarding from 127\.0\.0\.1:(\d+) -> 8443\n", line)
                if not match:
                    raise ConnectionError("Local sandbox port-forward did not start")
            yield "https://127.0.0.1:" + match[1].decode()
        finally:
            if process.returncode is None:
                process.terminate()
                try:
                    await asyncio.wait_for(process.wait(), 5)
                except TimeoutError:
                    process.kill()
                    await process.wait()

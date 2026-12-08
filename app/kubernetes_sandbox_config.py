"""Shared installation settings; no sandbox clients or native runtime imports."""
import re
from collections.abc import Mapping
from pathlib import Path
from typing import Any, Literal
from urllib.parse import urlsplit

from pydantic import Field
from pydantic_settings import BaseSettings


class KubernetesSandboxConfig(BaseSettings):
    kubernetes_namespace: str = Field(default="", validation_alias="KUBERNETES_SANDBOX_NAMESPACE")
    kubernetes_image: str = Field(default="", validation_alias="KUBERNETES_SANDBOX_IMAGE")
    kubernetes_runtime_class: str = Field(
        default="isolated-sandbox", validation_alias="KUBERNETES_SANDBOX_RUNTIME_CLASS",
    )
    kubernetes_cpu: int = Field(default=2, validation_alias="KUBERNETES_SANDBOX_CPU")
    kubernetes_memory_gib: int = Field(default=8, validation_alias="KUBERNETES_SANDBOX_MEMORY_GIB")
    kubernetes_architecture: Literal["amd64", "arm64"] = Field(
        default="amd64", validation_alias="KUBERNETES_SANDBOX_ARCHITECTURE",
    )
    kubernetes_startup_timeout: int = Field(
        default=300, ge=30, le=600, validation_alias="KUBERNETES_SANDBOX_STARTUP_TIMEOUT",
    )
    kubernetes_api_url: str = Field(
        default="https://kubernetes.default.svc", validation_alias="KUBERNETES_API_URL",
    )
    kubernetes_token_file: Path = Field(
        default=Path("/var/run/secrets/moyai-kubernetes/token"), validation_alias="KUBERNETES_TOKEN_FILE",
    )
    kubernetes_ca_file: Path = Field(
        default=Path("/var/run/secrets/moyai-kubernetes/ca.crt"), validation_alias="KUBERNETES_CA_FILE",
    )
    kubernetes_checkpoint_prefix: str = Field(
        default="moyai-kubernetes", validation_alias="KUBERNETES_CHECKPOINT_PREFIX",
    )
    kubernetes_local_development: bool = Field(
        default=False, validation_alias="KUBERNETES_SANDBOX_LOCAL_DEVELOPMENT",
    )

    def validate_kubernetes(self) -> None:
        if not re.fullmatch(r"[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?", self.kubernetes_namespace):
            raise ValueError("Set KUBERNETES_SANDBOX_NAMESPACE to a dedicated sandbox namespace.")
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._/:-]*@sha256:[0-9a-f]{64}", self.kubernetes_image):
            raise ValueError("KUBERNETES_SANDBOX_IMAGE must pin the workspace image by SHA-256 digest.")
        if not re.fullmatch(r"[A-Za-z0-9_-]+(?:/[A-Za-z0-9_-]+)*", self.kubernetes_checkpoint_prefix):
            raise ValueError("Use a dedicated KUBERNETES_CHECKPOINT_PREFIX without relative path components.")
        if self.kubernetes_cpu not in {2, 4, 8, 16, 32, 64} or self.kubernetes_memory_gib not in {
            self.kubernetes_cpu * ratio for ratio in (2, 4, 8)
        }:
            raise ValueError("Moyai sandbox sizes support 2/4/8/16/32/64 vCPU and 2/4/8 GiB per vCPU.")
        url = urlsplit(self.kubernetes_api_url)
        if (
            url.scheme != "https" or not url.hostname or url.username or url.password
            or url.path not in {"", "/"} or url.query or url.fragment
        ):
            raise ValueError("KUBERNETES_API_URL must be an HTTPS API server origin.")
        if self.kubernetes_local_development:
            # This escape hatch is solely for a local kind cluster. It cannot
            # disable isolation against an in-cluster or remote API endpoint.
            if url.hostname not in {"localhost", "127.0.0.1", "::1"}:
                raise ValueError("Local development requires an explicit loopback Kubernetes API server.")
        elif self.kubernetes_runtime_class not in {"isolated-sandbox", "gvisor"}:
            raise ValueError("Kubernetes sandboxes require the isolated-sandbox or gvisor RuntimeClass.")


def kubernetes_environment(values: Mapping[str, str]) -> dict[str, Any]:
    return {
        name: values[field.validation_alias]
        for name, field in KubernetesSandboxConfig.model_fields.items()
        if field.validation_alias in values
    }

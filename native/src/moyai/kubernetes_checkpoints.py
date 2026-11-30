"""Verified S3 checkpoints and durable Kubernetes allocation receipts."""
from __future__ import annotations

import asyncio
import json
import re
from contextlib import closing
from typing import Any

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError
from pydantic_ai.workspaces import WorkspaceUnavailableError

from .settings import Settings

MAX_ARCHIVE = 4 * 1024**3
IMAGE = r"[A-Za-z0-9][A-Za-z0-9._/:-]*@sha256:[0-9a-f]{64}"


class CheckpointConflict(RuntimeError):
    pass


class KubernetesCheckpoints:
    def __init__(self, settings: Settings):
        self.settings = settings
        self.bucket = settings.artifact_bucket
        self.prefix = settings.kubernetes_checkpoint_prefix

    def key(self, suffix: str) -> str:
        return f"{self.prefix}/{suffix}"

    async def s3(self, method: str, **kwargs: Any) -> Any:
        def call():
            options: dict[str, Any] = {
                "region_name": self.settings.artifact_region,
                "config": Config(
                    signature_version="s3v4", connect_timeout=10, read_timeout=30,
                    retries={"mode": "standard", "total_max_attempts": 3},
                    s3={"addressing_style": "path"},
                ),
            }
            if self.settings.artifact_endpoint:
                options["endpoint_url"] = self.settings.artifact_endpoint
            if self.settings.artifact_access_key_id.get_secret_value():
                options.update(
                    aws_access_key_id=self.settings.artifact_access_key_id.get_secret_value(),
                    aws_secret_access_key=self.settings.artifact_secret_access_key.get_secret_value(),
                    aws_session_token=self.settings.artifact_session_token.get_secret_value() or None,
                )
            with closing(boto3.Session().client("s3", **options)) as client:
                result = getattr(client, method)(**kwargs)
                if method == "get_object":
                    with closing(result["Body"]) as stream:
                        raw = stream.read(1024 * 1024 + 1)
                    if len(raw) > 1024 * 1024:
                        raise ValueError("Checkpoint manifest exceeds limit")
                    return json.loads(raw)
                return result
        try:
            return await asyncio.to_thread(call)
        except ClientError as error:
            code = error.response["Error"]["Code"]
            if code in {"NoSuchKey", "404"}:
                raise WorkspaceUnavailableError("Kubernetes checkpoint or launch receipt is missing") from None
            if code in {"PreconditionFailed", "ConditionalRequestConflict"}:
                raise CheckpointConflict("Checkpoint object already exists") from None
            raise RuntimeError(f"S3 {method} failed: {code}") from None

    async def read(self, key: str) -> dict[str, Any]:
        return await self.s3("get_object", Bucket=self.bucket, Key=key)

    async def write(self, key: str, value: dict[str, Any], *, create: bool = False) -> None:
        await self.s3(
            "put_object", Bucket=self.bucket, Key=key, Body=json.dumps(value).encode(),
            ContentType="application/json", ServerSideEncryption="AES256",
            **({"IfNoneMatch": "*"} if create else {}),
        )

    async def url(self, method: str, key: str, **kwargs: Any) -> str:
        return await self.s3(
            "generate_presigned_url", ClientMethod=method, ExpiresIn=900,
            Params={"Bucket": self.bucket, "Key": key, **kwargs},
        )

    def reference(self, key: str) -> str:
        return f"kubernetes:{self.settings.kubernetes_namespace}:{self.bucket}:{key}"

    async def manifest(self, reference: str) -> dict[str, Any]:
        provider, namespace, bucket, key = reference.split(":", 3)
        if (
            provider != "kubernetes" or namespace != self.settings.kubernetes_namespace or bucket != self.bucket
            or not re.fullmatch(re.escape(self.key("checkpoints/")) + r"[0-9a-f]{32}\.json", key)
        ):
            raise ValueError("Checkpoint belongs to another Kubernetes installation")
        value = await self.read(key)
        if (
            value.get("version") != 1 or value.get("namespace") != namespace
            or value.get("key") != key[:-5] + ".tar.gz"
            or not re.fullmatch(IMAGE, value.get("image", ""))
            or not re.fullmatch(r"[0-9a-f]{64}", value.get("sha256", ""))
            or type(value.get("size")) is not int or not 0 < value["size"] <= MAX_ARCHIVE
            or value.get("architecture") not in {"arm64", "amd64"}
        ):
            raise ValueError("Invalid Kubernetes checkpoint")
        return value

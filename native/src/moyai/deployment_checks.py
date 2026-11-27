"""Bounded connection checks for Docker installations."""

from __future__ import annotations

import asyncio
from collections.abc import Mapping
from typing import cast

import httpx
import psycopg
from botocore.exceptions import BotoCoreError, ClientError
from cryptography.fernet import InvalidToken
from grpclib import GRPCError
from modal import Client as ModalClient
from modal.exception import Error as ModalError
from pydantic import SecretStr
from pydantic_settings import BaseSettings
from temporalio.api.workflowservice.v1 import DescribeNamespaceRequest
from temporalio.client import Client
from temporalio.service import RPCError

from .deployment_config import InstallationError
from .product_config import ProductConfigurationError, load_product_config
from .security import Security
from .settings import Settings
from .storage import ObjectStore


def settings(values: Mapping[str, str]) -> Settings:
    return cast(Settings, cast(type[BaseSettings], Settings)(
        _env_file=None,
        product_mode=values["MOYAI_PRODUCT_MODE"],
        data_dir=values["DATA_DIR"],
        database_url=values["MOYAI_DATABASE_URL"],
        database_schema=values["MOYAI_NATIVE_DATABASE_SCHEMA"],
        native_schema_mode="verify",
        encryption_key=SecretStr(
            values["MOYAI_NATIVE_ENCRYPTION_KEY"] if values["MOYAI_PRODUCT_MODE"] == "existing"
            else values["ENCRYPTION_KEY"]
        ),
        workspace_password=SecretStr(values["WORKSPACE_PASSWORD"]),
        gateway_url=values["LITELLM_API_BASE"],
        gateway_key=SecretStr(values["LITELLM_API_KEY"]),
        default_model=values["AGENT_MODEL"],
        temporal_address=values["TEMPORAL_ADDRESS"],
        temporal_namespace=values["TEMPORAL_NAMESPACE"],
        temporal_queue=values["MOYAI_NATIVE_TASK_QUEUE"],
        temporal_tls=values.get("TEMPORAL_TLS", "true").lower() == "true",
        temporal_api_key=SecretStr(values.get("TEMPORAL_API_KEY", "")),
        artifact_provider=values.get("MOYAI_ARTIFACT_PROVIDER", values.get("OBJECT_STORAGE_PROVIDER", "s3")),
        azure_storage_account_url=values.get("AZURE_STORAGE_ACCOUNT_URL", ""),
        artifact_bucket=values["OBJECT_STORAGE_BUCKET"],
        artifact_endpoint=values.get("OBJECT_STORAGE_ENDPOINT", ""),
        artifact_region=values.get("OBJECT_STORAGE_REGION", "us-east-1"),
        artifact_prefix=values["MOYAI_NATIVE_OBJECT_PREFIX"],
        artifact_access_key_id=SecretStr(values.get("OBJECT_STORAGE_ACCESS_KEY_ID", "")),
        artifact_secret_access_key=SecretStr(values.get("OBJECT_STORAGE_SECRET_ACCESS_KEY", "")),
        artifact_session_token=SecretStr(values.get("OBJECT_STORAGE_SESSION_TOKEN", "")),
        sandbox_provider=values.get("SANDBOX_PROVIDER", "modal"),
        azure_subscription_id=values.get("AZURE_SUBSCRIPTION_ID", ""),
        azure_resource_group=values.get("AZURE_RESOURCE_GROUP", ""),
        azure_location=values.get("AZURE_LOCATION", ""),
        azure_sandbox_group=values.get("AZURE_SANDBOX_GROUP", ""),
        azure_sandbox_endpoint=values.get("AZURE_SANDBOX_ENDPOINT", ""),
        azure_sandbox_disk=values.get("AZURE_SANDBOX_DISK", "ubuntu"),
        azure_sandbox_disk_id=values.get("AZURE_SANDBOX_DISK_ID", ""),
        azure_sandbox_cpu=values.get("AZURE_SANDBOX_CPU", "2000m"),
        azure_sandbox_memory=values.get("AZURE_SANDBOX_MEMORY", "4096Mi"),
        azure_sandbox_vnet_connection=values.get("AZURE_SANDBOX_VNET_CONNECTION", ""),
        azure_client_id=values.get("AZURE_CLIENT_ID", ""),
        modal_runtime=values.get("MOYAI_MODAL_RUNTIME", "vm"),
        lambda_region=values.get("LAMBDA_REGION", "us-east-1"),
        lambda_profile=values.get("LAMBDA_PROFILE", ""),
        lambda_image=values.get("LAMBDA_IMAGE", ""),
        lambda_image_version=values.get("LAMBDA_IMAGE_VERSION", ""),
        lambda_checkpoint_bucket=values.get("LAMBDA_CHECKPOINT_BUCKET", ""),
        lambda_checkpoint_prefix=values.get("LAMBDA_CHECKPOINT_PREFIX", "moyai-native-lambda"),
        lambda_execution_role_arn=values.get("LAMBDA_EXECUTION_ROLE_ARN", ""),
        lambda_egress_connector=values.get("LAMBDA_EGRESS_CONNECTOR", ""),
        lambda_checkpoint_timeout=values.get("SNAPSHOT_TIMEOUT_SECONDS", "900"),
    ))


async def temporal(values: Mapping[str, str]) -> Client:
    client = await Client.connect(
        values["TEMPORAL_ADDRESS"], namespace=values["TEMPORAL_NAMESPACE"],
        tls=values.get("TEMPORAL_TLS", "true").lower() == "true",
        api_key=values.get("TEMPORAL_API_KEY") or None,
    )
    await client.workflow_service.describe_namespace(DescribeNamespaceRequest(
        namespace=values["TEMPORAL_NAMESPACE"],
    ))
    return client


def validate(values: Mapping[str, str]) -> Settings:
    """Validate configuration without opening service connections."""
    try:
        load_product_config(values)
    except ProductConfigurationError as error:
        raise InstallationError(str(error)) from None
    configured = settings(values)
    configured.validate_worker()
    return configured


async def check(values: Mapping[str, str], *, providers: bool = True) -> dict[str, str]:
    report = {}
    configured = validate(values)
    component = "postgres"
    try:
        async with asyncio.timeout(90):
            async with await psycopg.AsyncConnection.connect(
                values["MOYAI_DATABASE_URL"], connect_timeout=5,
            ) as connection:
                await connection.execute("SELECT 1")
            report[component] = "connected"
            component = "object_storage"
            objects = ObjectStore(configured, Security(configured.master_key))
            marker = b"Moyai Docker installation storage check v1"
            reference = await objects.put(marker)
            if await objects.get(reference) != marker:
                raise InstallationError("The storage round trip returned different bytes.")
            report[component] = "verified"
            component = "temporal"
            await temporal(values)
            report[component] = "namespace_verified"
            if providers:
                component = "gateway"
                async with httpx.AsyncClient(timeout=15) as client:
                    response = await client.get(
                        configured.gateway_url.rstrip("/") + "/models",
                        headers={"Authorization": "Bearer " + values["LITELLM_API_KEY"]},
                    )
                    response.raise_for_status()
                    catalog = response.json()
                    if not isinstance(catalog, dict) or not isinstance(catalog.get("data"), list):
                        raise InstallationError("The gateway did not return an OpenAI-compatible model catalog.")
                    if not any(
                        isinstance(item, dict) and item.get("id") == values["AGENT_MODEL"] for item in catalog["data"]
                    ):
                        raise InstallationError("The selected model is not available to the supplied key.")
                report[component] = "model_listed"
                if configured.sandbox_provider == "azure":
                    from .azure_control import AzureControl
                    component = "azure"
                    await AzureControl(configured).check_connectivity()
                    report[component] = "sandbox_group_and_disk_verified"
                elif configured.sandbox_provider == "lambda":
                    from .lambda_control import LambdaControl
                    component = "lambda"
                    control = LambdaControl(configured)
                    image = await control.aws(
                        "lambda-microvms", "get_microvm_image_version",
                        imageIdentifier=configured.lambda_image, imageVersion=configured.lambda_image_version,
                    )
                    if image.get("state") != "SUCCESSFUL":
                        raise InstallationError("The pinned Lambda image version is not ready.")
                    await control.aws("s3", "head_bucket", Bucket=configured.lambda_checkpoint_bucket)
                    report[component] = "image_and_bucket_verified"
                else:
                    component = "modal"
                    modal_client = await ModalClient.from_credentials.aio(values["MODAL_TOKEN_ID"], values["MODAL_TOKEN_SECRET"])
                    await modal_client.hello.aio()
                    report[component] = "authenticated"
        return report
    except InstallationError:
        raise
    except (
        OSError, ValueError, RuntimeError, KeyError, psycopg.Error, BotoCoreError, ClientError,
        InvalidToken, httpx.HTTPError, RPCError, GRPCError, ModalError,
    ):
        raise InstallationError(
            f"The {component} check failed; verify its endpoint, credentials, permissions, and network access."
        ) from None

"""Real Temporal routing tests; scripted models supplement the actual-app demo."""

from __future__ import annotations

import asyncio

import pytest
from pydantic import ValidationError
from temporalio.api.deployment.v1 import WorkerDeploymentVersion as ProtoVersion
from temporalio.api.workflowservice.v1 import (
    DescribeWorkerDeploymentRequest,
    DescribeWorkerDeploymentVersionRequest,
    SetWorkerDeploymentCurrentVersionRequest,
)
from temporalio.client import Client
from temporalio.common import WorkerDeploymentVersion
from temporalio.service import RPCError, RPCStatusCode

from moyai.deployment_handoff import DeploymentHandoff
from moyai.settings import Settings


async def promote(client: Client, deployment: str, build: str) -> None:
    """Wait for all four real pollers, then change routing with a CAS token."""
    async with asyncio.timeout(30):
        while True:
            try:
                version = await client.workflow_service.describe_worker_deployment_version(
                    DescribeWorkerDeploymentVersionRequest(
                        namespace=client.namespace,
                        deployment_version=ProtoVersion(deployment_name=deployment, build_id=build),
                    ),
                )
                if len({queue.name for queue in version.worker_deployment_version_info.task_queue_infos}) == 4:
                    break
            except RPCError as error:
                if error.status != RPCStatusCode.NOT_FOUND:
                    raise
            await asyncio.sleep(.1)
    state = await client.workflow_service.describe_worker_deployment(DescribeWorkerDeploymentRequest(
        namespace=client.namespace, deployment_name=deployment,
    ))
    await client.workflow_service.set_worker_deployment_current_version(
        SetWorkerDeploymentCurrentVersionRequest(
            namespace=client.namespace, deployment_name=deployment, build_id=build,
            conflict_token=state.conflict_token, identity="moyai-checkpoint-test",
        ),
    )


@pytest.mark.parametrize("deployment,build", [("fleet", ""), ("", "blue")])
def test_partial_worker_identity_cannot_enable_versioned_polling(deployment, build):
    with pytest.raises(ValidationError, match="configured together"):
        Settings(_env_file=None, worker_deployment=deployment, worker_build_id=build)


def test_stale_or_unversioned_requests_cannot_move_another_release():
    request = DeploymentHandoff("release-1", "fleet", "blue")
    assert request.applies_to(WorkerDeploymentVersion("fleet", "blue"))
    assert not request.applies_to(WorkerDeploymentVersion("fleet", "green"))
    assert not request.applies_to(WorkerDeploymentVersion("another-fleet", "blue"))
    assert not request.applies_to(None)

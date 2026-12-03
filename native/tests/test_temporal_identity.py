from __future__ import annotations

import asyncio
from datetime import timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import UUID, uuid4

import pytest
from temporalio.api.namespace.v1 import NamespaceInfo
from temporalio.api.workflowservice.v1 import DescribeNamespaceResponse
from temporalio.service import RPCError, RPCStatusCode

from moyai.temporal_identity import (
    TemporalIdentityError,
    describe_namespace_id,
    parse_namespace_id,
    verify_namespace_id,
)


@pytest.mark.parametrize("value", [
    None, "", 42, UUID(int=1), str(UUID(int=0)), uuid4().hex,
    "a91ad359-87b2-49b2-8f57-8b8ce54c8863".upper(),
    "{a91ad359-87b2-49b2-8f57-8b8ce54c8863}", "synthetic-secret",
])
def test_identity_requires_a_canonical_nonzero_uuid(value):
    with pytest.raises(TemporalIdentityError, match="canonical nonzero") as error:
        parse_namespace_id(value)
    assert "synthetic-secret" not in str(error.value)


def client(identity):
    return SimpleNamespace(
        namespace="synthetic-namespace",
        workflow_service=SimpleNamespace(describe_namespace=AsyncMock(return_value=DescribeNamespaceResponse(
            namespace_info=NamespaceInfo(id=str(identity)),
        ))),
    )


async def test_describe_and_verify_use_the_actual_client_with_bounded_read_only_rpc():
    identity = uuid4()
    connected = client(identity)
    assert await describe_namespace_id(connected) == identity
    await verify_namespace_id(connected, identity)
    request = connected.workflow_service.describe_namespace.call_args.args[0]
    assert request.namespace == connected.namespace
    assert connected.workflow_service.describe_namespace.call_args.kwargs == {
        "retry": False, "timeout": timedelta(seconds=10),
    }
    with pytest.raises(TemporalIdentityError, match="differs"):
        await verify_namespace_id(connected, uuid4())


@pytest.mark.parametrize("failure", [
    RPCError("synthetic-secret", RPCStatusCode.NOT_FOUND, b""),
    RPCError("synthetic-secret", RPCStatusCode.UNAVAILABLE, b""),
    TimeoutError("synthetic-secret"), OSError("synthetic-secret"),
])
async def test_describe_failures_are_safe_and_never_register(failure):
    connected = client(uuid4())
    connected.workflow_service.describe_namespace.side_effect = failure
    with pytest.raises(TemporalIdentityError) as error:
        await describe_namespace_id(connected)
    assert "synthetic-secret" not in str(error.value)


async def test_cancellation_is_not_reclassified_as_identity_failure():
    connected = client(uuid4())
    connected.workflow_service.describe_namespace.side_effect = asyncio.CancelledError
    with pytest.raises(asyncio.CancelledError):
        await describe_namespace_id(connected)

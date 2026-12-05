"""Read and verify a namespace binding using the caller's actual Temporal client."""

from __future__ import annotations

import asyncio
from datetime import timedelta
from uuid import UUID

from temporalio.api.workflowservice.v1 import DescribeNamespaceRequest
from temporalio.client import Client
from temporalio.service import RPCError


class TemporalIdentityError(RuntimeError):
    """A bounded, credential-free namespace identity failure."""


def parse_namespace_id(value: object) -> UUID:
    """Require the canonical, nonzero UUID representation used in receipts."""
    try:
        if not isinstance(value, str):
            raise TypeError
        identity = UUID(value)
        if not identity.int or str(identity) != value:
            raise ValueError
        return identity
    except (ValueError, TypeError, AttributeError):
        raise TemporalIdentityError("Temporal namespace identity must be a canonical nonzero UUID.") from None


async def describe_namespace_id(client: Client) -> UUID:
    """Describe only; never register a missing namespace or change a binding."""
    try:
        async with asyncio.timeout(10):
            response = await client.workflow_service.describe_namespace(
                DescribeNamespaceRequest(namespace=client.namespace),
                retry=False, timeout=timedelta(seconds=10),
            )
        return parse_namespace_id(response.namespace_info.id)
    except (RPCError, TimeoutError, OSError):
        raise TemporalIdentityError(
            "Cannot verify the Temporal namespace identity; check namespace availability and access."
        ) from None


async def verify_namespace_id(client: Client, expected_id: UUID) -> None:
    if not isinstance(expected_id, UUID) or not expected_id.int:
        raise TemporalIdentityError("A valid recorded Temporal namespace identity is required.")
    if await describe_namespace_id(client) != expected_id:
        raise TemporalIdentityError(
            "The Temporal namespace identity differs from the installation receipt; execution remains closed."
        )

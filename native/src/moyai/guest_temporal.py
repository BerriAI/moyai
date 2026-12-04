"""Short-lived namespace credentials for Temporal's built-in JWT authorizer.

The dedicated signing key never enters a guest. A namespace belongs to the
logical execution so replacement computers can replay the same history.
Replacement admission must prove the previous worker stopped before issuing a
new incarnation: namespace-level JWT authorization alone cannot fence a worker.
"""

from __future__ import annotations

import hashlib
import json
from datetime import UTC, datetime, timedelta
from uuid import UUID

import jwt
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.rsa import RSAPrivateKey
from google.protobuf.duration_pb2 import Duration
from jwt.algorithms import RSAAlgorithm
from pydantic import BaseModel, ConfigDict, SecretStr
from sqlalchemy import select
from temporalio.api.operatorservice.v1 import DeleteNamespaceRequest
from temporalio.api.workflowservice.v1 import DescribeNamespaceRequest, RegisterNamespaceRequest
from temporalio.client import Client
from temporalio.service import RPCError, RPCStatusCode

from .contracts import RunScope
from .database import Database
from .guest_contracts import GuestAccessDenied, GuestCredential
from .guest_models import GuestNamespace
from .models import now
from .temporal_identity import parse_namespace_id

TOKEN_LIFETIME = timedelta(minutes=10)


class GuestPublicKey(BaseModel):
    model_config = ConfigDict(frozen=True, json_schema_serialization_defaults_required=True)

    kty: str
    kid: str
    use: str
    alg: str
    n: str
    e: str


class GuestPublicKeys(BaseModel):
    model_config = ConfigDict(frozen=True, json_schema_serialization_defaults_required=True)

    keys: list[GuestPublicKey]


class GuestTokenIssuer:
    def __init__(self, pem: SecretStr):
        key = serialization.load_pem_private_key(pem.get_secret_value().encode(), password=None)
        if not isinstance(key, RSAPrivateKey) or key.key_size < 2048:
            raise ValueError("Guest Temporal credentials require a dedicated RSA key of at least 2048 bits.")
        self.key = key
        public = json.loads(RSAAlgorithm.to_jwk(key.public_key()))
        self.kid = hashlib.sha256(json.dumps(public, sort_keys=True).encode()).hexdigest()
        self.public = GuestPublicKey(**public, kid=self.kid, use="sig", alg="RS256")

    def issue(self, credential: GuestCredential) -> SecretStr:
        stamp = datetime.now(UTC)
        expires = min(stamp + TOKEN_LIFETIME, datetime.fromisoformat(credential.expires_at))
        if expires <= stamp:
            raise GuestAccessDenied()
        return SecretStr(jwt.encode(
            {
                "sub": f"{credential.execution_id}/{credential.incarnation}",
                "permissions": [f"moyai-guest-{credential.execution_id}:write"],
                "iat": stamp, "nbf": stamp - timedelta(seconds=5), "exp": expires,
            },
            self.key, algorithm="RS256", headers={"kid": self.kid},
        ))


class GuestNamespaces:
    def __init__(self, database: Database, client: Client):
        self.database, self.client = database, client

    async def ensure(self, scope: RunScope) -> tuple[str, UUID]:
        binding = scope.guest
        if binding is None:
            raise GuestAccessDenied()
        async with self.database.sessions.begin() as db:
            await self.database.fence_scope(db, scope)
            row = await db.get(GuestNamespace, binding.execution_id)
            if row is None:
                row = GuestNamespace(
                    execution_id=binding.execution_id,
                    namespace=f"moyai-guest-{binding.execution_id}",
                )
                db.add(row)
            if row.retired_at is not None or row.namespace_deleted_at is not None:
                raise GuestAccessDenied()
            name, recorded = row.namespace, row.namespace_id
        request = DescribeNamespaceRequest(namespace=name)
        try:
            described = await self.client.workflow_service.describe_namespace(request)
        except RPCError as error:
            if error.status != RPCStatusCode.NOT_FOUND or recorded is not None:
                raise
            try:
                await self.client.workflow_service.register_namespace(RegisterNamespaceRequest(
                    namespace=name, workflow_execution_retention_period=Duration(seconds=86400),
                    data={"moyai_execution": binding.execution_id},
                ))
            except RPCError as race:
                if race.status != RPCStatusCode.ALREADY_EXISTS:
                    raise
            described = await self.client.workflow_service.describe_namespace(request)
        namespace_id = parse_namespace_id(described.namespace_info.id)
        if described.namespace_info.data.get("moyai_execution") != binding.execution_id:
            raise GuestAccessDenied()
        async with self.database.sessions.begin() as db:
            await self.database.fence_scope(db, scope)
            row = await db.get(GuestNamespace, binding.execution_id)
            if (
                row is None or row.retired_at is not None
                or row.namespace_id not in (None, str(namespace_id))
            ):
                raise GuestAccessDenied()
            row.namespace_id = str(namespace_id)
        return name, namespace_id

    async def delete_retired(self, *, execution_id: str | None = None) -> None:
        """Cleanup is retryable; retained tombstones prohibit namespace reuse."""
        async with self.database.sessions() as db:
            query = select(GuestNamespace).where(
                GuestNamespace.retired_at.is_not(None), GuestNamespace.namespace_deleted_at.is_(None),
            )
            if execution_id is not None:
                query = query.where(GuestNamespace.execution_id == execution_id)
            rows = list(await db.scalars(query.limit(100)))
        for row in rows:
            try:
                described = await self.client.workflow_service.describe_namespace(
                    DescribeNamespaceRequest(namespace=row.namespace),
                )
                identity = str(parse_namespace_id(described.namespace_info.id))
                if (
                    (row.namespace_id is not None and identity != row.namespace_id)
                    or described.namespace_info.data.get("moyai_execution") != row.execution_id
                ):
                    raise GuestAccessDenied()
                await self.client.operator_service.delete_namespace(DeleteNamespaceRequest(namespace=row.namespace))
            except RPCError as error:
                if error.status != RPCStatusCode.NOT_FOUND:
                    raise
            async with self.database.sessions.begin() as db:
                saved = await db.get(GuestNamespace, row.execution_id)
                if saved is not None and saved.retired_at is not None:
                    saved.namespace_deleted_at = now()

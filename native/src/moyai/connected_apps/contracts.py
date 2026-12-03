"""Validated values shared by browser login, broker storage and execution."""

from __future__ import annotations

import hashlib
import json
import re
from datetime import datetime
from typing import Literal, Self
from urllib.parse import urlsplit
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, SecretStr, field_validator, model_validator

PROTOCOL = 1
MAX_LOGIN_SECONDS = 12 * 60 * 60
MAX_ACCESS_SECONDS = 10 * 60
LOGIN_TRANSACTION_SECONDS = 10 * 60
SCOPES = (
    "identity:read", "models:read", "models:invoke", "mcp:read",
    "mcp:invoke", "skills:read", "agents:read", "agents:invoke",
)
RESOURCE_ROUTES: tuple[tuple[Literal["GET", "POST"], str, str], ...] = (
    ("GET", "/connected_apps/me", "identity:read"),
    ("GET", "/v1/models", "models:read"),
    ("POST", "/v1/chat/completions", "models:invoke"),
    ("POST", "/v1/responses", "models:invoke"),
    ("POST", "/v1/responses/compact", "models:invoke"),
    ("GET", "/mcp-rest/tools/list", "mcp:read"),
    ("POST", "/mcp-rest/tools/call", "mcp:invoke"),
    ("GET", "/skill-hub/skills", "skills:read"),
    ("GET", "/skill-hub/skills/{name}", "skills:read"),
    ("GET", "/skill-hub/skills/{name}/archive", "skills:read"),
    ("GET", "/v1/agents", "agents:read"),
    ("GET", "/a2a/{agent_id}/.well-known/agent-card.json", "agents:read"),
    ("GET", "/a2a/{agent_id}/.well-known/agent.json", "agents:read"),
    ("POST", "/a2a/{agent_id}", "agents:invoke"),
    ("POST", "/a2a/{agent_id}/message/send", "agents:invoke"),
    ("POST", "/v1/a2a/{agent_id}/message/send", "agents:invoke"),
)


class Contract(BaseModel):
    model_config = ConfigDict(
        extra="forbid", frozen=True, hide_input_in_errors=True,
        json_schema_serialization_defaults_required=True,
    )

    @field_validator("protocol_version", mode="before", check_fields=False)
    @classmethod
    def integer_version(cls, value):
        if type(value) is not int:
            raise ValueError("Protocol versions must be integers.")
        return value


def canonical_base(value: str) -> str:
    """An operator-controlled HTTPS origin, optionally with a canonical prefix."""
    parsed = urlsplit(value)
    if (
        parsed.scheme != "https" or not parsed.hostname or parsed.username is not None
        or parsed.password is not None or parsed.query or parsed.fragment
        or "\\" in value or any(ord(char) <= 32 or ord(char) >= 127 for char in value)
    ):
        raise ValueError("Use an HTTPS Gateway URL without credentials, query or fragment.")
    _ = parsed.port
    from app.public_url import base_path

    base_path(value)
    return value.rstrip("/")


class PublicKey(Contract):
    kty: Literal["EC"] = "EC"
    crv: Literal["P-256"] = "P-256"
    x: str = Field(pattern=r"^[A-Za-z0-9_-]{43}$")
    y: str = Field(pattern=r"^[A-Za-z0-9_-]{43}$")


class RegistrationBundle(Contract):
    protocol_version: Literal[1] = 1
    installation_id: UUID
    redirect_uri: str
    client_auth_jwk: PublicKey
    client_auth_jkt: str = Field(pattern=r"^[A-Za-z0-9_-]{43}$")
    dpop_jwk: PublicKey
    dpop_jkt: str = Field(pattern=r"^[A-Za-z0-9_-]{43}$")


class ResourceRoute(Contract):
    method: Literal["GET", "POST"]
    path: str
    scope: str
    rpc_method: Literal["message/send"] | None = None


class Capability(Contract):
    protocol_version: Literal[1]
    qualification: bool = Field(default=False, strict=True)
    issuer: str
    resource: str
    gateway_instance_id: UUID
    authorization_endpoint: str
    token_endpoint: str
    revocation_endpoint: str
    pairing_verification_endpoint: str
    identity_endpoint: str
    code_challenge_methods_supported: list[Literal["S256"]]
    token_endpoint_auth_methods_supported: list[Literal["private_key_jwt"]]
    token_endpoint_auth_signing_alg_values_supported: list[Literal["ES256"]]
    dpop_signing_alg_values_supported: list[Literal["ES256"]]
    scopes_supported: list[str]
    resource_routes: list[ResourceRoute]

    @model_validator(mode="after")
    def supported_contract(self) -> Self:
        base = canonical_base(self.issuer)
        if base != self.issuer or self.resource != base:
            raise ValueError("Gateway issuer and resource must match the configured canonical base.")
        for name, path in (
            ("authorization_endpoint", "/authorize"), ("token_endpoint", "/token"),
            ("revocation_endpoint", "/revoke"), ("pairing_verification_endpoint", "/connected_apps/pairing/verify"),
            ("identity_endpoint", "/connected_apps/me"),
        ):
            if getattr(self, name) != base + path:
                raise ValueError("Gateway metadata contains an unsupported endpoint.")
        for name, values in (
            ("code_challenge_methods_supported", ["S256"]),
            ("token_endpoint_auth_methods_supported", ["private_key_jwt"]),
            ("token_endpoint_auth_signing_alg_values_supported", ["ES256"]),
            ("dpop_signing_alg_values_supported", ["ES256"]),
            ("scopes_supported", list(SCOPES)),
        ):
            if getattr(self, name) != values:
                raise ValueError("Gateway metadata does not implement the supported protocol.")
        expected = [
            ResourceRoute(method=method, path=path, scope=scope,
                          rpc_method="message/send" if scope == "agents:invoke" else None)
            for method, path, scope in RESOURCE_ROUTES
        ]
        if self.resource_routes != expected:
            raise ValueError("Gateway route contract does not match protocol version 1.")
        return self


class Pairing(Contract):
    client_id: str = Field(pattern=r"^llmca_client_[A-Za-z0-9_-]{43}$")
    installation_id: UUID
    connected_apps: Capability


class GatewayIdentity(Contract):
    issuer: str = Field(min_length=1, max_length=2048)
    gateway_instance_id: UUID
    sub: UUID
    grant_id: UUID
    context_kind: Literal["team", "personal"]
    team_id: str | None
    team_incarnation_id: UUID | None
    grant_expires_at: datetime
    display_name: str | None = Field(default=None, max_length=200)

    @field_validator("grant_expires_at")
    @classmethod
    def aware_deadline(cls, value: datetime) -> datetime:
        if value.tzinfo is None:
            raise ValueError("Grant expiry requires a timezone.")
        return value

    @model_validator(mode="after")
    def context(self) -> Self:
        if self.context_kind == "personal":
            if self.team_id is not None or self.team_incarnation_id is not None:
                raise ValueError("Personal context cannot include a team.")
        elif not self.team_id or not self.team_incarnation_id:
            raise ValueError("Team context requires both team identifiers.")
        return self

    @property
    def context_id(self) -> str:
        """Durable data scope, deliberately independent of login/token rotation."""
        values = [str(self.gateway_instance_id), str(self.sub), self.context_kind,
                  str(self.team_incarnation_id) if self.team_incarnation_id else None]
        return hashlib.sha256(json.dumps(values, separators=(",", ":")).encode()).hexdigest()


class Binding(Contract):
    """Safe execution reference; resolving it never selects a user's latest login."""

    session_id: UUID
    grant_id: UUID
    context_id: str = Field(pattern=r"^[0-9a-f]{64}$")
    revision: int = Field(ge=1, strict=True)


class Tokens(Contract):
    access_token: SecretStr
    refresh_token: SecretStr
    token_type: Literal["DPoP"]
    expires_in: int = Field(gt=0, le=MAX_ACCESS_SECONDS, strict=True)
    scope: str
    grant_expires_at: datetime

    @field_validator("access_token", "refresh_token")
    @classmethod
    def token_namespace(cls, value: SecretStr, info) -> SecretStr:
        prefix = "llmca_at_" if info.field_name == "access_token" else "llmca_rt_"
        if re.fullmatch(prefix + r"[A-Za-z0-9_-]{43}", value.get_secret_value()) is None:
            raise ValueError("Gateway returned an invalid connected credential.")
        return value

    @field_validator("scope")
    @classmethod
    def supported_scopes(cls, value: str) -> str:
        parts = value.split(" ")
        if not parts or len(parts) != len(set(parts)) or any(part not in SCOPES for part in parts):
            raise ValueError("Gateway returned invalid scopes.")
        if "identity:read" not in parts:
            raise ValueError("Gateway identity scope is required.")
        return value

    @field_validator("grant_expires_at")
    @classmethod
    def aware_deadline(cls, value: datetime) -> datetime:
        return GatewayIdentity.aware_deadline(value)


class GatewaySessionView(Contract):
    paired: bool
    signed_in: bool
    base_url: str
    context_id: str | None = None
    context_kind: Literal["team", "personal"] | None = None
    team_id: str | None = None
    catalog_notice: str | None = None

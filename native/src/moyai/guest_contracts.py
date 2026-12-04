"""Credential-free references to server-admitted guest execution.

These references are lookup keys, never authority on their own. Only the
trusted broker resolves them to an admitted RunScope.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Final, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, SecretStr

GUEST_PROTOCOL = 2
# These are image/broker compatibility contracts, not user feature flags.
WORKSPACE_READ_PROFILE: Final = "workspace-reads-v1"
WORKSPACE_TOOLS_PROFILE: Final = "workspace-tools-v1"
WorkspaceProfile = Literal["workspace-reads-v1", "workspace-tools-v1", "ordinary-chat-v1"]
ORDINARY_CHAT_PROFILE: Final = "ordinary-chat-v1"
SUPPORTED_GUEST_PROFILES = (WORKSPACE_READ_PROFILE, WORKSPACE_TOOLS_PROFILE, ORDINARY_CHAT_PROFILE)

GUEST_ROUTE_PREFIX = "/broker/native/guest/v2"


@dataclass(frozen=True)
class GuestBinding:
    execution_id: str
    incarnation: str
    operation_id: str


class GuestCredential(BaseModel):
    model_config = ConfigDict(frozen=True, hide_input_in_errors=True)

    execution_id: str
    incarnation: str
    token: SecretStr
    expires_at: str
    root_id: str
    model_operation_id: str
    profile: WorkspaceProfile | None = None
    protocol: Literal[2] = GUEST_PROTOCOL


class GuestOperationRef(BaseModel):
    model_config = ConfigDict(frozen=True, json_schema_serialization_defaults_required=True)

    id: str
    run_id: str
    kind: Literal["model", "tool", "helper"]
    name: str
    tool_call_id: str | None = None


class GuestToolCallInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    tool_call_id: str = Field(min_length=1, max_length=250)


class GuestHelperInput(GuestToolCallInput):
    """Existing public helper request schema."""


class GuestToolResult(BaseModel):
    model_config = ConfigDict(frozen=True, json_schema_serialization_defaults_required=True)

    # SDK-encoded ToolReturnPart, produced and retained by the trusted broker.
    result: str


class GuestHelperStart(BaseModel):
    model_config = ConfigDict(frozen=True, json_schema_serialization_defaults_required=True)

    task: str
    operation: GuestOperationRef


class GuestHelperResult(BaseModel):
    model_config = ConfigDict(frozen=True, json_schema_serialization_defaults_required=True)

    output: str


class GuestCompletion(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, hide_input_in_errors=True)

    protocol: Literal[2]
    terminal_operation_id: UUID


class GuestModelResult(BaseModel):
    """Trusted SDK response plus the operations it authorizes.

    ``response`` uses the SDK's own JSON representation, including media.
    The broker, not the guest, publishes this value.
    """

    model_config = ConfigDict(frozen=True, json_schema_serialization_defaults_required=True)

    response: str
    calls: list[GuestOperationRef] = Field(default_factory=list)


class GuestAccessDenied(PermissionError):
    """A bounded error that never contains tokens or guest-controlled content."""

    def __init__(self) -> None:
        super().__init__("Guest execution is expired, superseded, or outside its admitted scope.")


class GuestOperationConflict(PermissionError):
    def __init__(self) -> None:
        super().__init__("This guest operation does not match the accepted execution frontier.")

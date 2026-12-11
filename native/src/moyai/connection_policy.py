"""Connection policy shared by discovery, approval and dispatch."""

from typing import Literal, assert_never

from app.github import REPOSITORY
from pydantic import BaseModel, ConfigDict, Field
from pydantic.json_schema import SkipJsonSchema
from pydantic_ai.tools import ToolDefinition

from .gateway_config import GatewayConfig, GatewayDiscovery
from .mcp_remote import RemoteMCPConfig

PROHIBITED_TOOLS = frozenset({
    "merge_pull_request", "delete_repository", "delete_file",
    "pull_request_review_write", "create_and_submit_pull_request_review",
    "accept_merge_request", "save_merge_request_review", "delete_pipeline",  # GitLab's merge, review and delete.
})
ApprovalRequirement = Literal["always", "never", "connection"]


def read_only_tool(tool: ToolDefinition) -> bool:
    annotations = (tool.metadata or {}).get("annotations")
    if not isinstance(annotations, dict):
        return False
    return annotations.get("readOnlyHint") is True


def approval_requirement(tool: ToolDefinition) -> ApprovalRequirement:
    if tool.kind == "unapproved":
        return "always"
    if read_only_tool(tool):
        return "never"
    return "connection"


class GitHubInstructionSource(BaseModel):
    model_config = ConfigDict(extra="forbid")
    repository: str = Field(pattern="^" + REPOSITORY + "$", max_length=140)
    tool: str = Field(default="get_file_contents", pattern=r"^(?:[A-Za-z0-9_-]+[-_])?get_file_contents$", max_length=128)


class ConnectionPolicy(BaseModel):
    model_config = ConfigDict(extra="forbid")

    allowed_tools: list[str] | None = Field(default=None, max_length=200)
    require_approval: bool = True
    oauth: bool = False
    oauth_account: str = ""
    calendar_event_writes: bool = Field(default=False, exclude_if=lambda value: not value)
    use_proactively: bool = False
    attention_tools: list[str] | None = Field(default=None, max_length=200, exclude_if=lambda value: value is None)
    # How many of the connection's revisions changed only what Dot may read by itself. The server counts them,
    # and a person's chats follow the revision without them. Gmail and Calendar are not counted: Dot keeps
    # their watches and baselines on the revision chats see.
    attention_revisions: SkipJsonSchema[int] = Field(default=0, ge=0, exclude_if=lambda value: not value)
    product: dict[str, object] | None = None
    github_instructions: GitHubInstructionSource | None = Field(default=None, exclude_if=lambda value: value is None)
    mcp: RemoteMCPConfig | None = None
    gateway_login: bool = Field(default=False, exclude_if=lambda value: not value)
    gateway: GatewayConfig | None = None
    gateway_discovery: GatewayDiscovery | None = None

    def allows(self, operation: str) -> bool:
        if operation in PROHIBITED_TOOLS:
            return False
        if self.allowed_tools is None:
            return True
        return operation in self.allowed_tools

    def needs_approval(self, requirement: ApprovalRequirement) -> bool:
        match requirement:
            case "always":
                return True
            case "never":
                return False
            case "connection":
                return self.require_approval
            case _:
                assert_never(requirement)

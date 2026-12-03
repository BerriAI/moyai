"""Bind selected accounts to Harness's native service capabilities."""

from __future__ import annotations

from dataclasses import dataclass, replace
from typing import TYPE_CHECKING, Any, Literal, assert_never

from app.connector_errors import ConnectorReceipt
from fastapi import HTTPException
from pydantic import BaseModel, TypeAdapter, ValidationError
from pydantic_ai import RunContext
from pydantic_ai.capabilities import Toolset, durable_operation
from pydantic_ai.exceptions import ApprovalRequired, ToolFailed
from pydantic_ai.messages import ToolCallPart
from pydantic_ai.tools import ToolDefinition
from pydantic_ai.toolsets import AbstractToolset, CombinedToolset, DynamicToolset
from pydantic_ai.toolsets.abstract import ToolsetTool
from pydantic_ai_harness.github import GitHub
from pydantic_ai_harness.linear import Linear
from pydantic_ai_harness.notion import Notion
from pydantic_ai_harness.slack import Slack

from .connection_availability import (
    FAILURE_METADATA,
    AvailableConnectionToolset,
    DiscoveryBudget,
    configure_connector_mcp,
    unavailable_connection_tools,
)
from .connection_catalog import CatalogToolset, ConnectionCatalog
from .connection_policy import ApprovalRequirement, ConnectionPolicy, approval_requirement, read_only_tool
from .contracts import Grant, RunScope
from .github_workflow_types import RepositoryTarget, repository_target
from .security import Security

if TYPE_CHECKING:
    from .product_connections import ProductConnections

SERVICES: dict[
    str, type[GitHub[RunScope] | Linear[RunScope] | Notion[RunScope] | Slack[RunScope]]
] = {
    "github": GitHub, "linear": Linear, "notion": Notion, "slack": Slack,
}


@dataclass(frozen=True, slots=True)
class SelectedConnection:
    grant: Grant
    policy: ConnectionPolicy

    @property
    def prefix(self) -> str:
        return f"{self.grant.kind}_{self.grant.id[:8]}"

    @property
    def shared_github(self) -> bool:
        return self.grant.kind == "github" and self.policy.product is not None


def selected_connections(scope: RunScope) -> tuple[SelectedConnection, ...]:
    selected = tuple(
        SelectedConnection(grant, ConnectionPolicy.model_validate(grant.policy))
        for grant in sorted(scope.grants, key=lambda item: item.id)
    )
    if any(
        item.grant.kind not in SERVICES
        and item.grant.kind not in {"mcp", "litellm"}
        and not (
            item.grant.kind in {"gmail", "google_calendar"} and item.policy.oauth
            and item.grant.read_only and item.policy.product is None
        )
        and not (item.grant.kind == "gitlab" and item.policy.product is not None)
        for item in selected
    ):
        raise ValueError("Unsupported connected service.")
    if len({item.prefix for item in selected}) != len(selected):
        raise ValueError("Selected account tool prefixes collide.")
    return selected


class MCPConnectionCatalogToolset(CatalogToolset):
    """MCP definitions retain turn scope and require current authority on release."""

    async def get_tools(self, ctx: RunContext[RunScope]) -> dict[str, ToolsetTool[RunScope]]:
        from .runtime import current

        try:
            tools = await super().get_tools(ctx)
            await current().database.authorize_scope(ctx.deps)
            return tools
        except (PermissionError, HTTPException):
            self.catalog.discard(self.key)
            raise


def product_service() -> ProductConnections:
    from .runtime import current

    product = current().product_connections
    if product is None:
        raise PermissionError("Canonical product connections are not configured.")
    return product


class GitHubAllowed(BaseModel):
    kind: Literal["allowed"] = "allowed"
    requires_approval: bool


class GitHubRefused(BaseModel):
    kind: Literal["refused"] = "refused"
    message: str


class ConnectionTools(Toolset[RunScope]):
    @durable_operation("github_approval")
    async def github_approval(
        self, scope: RunScope, operation: str, target: RepositoryTarget,
        requirement: ApprovalRequirement = "connection",
    ) -> GitHubAllowed | GitHubRefused:
        from .product_github_routing import resolve_grant
        product = product_service()
        grants = tuple(item.grant for item in selected_connections(scope) if item.shared_github)
        try:
            grant = await resolve_grant(product, scope, grants, target, operation, writing=True)
        except ToolFailed as error:
            return GitHubRefused(message=str(error))
        policy = ConnectionPolicy.model_validate(grant.policy)
        return GitHubAllowed(requires_approval=policy.needs_approval(requirement))

    async def after_tool_validate(
        self, ctx: RunContext[RunScope], *, call: ToolCallPart,
        tool_def: ToolDefinition, args: dict[str, Any],
    ) -> dict[str, Any]:
        selector = (tool_def.metadata or {}).get("moyai_github_routing")
        if selector is None or read_only_tool(tool_def):
            return args
        if selector not in {"repository", "owner_repo"}:
            raise ToolFailed("Unknown GitHub repository selector.")
        try:
            target = repository_target(args, selector)
        except ValidationError as error:
            raise ToolFailed("Supply a valid explicit repository name or ID.") from error
        decision = await self.github_approval(
            ctx.deps, call.tool_name.removeprefix("github_"), target, approval_requirement(tool_def),
        )
        match decision:
            case GitHubRefused(message=message):
                raise ToolFailed(message)
            case GitHubAllowed(requires_approval=required):
                if required and not ctx.tool_call_approved:
                    raise ApprovalRequired
            case _:
                assert_never(decision)
        return args


def connection_tools(security: Security, *, read_only: bool = False) -> Toolset[RunScope]:
    catalog = ConnectionCatalog()

    def scoped(
        ctx: RunContext[RunScope], connection: SelectedConnection, budget: DiscoveryBudget,
    ) -> AbstractToolset[RunScope]:
        from .attention_policy import attention_reads

        grant, policy = connection.grant, connection.policy
        restricted = read_only or ctx.deps.attention
        reads = attention_reads(grant) if restricted else frozenset()
        if restricted and not reads:
            raise PermissionError("Attention requires an explicit read-only tool policy.")

        async def authorize() -> None:
            from .runtime import current

            await current().database.authorize_scope(ctx.deps)

        if policy.oauth:
            from .personal_oauth_tools import PersonalOAuthToolset

            service = product_service()
            native = (
                PersonalOAuthToolset(service, ctx.deps, grant) if grant.kind == "github"
                else service.toolset(ctx.deps, grant)
            ).filtered(
                lambda _ctx, tool: not grant.read_only or read_only_tool(tool),
            )
        elif grant.kind == "litellm":
            from .gateway_tools import gateway_toolset
            from .runtime import current

            native = gateway_toolset(current().database, ctx.deps, grant).filtered(
                lambda _ctx, tool: not grant.read_only or read_only_tool(tool),
            )
        elif grant.kind == "mcp":
            from .mcp_remote import remote_mcp_toolset
            from .runtime import current

            if policy.mcp is None or policy.product is not None:
                raise ValueError("Remote MCP connections require their own endpoint configuration.")
            runtime = current()

            native = remote_mcp_toolset(
                policy.mcp, security.unseal(grant.credential).decode(),
                runtime.settings.mcp_allowed_origins, identity=f"connection_{grant.id}",
                authorize=authorize,
            ).filtered(lambda _ctx, tool: not grant.read_only or read_only_tool(tool))
        elif policy.product is not None:
            native = product_service().toolset(ctx.deps, grant)
        else:
            credential = security.unseal(grant.credential).decode()
            if credential.strip().lower() == "oauth":
                raise ValueError("Server connections require a token; interactive OAuth is not supported here.")
            native = configure_connector_mcp(SERVICES[grant.kind](
                id=f"connection_{grant.id}", auth=credential, read_only=grant.read_only,
                include_instructions=False,
            ).get_toolset())

        async def prepare_approval(
            _ctx: RunContext[RunScope], definitions: list[ToolDefinition],
        ) -> list[ToolDefinition]:
            return [
                replace(tool, kind="unapproved") if policy.needs_approval(approval_requirement(tool)) else tool
                for tool in definitions
            ]

        scoped_tools = (
            native.filtered(lambda _ctx, tool: policy.allows(tool.name) and (
                not restricted or (tool.name in reads and read_only_tool(tool))
            ))
            .prepared(prepare_approval)
            .approval_required(lambda _ctx, tool, _args: policy.needs_approval(approval_requirement(tool)))
            .prefixed(connection.prefix)
            .defer_loading()
        )
        from .runtime import current

        return AvailableConnectionToolset(
            scoped_tools, grant.id, connection.prefix, authorize, budget, database=current().database,
        )

    def github(
        ctx: RunContext[RunScope], connections: tuple[SelectedConnection, ...], operation: str | None,
        budget: DiscoveryBudget,
    ) -> AbstractToolset[RunScope]:
        if not connections:
            return CombinedToolset([])
        from .product_github_checkout import checkout_toolset
        from .product_github_routing import RoutedGitHubToolset

        product = product_service()
        grants = tuple(item.grant for item in connections)
        checkout_grants = [item.grant for item in connections if item.policy.allows("checkout")]
        if operation == "checkout":
            if not checkout_grants:
                return CombinedToolset([])
            return checkout_toolset(product, ctx.deps, checkout_grants).defer_loading()
        async def prepare(
            _ctx: RunContext[RunScope], definitions: list[ToolDefinition],
        ) -> list[ToolDefinition]:
            return [
                replace(tool, defer_loading=FAILURE_METADATA not in (tool.metadata or {}))
                for tool in definitions
            ]

        routed = RoutedGitHubToolset(product, ctx.deps, grants, operation, budget=budget).prepared(prepare)
        if operation is not None or not checkout_grants:
            return routed
        return CombinedToolset([
            routed, checkout_toolset(product, ctx.deps, checkout_grants).defer_loading(),
        ])

    def build(ctx: RunContext[RunScope], tool_name: str | None = None) -> AbstractToolset[RunScope]:
        connections = selected_connections(ctx.deps)
        budget = DiscoveryBudget()
        if (read_only or ctx.deps.attention) and any(
            item.policy.product is not None and not (
                item.grant.kind == "slack"
                and item.policy.product.get("personal_owner") == ctx.deps.actor_id
                and item.policy.product.get("access") == "personal_reads"
            ) for item in connections
        ):
            raise PermissionError("Attention requires personal accounts, not workspace grants.")
        repositories = tuple(item for item in connections if item.shared_github)
        if tool_name is None:
            return CombinedToolset([
                *(scoped(ctx, item, budget) for item in connections if not item.shared_github),
                github(ctx, repositories, None, budget),
            ])
        for connection in connections:
            if tool_name.startswith(connection.prefix + "_"):
                return scoped(ctx, connection, budget)
        if tool_name.startswith("github_"):
            return github(ctx, repositories, tool_name.removeprefix("github_"), budget)
        return CombinedToolset([])

    def resolve(ctx: RunContext[RunScope]) -> AbstractToolset[RunScope] | None:
        from .runtime import current

        if not ctx.deps.grants:
            return None
        if (
            any(grant.kind == "github" for grant in ctx.deps.grants)
            and all(grant.policy.get("product") for grant in ctx.deps.grants)
        ):
            from .product_connections import ProductCatalogToolset

            return ProductCatalogToolset(
                catalog, ctx, lambda name: build(ctx, name), reconstruct=lambda tool: reconstruct(ctx, tool),
                database=current().database,
            )
        catalog_type = (
            MCPConnectionCatalogToolset if any(
                grant.kind in {"mcp", "litellm"} or grant.policy.get("oauth") for grant in ctx.deps.grants
            )
            else CatalogToolset
        )
        return catalog_type(
            catalog, ctx, lambda name: build(ctx, name), reconstruct=lambda tool: reconstruct(ctx, tool),
            database=current().database,
        )

    def reconstruct(ctx: RunContext[RunScope], tool: ToolDefinition) -> AbstractToolset[RunScope] | None:
        failure = (tool.metadata or {}).get(FAILURE_METADATA)
        if failure is not None:
            from .runtime import current

            receipt = TypeAdapter(ConnectorReceipt).validate_python(failure)
            for connection in selected_connections(ctx.deps):
                if connection.grant.id == receipt.get("source_id"):
                    async def authorize() -> None:
                        await current().database.authorize_scope(ctx.deps)

                    if tool.name != f"{connection.prefix}_connection_unavailable":
                        raise PermissionError("The source status does not match its selected connection.")
                    return unavailable_connection_tools(connection.prefix, receipt, authorize)
            raise PermissionError("The unavailable connection is no longer selected.")
        # Retain the exact recorded status definition for pre-contract histories.
        unavailable = (tool.metadata or {}).get("moyai_mcp_unavailable")
        if unavailable is not None:
            from .mcp_remote import unavailable_mcp_tools
            from .runtime import current

            for connection in selected_connections(ctx.deps):
                if connection.grant.kind == "mcp" and connection.grant.id == unavailable:
                    async def authorize() -> None:
                        await current().database.authorize_scope(ctx.deps)

                    return unavailable_mcp_tools(connection.grant.id, connection.prefix, authorize)
            raise PermissionError("The unavailable MCP connection is no longer selected.")
        if not (tool.metadata or {}).get("moyai_github_provider"):
            return None
        from .product_github_routing import RoutedGitHubToolset
        grants = tuple(item.grant for item in selected_connections(ctx.deps) if item.shared_github)
        return RoutedGitHubToolset(product_service(), ctx.deps, grants, tool).defer_loading()

    # Per-run factories execute in workflow code in the durable SDK. Resolve
    # selected accounts inside its get-tools/call-tool activities instead:
    # credential decryption and canonical provider imports are not replay-safe.
    # Provider schemas, transport, calls and deferred approvals stay SDK-owned.
    dynamic = DynamicToolset(resolve, id="moyai_connections", per_run_step=True)
    return ConnectionTools(
        dynamic.filtered(lambda _ctx, tool: read_only_tool(tool)) if read_only else dynamic,
        id="moyai_connections",
    )

"""Personal GitHub and GitLab use the host's own hosted tools with live user credentials."""

from __future__ import annotations

import asyncio
import logging
import re
from dataclasses import replace
from typing import TYPE_CHECKING, Any

import httpx
import httpx2
from app.connector_errors import ConnectorError
from mcp.shared.exceptions import MCPError
from pydantic_ai import RunContext
from pydantic_ai.exceptions import ToolFailed
from pydantic_ai.mcp import MCPToolset
from pydantic_ai.toolsets import AbstractToolset
from pydantic_ai.toolsets.abstract import ToolsetTool
from pydantic_ai_harness.github import GitHub

from .connection_catalog import ConnectionDefinitionChanged
from .connection_policy import read_only_tool
from .contracts import Grant, RunScope
from .mcp_remote import RemoteMCPConfig, remote_discovery_failure, remote_mcp_toolset

if TYPE_CHECKING:
    from .product_connections import ProductConnections

logger = logging.getLogger(__name__)

_CREDENTIAL_PATTERN = re.compile(
    r"(?i)(?:bearer|basic)\s+\S+|(?:gh[pousr]|github_pat)_[A-Za-z0-9_]+|glpat-[A-Za-z0-9_-]+|ya29\.[A-Za-z0-9._-]+",
)
_WWW_AUTH_PARAM_PATTERN = re.compile(r'(?i)\b(error(?:_description)?)=("[^"]*"|[^\s,]+)')


def redact_provider_text(text: str, *, limit: int = 200) -> str:
    cleaned = " ".join(_CREDENTIAL_PATTERN.sub("[REDACTED]", text).split())
    if len(cleaned) > limit:
        return cleaned[: limit - 1] + "…"
    return cleaned


def _safe_www_authenticate(header: str) -> str:
    if not header:
        return ""
    scheme = header.strip().split(None, 1)[0]
    parts = [scheme]
    for key, raw_value in _WWW_AUTH_PARAM_PATTERN.findall(header):
        parts.append(f"{key.lower()}={redact_provider_text(raw_value, limit=120)}")
    return " ".join(parts)


def _iter_exception_leaves(error: BaseException, seen: set[int] | None = None) -> list[BaseException]:
    visited = seen if seen is not None else set()
    if id(error) in visited:
        return []
    visited.add(id(error))
    if isinstance(error, BaseExceptionGroup):
        leaves: list[BaseException] = []
        for item in error.exceptions:
            leaves.extend(_iter_exception_leaves(item, visited))
        return leaves
    chained = error.__cause__ or error.__context__
    if chained is not None:
        nested = _iter_exception_leaves(chained, visited)
        return [error, *nested]
    return [error]


def safe_provider_error(error: BaseException) -> dict[str, Any]:
    """Extract credential-free HTTP/MCP diagnostics for operator logs."""
    chain = _iter_exception_leaves(error)
    for item in chain:
        if isinstance(item, (httpx.HTTPStatusError, httpx2.HTTPStatusError)):
            response = item.response
            try:
                body = response.text
            except Exception:  # noqa: BLE001 - unread streaming response
                body = response.reason_phrase or ""
            return {
                "error_type": type(item).__name__,
                "status_code": response.status_code,
                "www_authenticate": _safe_www_authenticate(response.headers.get("www-authenticate", "")),
                "detail": redact_provider_text(body or response.reason_phrase or ""),
            }
    for item in chain:
        if isinstance(item, MCPError):
            return {
                "error_type": type(item).__name__,
                "status_code": None,
                "www_authenticate": "",
                "detail": redact_provider_text(f"code={item.error.code} {item.error.message}"),
            }
    leaf = chain[-1] if chain else error
    return {
        "error_type": type(leaf).__name__,
        "status_code": None,
        "www_authenticate": "",
        "detail": redact_provider_text(str(leaf)),
    }


def _log_personal_mcp_failure(
    provider: str, operation: str, error: BaseException, *,
    connection_id: str | None = None, http_error: dict[str, Any] | None = None,
) -> None:
    info = safe_provider_error(error)
    if info["status_code"] is None and http_error is not None:
        info = {
            "error_type": info["error_type"],
            "status_code": http_error["status_code"],
            "www_authenticate": http_error["www_authenticate"],
            "detail": http_error["detail"] or info["detail"],
        }
    logger.warning(
        "Personal %s MCP %s failed: connection=%s error_type=%s status=%s www_authenticate=%s detail=%s",
        provider, operation, connection_id or "-",
        info["error_type"], info["status_code"], info["www_authenticate"] or "-", info["detail"] or "-",
    )


def _attach_http_error_observer(toolset: AbstractToolset[RunScope]) -> dict[str, Any]:
    """Capture the last >=400 HTTP response safely even when FastMCP wraps it into MCPError."""
    captured: dict[str, Any] = {}
    client = getattr(toolset, "client", None)
    transport = getattr(client, "transport", None)
    if transport is None or not hasattr(transport, "httpx_client_factory"):
        return captured

    async def observe_response(response: httpx.Response | httpx2.Response) -> None:
        if response.status_code < 400:
            return
        try:
            await response.aread()
            body = response.text
        except Exception:  # noqa: BLE001 - best-effort diagnostic capture
            body = response.reason_phrase or ""
        captured.clear()
        captured.update(
            status_code=response.status_code,
            www_authenticate=_safe_www_authenticate(response.headers.get("www-authenticate", "")),
            detail=redact_provider_text(body or response.reason_phrase or ""),
        )

    previous_factory = transport.httpx_client_factory

    def wrapped_factory(**kwargs: Any) -> Any:
        http_client = previous_factory(**kwargs) if previous_factory is not None else httpx.AsyncClient(**kwargs)
        hooks = http_client.event_hooks
        hooks.setdefault("response", []).append(observe_response)
        return http_client

    transport.httpx_client_factory = wrapped_factory
    return captured


async def probe_github_mcp(token: str, *, mcp_url: str | None = None) -> None:
    """Verify the newly issued personal GitHub token can list tools on hosted MCP."""
    github = GitHub[RunScope](
        id="github_connect_probe", auth=token, read_only=True, include_instructions=False,
    )
    if mcp_url is not None:
        github.url = mcp_url
    toolset = github.get_toolset()
    captured = _attach_http_error_observer(toolset)
    try:
        async with asyncio.timeout(15):
            async with toolset as active:
                if isinstance(active, MCPToolset):
                    await active.list_tools()
    except Exception as error:  # noqa: BLE001 - provider exceptions may contain credentials
        _log_personal_mcp_failure("github", "connect_probe", error, http_error=captured or None)
        raise ConnectorError(
            "GitHub tools could not be loaded with this authorization.",
            code="mcp_unavailable", dispatched=True,
        ) from None


class PersonalOAuthToolset(AbstractToolset[RunScope]):
    def __init__(self, service: ProductConnections, scope: RunScope, grant: Grant):
        self.service, self.scope, self.grant = service, scope, grant

    @property
    def id(self) -> str:
        return f"connection_{self.grant.id}"

    async def authorize(self, *, write: bool = False) -> None:
        await self.service.check(self.scope, self.grant, write=write)

    async def native(self, *, write: bool = False):
        value = await self.service.credentials(self.scope, self.grant, write=write)
        if self.grant.kind == "gitlab":
            # GitLab's tool server, on the GitLab the person signed in to. Its tools say which of them only read.
            return remote_mcp_toolset(
                RemoteMCPConfig(url=self.service.settings.gitlab_oauth_base_url + "/api/v4/mcp"),
                value["access_token"], (), identity=self.id,
            )
        github = GitHub[RunScope](
            id=self.id, auth=value["access_token"], read_only=self.grant.read_only or self.scope.attention,
            include_instructions=False,
        )
        if self.service.github_mcp_url is not None:
            github.url = self.service.github_mcp_url
        return github.get_toolset()

    async def get_tools(self, ctx: RunContext[RunScope]) -> dict[str, ToolsetTool[RunScope]]:
        from .personal_oauth import PersonalOAuthReconnectRequired

        captured: dict[str, Any] = {}
        try:
            native_toolset = await self.native()
            captured = _attach_http_error_observer(native_toolset)
            async with native_toolset as native:
                tools = await native.get_tools(ctx)
            await self.authorize()
            return {name: replace(tool, toolset=self) for name, tool in tools.items()}
        except PersonalOAuthReconnectRequired:
            raise  # The optional wrapper turns this into an unavailable-connection tool with reconnect guidance.
        except PermissionError:
            raise
        except Exception as error:  # Provider exceptions may contain credentials.
            _log_personal_mcp_failure(
                self.grant.kind, "get_tools", error, connection_id=self.grant.id, http_error=captured or None,
            )
            if self.grant.kind in ("github", "gitlab") and (
                remote_discovery_failure(error) or isinstance(error, ConnectorError)
            ):
                raise  # The optional wrapper turns this into "unavailable" and shows the chat nothing of the error.
            raise ToolFailed("Could not load this personal connection. Reconnect it in Settings if access expired.") from None

    async def call_tool(
        self, name: str, tool_args: dict[str, Any], ctx: RunContext[RunScope], tool: ToolsetTool[RunScope],
    ) -> Any:
        captured: dict[str, Any] = {}
        try:
            native_toolset = await self.native(write=not read_only_tool(tool.tool_def))
            captured = _attach_http_error_observer(native_toolset)
            async with native_toolset as native:
                current = (await native.get_tools(ctx)).get(name)
                if current is None or (
                    current.tool_def.parameters_json_schema != tool.tool_def.parameters_json_schema
                    or read_only_tool(current.tool_def) != read_only_tool(tool.tool_def)
                    or current.tool_def.metadata != tool.tool_def.metadata
                ):
                    raise ConnectionDefinitionChanged(
                        "The provider's tools changed. Discover them again before retrying."
                    )
                await self.authorize(write=not read_only_tool(tool.tool_def))
                result = await native.call_tool(
                    name, current.args_validator.validate_python(tool_args), ctx, current,
                )
                if read_only_tool(tool.tool_def):
                    await self.authorize()
                return result
        except (PermissionError, ConnectionDefinitionChanged):
            raise
        except Exception as error:  # noqa: BLE001 - provider exceptions may contain credentials
            _log_personal_mcp_failure(
                self.grant.kind, "call_tool", error, connection_id=self.grant.id, http_error=captured or None,
            )
            raise ToolFailed(
                "The personal provider operation was not confirmed. Check the result before retrying a change."
            ) from None

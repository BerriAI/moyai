"""Optional source discovery using SDK toolsets and the shared connector contract."""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any, Self

import httpx
import httpx2
from anyio import BrokenResourceError, ClosedResourceError, EndOfStream
from app.connector_errors import (
    ConnectorError,
    ConnectorPhase,
    ConnectorReceipt,
    connector_evidence,
    http_failure_policy,
    retry_after_seconds,
)
from app.connector_transport import transport_allowance
from fastmcp.exceptions import (
    McpError,  # pyright: ignore[reportPrivateImportUsage]
    ToolError,
)
from pydantic_ai import RunContext
from pydantic_ai.exceptions import ApprovalRequired, CallDeferred, ModelRetry, ToolFailed
from pydantic_ai.mcp import CallToolFunc, MCPToolset
from pydantic_ai.toolsets import AbstractToolset, FunctionToolset
from pydantic_ai.toolsets.abstract import ToolsetTool
from pydantic_ai.toolsets.wrapper import WrapperToolset

from .background_stop import finish
from .connection_policy import read_only_tool
from .connector_budgets import SourceAttempt, SourceBudgetRefused
from .connector_effects import (
    ConnectorEffect,
    connector_result_recorded,
    record_connector_result,
    recording_connector,
)
from .contracts import RunScope

if TYPE_CHECKING:
    from .database import Database

FAILURE_METADATA = "moyai_connection_failure"
SOURCE_DISCOVERY_SECONDS = 15.0
TOTAL_DISCOVERY_SECONDS = 30.0
retry_after = retry_after_seconds  # Preserve the existing connector contract export.


def provider_failure(error: BaseException, *, phase: ConnectorPhase) -> ConnectorError | None:
    """Classify only known remote failures; local authority and mixed groups escape.

    Neither a remote status nor an MCP error proves that a business write was
    rejected before dispatch. Operation-specific ledgers retain that decision.
    """
    if isinstance(error, ConnectorError):
        return error if error.origin == "provider" else None
    if isinstance(error, BaseExceptionGroup):
        failures = [provider_failure(item, phase=phase) for item in error.exceptions]
        if not failures or any(item is None for item in failures):
            return None
        # Do not let a transport teardown hide reconnect/permission/rate-limit
        # evidence from another leaf. Exception messages never leave this seam.
        selected = next(
            (item for item in failures if item is not None and item.status_code is not None),
            failures[0],
        )
        assert selected is not None
        combined = selected.detached()
        # One known-unsent leaf cannot settle a concurrent, potentially sent
        # operation. Error groups retain the most conservative dispatch evidence.
        combined.dispatched = False if all(item is not None and item.dispatched is False for item in failures) else None
        combined.rejected = all(
            item is not None and (item.rejected or item.dispatched is False) for item in failures
        )
        combined.progress = next((item.progress for item in failures if item and item.progress), None)
        return combined
    if isinstance(error, (ModelRetry, ToolFailed)):
        return provider_failure(error.__cause__, phase=phase) if error.__cause__ is not None else None
    if type(error) is RuntimeError and str(error).startswith("Client failed to connect:"):
        return provider_failure(error.__cause__, phase=phase) if error.__cause__ is not None else None
    dispatched = None if phase == "dispatch" else False
    if isinstance(error, (httpx.HTTPStatusError, httpx2.HTTPStatusError)):
        status = error.response.status_code
        code, retryable, delay = http_failure_policy(
            status, error.response.headers,
            github=error.request.url.host in {"api.github.com", "api.githubcopilot.com"}
            or "x-github-request-id" in error.response.headers,
        )
        message = {
            "reconnect_required": "Reconnect this source's account.",
            "access_denied": "The provider denied this source's request.",
            "rate_limited": "The provider rate-limited this source.",
        }.get(code, "The source returned an unsuccessful HTTP response.")
        return ConnectorError(
            message, code=code, dispatched=dispatched, status_code=status,
            retryable=retryable, retry_after=delay, origin="provider",
        )
    if isinstance(error, (McpError, ToolError)):
        return ConnectorError(
            "The MCP source returned a protocol error.", code="provider_protocol_error",
            dispatched=dispatched, origin="provider",
        )
    if isinstance(error, (
        httpx.TransportError, httpx2.TransportError, TimeoutError,
        BrokenResourceError, ClosedResourceError, EndOfStream,
    )):
        return ConnectorError(
            "The source could not complete its request.", code="connection_unavailable",
            dispatched=dispatched, retryable=True, origin="provider",
        )
    return None


def configure_connector_mcp[T: AbstractToolset[RunScope]](toolset: T) -> T:
    """Configure fresh SDK leaves at the known MCP error/completion seam."""
    def configure(leaf: AbstractToolset[RunScope]) -> None:
        if not isinstance(leaf, MCPToolset):
            return
        leaf.tool_error_behavior = "failed"
        previous = leaf.process_tool_call

        async def process(
            ctx: RunContext[Any], call: CallToolFunc, name: str, args: dict[str, Any],
        ) -> Any:
            async def observed(
                name: str, args: dict[str, Any], *, metadata: dict[str, Any] | None = None,
            ) -> Any:
                try:
                    result = await call(name, args, metadata=metadata)
                except (ToolFailed, ModelRetry) as error:
                    failure = provider_failure(error, phase="dispatch")
                    if failure is None:
                        if not isinstance(error, ToolFailed) or error.__cause__ is not None:
                            raise
                        # In failed mode the SDK's completed is_error path has
                        # no cause. Only this MCP hook can certify its origin.
                        failure = ConnectorError(
                            "The MCP source reported a failed operation.",
                            code="provider_protocol_error", origin="provider",
                        )
                    raise ToolFailed(str(failure)) from failure.detached()
                await record_connector_result(result)
                return result

            return await previous(ctx, observed, name, args) if previous else await observed(name, args)

        leaf.process_tool_call = process

    toolset.apply(configure)
    return toolset


@dataclass
class DiscoveryBudget:
    """One elapsed budget for all sources in this SDK discovery, without a new queue."""

    source_seconds: float = SOURCE_DISCOVERY_SECONDS
    total_seconds: float = TOTAL_DISCOVERY_SECONDS
    deadline: float | None = None
    sources: dict[str, float] = field(default_factory=dict)

    @asynccontextmanager
    async def limit(self, source_id: str) -> AsyncIterator[None]:
        clock = asyncio.get_running_loop().time()
        if self.deadline is None:
            self.deadline = clock + self.total_seconds
        source_deadline = self.sources.setdefault(source_id, clock + self.source_seconds)
        deadline = min(source_deadline, self.deadline)
        timer = asyncio.timeout_at(deadline)
        try:
            if clock >= deadline:
                raise TimeoutError
            async with timer:
                yield
        except TimeoutError:
            if clock < deadline and not timer.expired():
                raise
            raise ConnectorError(
                "This source did not complete discovery within the available time.",
                code="discovery_deadline", dispatched=False, origin="provider",
            ) from None


@asynccontextmanager
async def connector_attempt(
    database: Database | None, ctx: RunContext[RunScope], source_id: str, *, discovery: bool,
) -> AsyncIterator[None]:
    attempt = await SourceAttempt.reserve(database, ctx, source_id, discovery=discovery)
    if attempt is None:
        yield
        return
    phase: ConnectorPhase = "listing" if discovery else "dispatch"
    try:
        with transport_allowance(attempt.seconds):
            async with attempt.timeout():
                yield
    except (ApprovalRequired, CallDeferred):
        # These are SDK control flow, not failed provider attempts.
        await finish(asyncio.create_task(attempt.settle(None, phase=phase)))
        raise
    except BaseException as error:
        failure = provider_failure(error, phase=phase)
        if failure is not None:
            await finish(asyncio.create_task(attempt.settle(failure, phase=phase)))
        elif connector_result_recorded():
            await finish(asyncio.create_task(attempt.settle(None, phase=phase)))
        # Cancellation, process loss and unclassified local failures retain
        # their full reservation; time alone cannot refund an unknown call.
        raise
    else:
        await finish(asyncio.create_task(attempt.settle(None, phase=phase)))


def unavailable_connection_tools(
    prefix: str, failure: ConnectorReceipt, authorize: Callable[[], Awaitable[None]],
) -> FunctionToolset[RunScope]:
    """A recorded host status: reading it never re-probes the failed provider."""
    tools: FunctionToolset[RunScope] = FunctionToolset()

    @tools.tool_plain(
        name=f"{prefix}_connection_unavailable",
        metadata={FAILURE_METADATA: failure, "annotations": {"readOnlyHint": True}},
    )
    async def connection_unavailable() -> dict[str, Any]:
        """This source was unavailable during discovery for this turn.

        Report the missing evidence. Other authorized sources and saved knowledge
        may still help, but saved observations are historical, not a fresh read.
        This status does not retry the source; a later turn can discover it again.
        """
        await authorize()
        return {
            **failure,
            "retryable": False,
            "instruction": (
                "Report the source limitation. No fresh source result or successful empty read was obtained. "
                "Saved evidence remains historical. This status did not retry the source."
            ),
        }

    return tools


@dataclass
class AvailableConnectionToolset(WrapperToolset[RunScope]):
    """One optional connection outside its SDK filters and approval wrappers.

    Each discovery owns its SDK context in the same task. CombinedToolset can
    discover sources concurrently without transferring an AnyIO cancel scope
    between tasks or serializing remote startup in its __aenter__ loop.
    """

    source_id: str
    prefix: str
    authorize: Callable[[], Awaitable[None]]
    budget: DiscoveryBudget
    unavailable: FunctionToolset[RunScope] | None = None
    database: Database | None = None

    async def failed(self, error: BaseException, phase: ConnectorPhase) -> bool:
        failure = error if isinstance(error, SourceBudgetRefused) else provider_failure(error, phase=phase)
        if failure is None:
            return False
        # A provider problem must never hide revoked local authority.
        await self.authorize()
        self.unavailable = unavailable_connection_tools(self.prefix, failure.receipt(
            source_id=self.source_id, phase=phase, observed_at=datetime.now(UTC).isoformat(),
        ), self.authorize)
        return True

    async def __aenter__(self) -> Self:
        await self.authorize()
        return self

    async def __aexit__(self, *args: object) -> bool | None:
        return None

    async def get_tools(self, ctx: RunContext[RunScope]) -> dict[str, ToolsetTool[RunScope]]:
        await self.authorize()
        if self.unavailable is None:
            phase: ConnectorPhase = "startup"
            try:
                async with (
                    self.budget.limit(self.source_id),
                    connector_attempt(self.database, ctx, self.source_id, discovery=True),
                    self.wrapped,
                ):
                    phase = "listing"
                    tools = await self.wrapped.get_tools(ctx)
                await self.authorize()
                return tools
            except Exception as error:
                if not await self.failed(error, phase):
                    raise
        assert self.unavailable is not None
        return await self.unavailable.get_tools(ctx)

    async def call_tool(
        self, name: str, tool_args: dict[str, Any], ctx: RunContext[RunScope], tool: ToolsetTool[RunScope],
    ) -> Any:
        effect = ConnectorEffect.for_tool(self.database, ctx, tool.tool_def)
        if effect is not None and effect.source != self.source_id:
            raise PermissionError("The connector dispatch source changed.")
        phase: ConnectorPhase = "startup"
        completed = False
        try:
            await self.authorize()
            if self.unavailable is not None:
                return await self.unavailable.call_tool(name, tool_args, ctx, tool)
            with recording_connector(effect):
                async with connector_attempt(self.database, ctx, self.source_id, discovery=False), self.wrapped:
                    if effect is not None:
                        await effect.claim()
                    phase = "dispatch"
                    result = await self.wrapped.call_tool(name, tool_args, ctx, tool)
                    if effect is not None:
                        # SDK/provider hooks may have captured this before an
                        # inner teardown or canonical thread cancellation.
                        await record_connector_result(result)
                        result = effect.result(result)
                    completed = True
            await self.authorize()
            return result
        except BaseException as error:
            failure = error if isinstance(error, SourceBudgetRefused) else provider_failure(error, phase=phase)
            evidence = connector_evidence(error) or failure or ConnectorError(
                "The connector operation could not complete.", code="execution_interrupted",
                origin="authority" if isinstance(error, PermissionError) else "unknown",
            )
            if failure is not None and evidence.progress is not None:
                failure = failure.detached()
                failure.progress = evidence.progress
            if effect is not None and not completed:
                if phase == "startup":
                    await effect.refuse(evidence, phase)
                else:
                    await effect.failed(evidence)
            if failure is None:
                raise
            # Current authority controls result release even when a provider
            # failure occurred concurrently. Cancellation/programming errors
            # remain fatal rather than masquerading as optional-source status.
            await self.authorize()
            if effect is not None and (completed or effect.confirmed):
                raise ToolFailed(
                    "The connector action completed, but its result could not be delivered. Do not repeat it."
                ) from None
            raise ToolFailed(json.dumps(failure.receipt(
                write=not read_only_tool(tool.tool_def), source_id=self.source_id,
                phase=phase, observed_at=datetime.now(UTC).isoformat(),
            ))) from None

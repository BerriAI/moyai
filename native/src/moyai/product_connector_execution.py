"""Execute canonical connectors with invocation-local helpers and current authority."""

from __future__ import annotations

import asyncio
import copy
import json
import threading
from collections.abc import Awaitable, Callable
from typing import TYPE_CHECKING, Any

from app.connector_errors import ConnectorError, ConnectorProgress, ConnectorReceipt, connector_evidence
from app.connector_transport import remaining_transport_seconds
from app.connectors import TOOLS
from app.db import drain
from app.personal_slack import Selection
from pydantic import TypeAdapter
from pydantic_ai.exceptions import ToolFailed

from .connector_effects import record_connector_failure, record_connector_result
from .contracts import Grant, RunScope

if TYPE_CHECKING:
    from .product_connections import ProductConnections


class _Invocation:
    def __init__(
        self, connectors: Any, authorize: Callable[[], Awaitable[None]] | None, *, recheck: bool,
    ):
        self.connectors, self.authorize, self.recheck = connectors, authorize, recheck
        self.loop = asyncio.get_running_loop()
        self.cancelled = threading.Event()

    async def check(self) -> None:
        if self.cancelled.is_set():
            raise asyncio.CancelledError("The connector invocation was cancelled.")
        authorize = self.authorize
        if authorize is not None:
            async def verify() -> None:
                await authorize()

            # Native SQL resources stay on their owning loop, even while the
            # canonical helper runs synchronous Store operations in a thread.
            await asyncio.wrap_future(asyncio.run_coroutine_threadsafe(verify(), self.loop))

    def guarded(self, request: Callable[..., Awaitable[Any]]) -> Callable[..., Awaitable[Any]]:
        async def invoke(*args: Any, **kwargs: Any) -> Any:
            # Enforce the remaining wall-clock allowance on the loop that
            # actually owns the I/O, including canonical multipart requests.
            async with asyncio.timeout(remaining_transport_seconds()):
                await self.check()
                result = await request(*args, **kwargs)
                if self.recheck:
                    await self.check()
            return result
        return invoke

    def run[T](self, operation: Callable[[Any], Awaitable[T]]) -> T:
        bound = copy.copy(self.connectors)
        bound.locks = {provider: asyncio.Lock() for provider in bound.locks}
        bound.personal_slack = copy.copy(bound.personal_slack)
        bound.personal_slack.connectors, bound.personal_slack.locks = bound, {}
        for provider in ("github", "gitlab"):
            helper = copy.copy(getattr(bound, provider))
            helper.connectors = bound
            for key, value in vars(helper).items():
                if isinstance(value, asyncio.Lock):
                    setattr(helper, key, asyncio.Lock())
            helper.request = self.guarded(helper.request)
            setattr(bound, provider, helper)
        bound.request = self.guarded(bound.request)

        async def execute() -> T:
            return await operation(bound)

        return asyncio.run(execute())

    async def execute[T](self, operation: Callable[[Any], Awaitable[T]]) -> T:
        return await drain(
            asyncio.create_task(asyncio.to_thread(self.run, operation)), on_cancel=self.cancelled.set,
        )

    async def record(self, operation: Awaitable[None]) -> None:
        async def save() -> None:
            await operation

        # Receipts, like native authority checks, use their owning SQL loop.
        await asyncio.wrap_future(asyncio.run_coroutine_threadsafe(save(), self.loop))


class CanonicalConnectorExecution:
    def __init__(self, connections: ProductConnections):
        self.connections = connections

    async def call[T](
        self, operation: Callable[[Any], Awaitable[T]], *,
        authorize: Callable[[], Awaitable[None]] | None = None, recheck: bool = False,
    ) -> T:
        """Run a canonical helper off-loop, guarding each request when scoped.

        Reads may require a result recheck; writes must retain received evidence
        after revocation. Unscoped account/setup calls retain their own admission.
        Each invocation owns its locks; SQL CAS remains the cross-process fence.
        Cancellation drains the helper before propagating to its caller.
        """
        invocation = _Invocation(self.connections.connectors, authorize, recheck=recheck)
        return await invocation.execute(operation)

    async def tool(self, scope: RunScope, grant: Grant, name: str, arguments: dict[str, Any]) -> Any:
        """Execute a selected canonical tool without exposing helper rebinding."""
        service = self.connections
        if scope.bot is not None and name in {"slack_me", "slack_send"}:
            # Cached/historical catalogs cannot re-enter the organization app
            # or treat the resource giver as the original message requester.
            raise PermissionError("Use bot_slack_lookup and bot_slack_send with this bot's own Slack app.")
        account_actor = scope.actor_id
        if scope.bot is not None:
            async with service.database.sessions.begin() as db:
                account_actor = await service.database.bot_execution.connection_giver(db, scope, grant)
        _, write, model, _ = TOOLS[name]
        args = model.model_validate(arguments).model_dump()
        if grant.kind in {"gmail", "google_calendar"}:
            # Google SDK clients own their transport, so fence both dispatch and
            # result release here rather than the legacy HTTP request wrapper.
            from app import gmail_tools, google_calendar_tools
            try:
                credentials = await service.credentials(scope, grant, write=write)
                await service.check(scope, grant, write=write)
                adapter = gmail_tools if grant.kind == "gmail" else google_calendar_tools
                result = await adapter.call(name, args, credentials["access_token"])
            except ConnectorError as error:
                if error.origin != "provider":
                    raise error.detached() from None
                raise ToolFailed(json.dumps(error.receipt(write=write))) from error.detached()
            if not write:
                await service.check(scope, grant)
            return result
        if (grant.policy.get("product") or {}).get("access") == "bot" and name in {"slack_channel", "slack_thread"}:
            args["as_bot"] = True
        bot_only = grant.kind == "slack" and (name in {"slack_me", "slack_send"} or args.get("as_bot") is True)
        if bot_only:
            await service.check(scope, grant)
            if grant.policy["product"]["personal_owner"]:
                raise ToolFailed("Bot access requires the organization Slack account selection.")
            if name in {"slack_thread", "slack_channel"}:
                await service.require_bot_dm(scope, args["channel"])
            credentials = {}
            bot_token = await service.bot_token(scope, grant)
        else:
            credentials = await service.credentials(scope, grant, write=write)
            bot_token = None
        invocation = _Invocation(service.connectors, lambda: service.check(scope, grant, write=write), recheck=not write)

        async def operate(bound: Any) -> Any:
            async def selected_credentials(_provider: str):
                await invocation.check()
                return credentials

            async def selected_slack(*_args: Any, **_kwargs: Any):
                return Selection(grant.policy["product"]["personal_owner"], None, None, name, credentials)

            async def selected_bot_token():
                await invocation.check()
                if bot_token is None:
                    raise ToolFailed("The bot account was not selected for this operation.")
                return bot_token

            # Native current-scope checks replace the old run-bound policy;
            # no fabricated source execution or legacy authority is introduced.
            bound.credentials = selected_credentials
            if bot_only:
                bound.slack_bot_token = selected_bot_token
            bound.allowed = lambda selected_name, **_kwargs: (
                selected_name in TOOLS and TOOLS[selected_name][0] == grant.kind
                and (not TOOLS[selected_name][1] or not grant.read_only)
            )
            bound.check_execution = lambda _run: None
            bound.guard = lambda *_args, **_kwargs: None
            bound.personal_slack.select = selected_slack
            bound.personal_slack.recheck = lambda _selection: None
            bound.slack_identities = copy.copy(service.identities)
            bound.slack_identities.connectors = bound
            bound.slack_identities.check_requester = lambda *_args, **_kwargs: None
            try:
                if name == "linear_my_issues":
                    return await bound.my_linear_issues({"active_user_id": account_actor}, args)
                if grant.kind == "slack" and args.get("as_bot"):
                    await invocation.check()
                result = await bound.call(
                    name, args, run={"id": scope.session_id, "active_user_id": account_actor}
                    if name in {"slack_me", "slack_send"} else None,
                )
            except ConnectorError as error:
                if error.origin != "provider":
                    raise error.detached() from None
                raise ToolFailed(str(error)) from error.detached()
            except BaseException as error:
                if (evidence := connector_evidence(error)) is not None and evidence.progress:
                    await invocation.record(record_connector_failure(evidence))
                raise
            if write and isinstance(result, dict) and (
                result.get("outcome_uncertain") or result.get("error") or result.get("complete") is False
            ):
                # Canonical multipart helpers return explicit receipts on a
                # failed part. Preserve their evidence without treating the
                # earlier acknowledged parts as a complete success.
                receipt = TypeAdapter(ConnectorReceipt).validate_python(result)
                progress: ConnectorProgress | None = None
                if "acknowledged_messages" in result:
                    progress = {
                        "acknowledged_parts": result["acknowledged_messages"],
                        "completed_units": result["completed_formatted_characters"],
                        "unit": "formatted_characters",
                    }
                elif "acknowledged_results" in result:
                    progress = {
                        "acknowledged_parts": result["acknowledged_results"],
                        "completed_units": result["completed_characters"],
                        "unit": "characters",
                    }
                failure = ConnectorError(
                    receipt["error"], code=receipt["code"], dispatched=receipt["dispatched"],
                    status_code=receipt["status_code"], retryable=receipt["retryable"],
                    retry_after=receipt["retry_after_seconds"], rejected=receipt["outcome"] == "rejected",
                    origin=receipt.get("origin", "unknown"), progress=progress,
                )
                await invocation.record(record_connector_failure(failure))
                if failure.origin != "provider":
                    raise failure
                raise ToolFailed(
                    "The provider did not confirm the complete action. Verify before retrying."
                ) from failure
            if write:
                await invocation.record(record_connector_result(result))
            return result

        return await invocation.execute(operate)

"""Bind a Google Calendar dispatch and acknowledgement to its native approval and Effect."""
from __future__ import annotations

import asyncio
import json
from typing import TYPE_CHECKING, Any

from app import google_calendar_changes as provider
from app.connector_errors import ConnectorError
from app.google_apps import CALENDAR_EVENTS_SCOPE
from pydantic import ValidationError
from pydantic_ai import RunContext
from pydantic_ai.exceptions import ToolFailed
from pydantic_ai.tools import Tool
from sqlalchemy import update

from .background_stop import finish
from .bot_models import Bot
from .contracts import Grant, RunScope
from .effects import logical_effect_id
from .models import Connection, Effect, now

if TYPE_CHECKING:
    from .product_connections import ProductConnections


def reviewed_tool(service: ProductConnections, grant: Grant, name: str) -> Tool[RunScope]:
    _, _, schema, description = provider.TOOLS[name]
    operation = name.removeprefix("google_calendar_")
    qualified_name = f"google_calendar_{grant.id[:8]}_{operation}"

    async def invoke(ctx: RunContext[RunScope], **arguments: Any) -> dict[str, str]:
        scope = ctx.deps
        if (not ctx.tool_call_approved or not ctx.tool_call_id or not ctx.run_id or grant.kind != "google_calendar"
            or not grant.policy.get("oauth") or not grant.policy.get("calendar_event_writes") or grant.read_only
            or operation not in (grant.policy.get("allowed_tools") or [])):
            raise ToolFailed("This meeting change requires explicit Calendar access and an approved tool call.")
        database = service.database
        identity = logical_effect_id(scope.turn_id, ctx.run_id, ctx.tool_call_id)
        await service.check(scope, grant, write=True)
        async with database.sessions() as db:
            row = await db.get(Effect, identity)
            if (not row or row.actor_id != scope.actor_id or row.turn_id != scope.turn_id
                or row.session_id != scope.session_id or row.tool_name != qualified_name):
                raise ToolFailed("This meeting change has no matching durable approval reservation.")
            try:
                original = schema.model_validate_json(database.security.unseal(row.arguments))
                if original != schema.model_validate(arguments):
                    raise ToolFailed("The approved meeting change has different arguments.")
            except ValidationError as error:
                raise ToolFailed("The meeting proposal contains invalid arguments.") from error
            if row.resolution:
                evidence = json.loads(database.security.unseal(row.resolution))
                if row.state == "confirmed" and evidence.get("calendar_receipt"):
                    return evidence["calendar_receipt"]
                raise ToolFailed("This meeting change was already attempted. Verify the event before requesting another change.")
            if row.state != "pending":
                raise ToolFailed("This meeting change is no longer pending.")
        credentials = await service.credentials(scope, grant, write=True)
        if credentials.get("calendar_event_writes") is not True or CALENDAR_EVENTS_SCOPE not in credentials.get("scope", "").split():
            raise ToolFailed("Reconnect Google Calendar and explicitly allow meeting changes.")
        marker = database.security.seal({"calendar_dispatch": grant.id})

        claimed = False

        async def claim() -> None:
            nonlocal claimed
            await service.check(scope, grant, write=True)
            async with database.sessions.begin() as db:
                # Grant withdrawal locks the bot, reconnect locks the account, and Stop
                # locks the session. Recheck authority while holding those same rows.
                if scope.bot is not None:
                    await db.get(Bot, scope.bot.bot_id, with_for_update=True)
                await db.get(Connection, grant.id, with_for_update=True)
                await database.fence_scope(db, scope, input_id=(ctx.metadata or {}).get("moyai_input_id"))
                won = await db.scalar(update(Effect).where(
                    Effect.id == identity, Effect.state == "pending", Effect.resolution.is_(None),
                ).values(resolution=marker).returning(Effect.id))
                if won is None:
                    raise ToolFailed("This meeting change was already claimed. Check the event before trying again.")
            claimed = True

        async def send() -> dict[str, str]:
            try:
                receipt = await provider.call(name, arguments, credentials["access_token"], authorize_dispatch=claim)
            except ConnectorError as error:
                if error.dispatched is False or error.rejected:
                    async with database.sessions.begin() as db:
                        await db.execute(update(Effect).where(
                            Effect.id == identity, Effect.state == "pending",
                            Effect.resolution == marker if error.dispatched else Effect.resolution.is_(None),
                        ).values(state="failed" if error.dispatched else "not_dispatched", settled_at=now(),
                                 resolution=database.security.seal({"calendar_rejection": error.receipt(write=True)})))
                raise ToolFailed(json.dumps(error.receipt(write=True))) from None
            # Record acknowledgement even if the source was revoked or Stop won meanwhile.
            async with database.sessions.begin() as db:
                await db.execute(update(Effect).where(
                    Effect.id == identity, Effect.state.in_(("pending", "failed")), Effect.resolution == marker,
                ).values(state="confirmed", settled_at=now(), resolution=database.security.seal({"calendar_receipt": receipt})))
            return receipt

        task = asyncio.create_task(send())
        try:
            return await asyncio.shield(task)
        except asyncio.CancelledError:
            if not claimed:
                task.cancel()
            try:
                await finish(task)
            finally:
                raise

    tool = Tool.from_schema(invoke, name=operation, description=description, json_schema=schema.model_json_schema(), takes_ctx=True, sequential=True)
    tool.requires_approval = True
    tool.metadata = {"annotations": {"readOnlyHint": False}}
    return tool

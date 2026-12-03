"""Connector dispatch evidence in Moyai's existing Effect records.

Only activities perform these database operations. The SDK still owns the tool
result and Temporal history; this module owns the physical dispatch fence.
"""

from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import replace
from typing import TYPE_CHECKING, Any

from app.connector_errors import ConnectorError, ConnectorPhase, ConnectorProgress
from pydantic import TypeAdapter
from pydantic_ai import RunContext
from pydantic_ai.exceptions import ToolFailed
from pydantic_ai.messages import ToolReturn
from pydantic_ai.tools import ToolDefinition
from sqlalchemy import select, update

from .background_stop import finish
from .connection_policy import read_only_tool
from .contracts import RunScope
from .effect_identity import effect_identity
from .failed_action_attempts import REVIEW_REQUIRED, REVIEWED_EFFECT_STATES, unsettled_effect
from .models import Effect, Message, Session, now

if TYPE_CHECKING:
    from .database import Database

CONNECTOR_OUTCOME = "moyai_connector_outcome"
_CURRENT: ContextVar[ConnectorEffect | None] = ContextVar("connector_effect", default=None)
logger = logging.getLogger(__name__)


@contextmanager
def recording_connector(effect: ConnectorEffect | None) -> Iterator[None]:
    """Expose this dispatch's existing receipt to its provider completion hook."""
    token = _CURRENT.set(effect)
    try:
        yield
    finally:
        _CURRENT.reset(token)


async def record_connector_result(result: Any) -> None:
    if effect := _CURRENT.get():
        await finish(asyncio.create_task(effect.confirm(result)))


async def record_connector_failure(error: ConnectorError) -> None:
    if effect := _CURRENT.get():
        await finish(asyncio.create_task(effect.failed(error)))


def connector_result_recorded() -> bool:
    effect = _CURRENT.get()
    return effect is not None and effect.confirmed


def connector_source(scope: RunScope, name: str) -> str | None:
    if not scope.connector_effects:
        return None
    matches = [
        grant.id for grant in scope.grants
        if name.startswith(f"{grant.kind}_{grant.id[:8]}_")
        # Canonical repository writes already have a provider publication journal.
        and not (grant.kind in {"github", "gitlab"} and grant.policy.get("product"))
    ]
    if len(matches) > 1:
        raise PermissionError("The connector operation does not identify one selected source.")
    return matches[0] if matches else None


def reservation(source_id: str) -> dict[str, str]:
    return {"connector_phase": "reserved", "source_id": source_id}


class ConnectorEffect:
    """Claim and settle one previously reserved, attributed connector operation."""

    def __init__(self, database: Database, scope: RunScope, name: str, identity: str):
        source = connector_source(scope, name)
        if source is None:
            raise PermissionError("The connector operation has no selected source.")
        self.database, self.scope, self.name, self.source = database, scope, name, source
        self.identity = identity
        self.claimed = False
        self.confirmed = False

    @classmethod
    def for_tool(
        cls, database: Database | None, ctx: RunContext[RunScope], tool: ToolDefinition,
    ) -> ConnectorEffect | None:
        if read_only_tool(tool) or connector_source(ctx.deps, tool.name) is None:
            return None
        if database is None:
            raise PermissionError("Connector dispatch requires durable receipts.")
        if not ctx.tool_call_id or not ctx.run_id:
            raise PermissionError("The connector operation has no recorded tool identity.")
        return cls(database, ctx.deps, tool.name, effect_identity(ctx.deps.turn_id, ctx.run_id, ctx.tool_call_id))

    def document(self, row: Effect) -> dict[str, Any]:
        if (
            row.session_id != self.scope.session_id or row.turn_id != self.scope.turn_id
            or row.actor_id != self.scope.actor_id or row.tool_name != self.name
        ):
            raise PermissionError("The connector operation does not own this receipt.")
        value = json.loads(self.database.security.unseal(row.resolution)) if row.resolution else {}
        if not isinstance(value, dict) or value.get("source_id") != self.source:
            raise PermissionError("The connector receipt has no matching dispatch policy.")
        return value

    async def claim(self) -> None:
        await self.database.authorize_scope(self.scope)
        async with self.database.sessions.begin() as db:
            # Serialize with late evidence, review and reservation before
            # checking the final physical-dispatch fence.
            await db.execute(update(Session).where(Session.id == self.scope.session_id).values(
                revision=Session.revision,
            ))
            row = await db.get(Effect, self.identity, with_for_update=True)
            if row is None:
                raise PermissionError("The connector write has no durable reservation.")
            document = self.document(row)
            if row.state != "pending" or document.get("connector_phase") != "reserved":
                raise ToolFailed(
                    "This connector operation was already dispatched or settled. It was not repeated. "
                    "Inspect its recorded outcome before requesting another write."
                )
            if await db.scalar(select(Effect.id).where(
                Effect.session_id == self.scope.session_id, Effect.id != row.id, unsettled_effect(),
            )):
                raise ToolFailed("Late provider evidence needs a fresh review before another write.")
            claimed = await db.scalar(update(Effect).where(
                Effect.id == row.id, Effect.state == "pending", Effect.resolution == row.resolution,
            ).values(resolution=self.database.security.seal({
                **document, "connector_phase": "dispatched", "dispatched_at": now(),
            })).returning(Effect.id))
            if claimed is None:
                raise ToolFailed("Another worker claimed this connector operation. It was not repeated.")
        self.claimed = True

    async def refuse(self, error: ConnectorError, phase: ConnectorPhase) -> None:
        """A reconstruction/startup refusal can settle only an untouched reservation."""
        async with self.database.sessions.begin() as db:
            row = await db.get(Effect, self.identity, with_for_update=True)
            if row is None:
                return  # Validation may precede reservation.
            document = self.document(row)
            if row.state != "pending" or document.get("connector_phase") != "reserved":
                return
            receipt = error.receipt(write=True, source_id=self.source, phase=phase, observed_at=now())
            # Host control flow, not exception text, proves dispatch never began.
            receipt.update(dispatched=False, outcome="rejected", outcome_uncertain=False, retryable=False)
            await db.execute(update(Effect).where(
                Effect.id == row.id, Effect.state == "pending", Effect.resolution == row.resolution,
            ).values(
                state="not_dispatched", settled_at=now(),
                resolution=self.database.security.seal({
                    **document, "connector_phase": "not_dispatched", "receipt": receipt,
                }),
            ))

    async def failed(self, error: ConnectorError) -> None:
        """Persist safe structured evidence without releasing an uncertain write."""
        if not self.claimed:
            return
        async with self.database.sessions.begin() as db:
            # Review and late completion use this order too.
            await db.execute(update(Session).where(Session.id == self.scope.session_id).values(
                revision=Session.revision,
            ))
            row = await db.get(Effect, self.identity, with_for_update=True)
            if row is None:
                return
            document = self.document(row)
            reviewed = row.state in (*REVIEWED_EFFECT_STATES, REVIEW_REQUIRED)
            if (
                row.state != "pending" and not reviewed
                or document.get("connector_phase") not in {"dispatched", "unknown", "partial"}
            ):
                return
            saved_progress = document.get("receipt", {}).get("progress")
            previous: ConnectorProgress | None = (
                TypeAdapter(ConnectorProgress).validate_python(saved_progress) if saved_progress is not None else None
            )
            error = error.detached()
            if previous:
                progress = error.progress
                parts = list(previous["acknowledged_parts"])
                if progress:
                    parts.extend(part for part in progress["acknowledged_parts"] if part not in parts)
                merged: ConnectorProgress = {
                    "acknowledged_parts": parts,
                    "completed_units": max(previous["completed_units"], progress["completed_units"] if progress else 0),
                    "unit": previous["unit"],
                }
                error.progress = merged
            partial = bool(error.progress and error.progress["acknowledged_parts"])
            if reviewed and not partial:
                return  # An interruption without new evidence cannot contradict a review.
            receipt = error.receipt(
                write=True, source_id=self.source, phase="dispatch", observed_at=now(),
            )
            if reviewed and error.progress == previous:
                # Diagnostic changes or redelivery of an older subset cannot
                # invalidate a review of the same positive provider evidence.
                return
            # Only explicitly classified provider evidence can certify refusal
            # after the host claim. Unknown/local errors retain the fence.
            refused = not partial and error.origin == "provider" and (
                error.dispatched is False or error.rejected
            )
            if not refused and not partial:
                receipt.update(outcome="unknown", outcome_uncertain=True, retryable=False)
            await db.execute(update(Effect).where(
                Effect.id == row.id, Effect.state == row.state, Effect.resolution == row.resolution,
            ).values(
                # Retain the human review, but require it to account for the
                # new evidence. This state can coexist with a newer pending row.
                state=REVIEW_REQUIRED if reviewed else "not_dispatched" if refused else "pending",
                settled_at=now() if refused else None,
                resolution=self.database.security.seal({
                    **document,
                    "connector_phase": "rejected" if refused else "partial" if partial else "unknown",
                    **({"prior_receipts": [*document.get("prior_receipts", []), document["receipt"]]}
                       if reviewed and "receipt" in document else {}),
                    "receipt": receipt,
                }),
            ))
            if reviewed:
                identity = f"effect-late-partial:{row.id}"
                note = await db.scalar(select(Message).where(
                    Message.session_id == row.session_id, Message.identity == identity,
                ))
                content = self.database.security.seal(
                    f"The provider confirmed part of {row.tool_name} after the action review. "
                    "The acknowledged parts and original review are both retained. "
                    "Do not repeat the action. Review the updated evidence before requesting another write."
                )
                if note is None:
                    db.add(Message(
                        session_id=row.session_id, turn_id=row.turn_id, role="assistant",
                        identity=identity, content=content,
                    ))
                else:
                    note.content = content
                await db.execute(update(Session).where(Session.id == row.session_id).values(last_grants=None))

    async def confirm(self, result: Any) -> None:
        """A received completion remains factual after concurrent revocation."""
        if not self.claimed:
            raise PermissionError("An unclaimed connector operation cannot be confirmed.")
        if self.confirmed:
            return  # The provider hook already committed this invocation's result.
        returned = result if isinstance(result, ToolReturn) else ToolReturn(result)
        provider_result = TypeAdapter(ToolReturn).dump_python(returned, mode="json")
        async with self.database.sessions.begin() as db:
            # Human review takes session -> effect locks. Keep the same order
            # when recording late evidence and invalidating saved conversation.
            await db.execute(update(Session).where(Session.id == self.scope.session_id).values(
                revision=Session.revision,
            ))
            row = await db.get(Effect, self.identity, with_for_update=True)
            if row is None:
                raise PermissionError("The connector dispatch receipt is missing.")
            document = self.document(row)
            if row.state not in {
                "pending", "failed", *REVIEWED_EFFECT_STATES, REVIEW_REQUIRED,
            } or document.get("connector_phase") not in {"dispatched", "unknown", "partial"}:
                raise PermissionError("The connector receipt was already settled without confirmation.")
            confirmed_at, arguments = now(), row.arguments
            confirmed = await db.scalar(update(Effect).where(
                Effect.id == row.id, Effect.state == row.state, Effect.resolution == row.resolution,
            ).values(
                state="confirmed", settled_at=confirmed_at,
                resolution=self.database.security.seal({
                    **document, "connector_phase": "confirmed",
                    **({"prior_receipts": [*document.get("prior_receipts", []), document["receipt"]]}
                       if "receipt" in document else {}),
                    "receipt": {"outcome": "confirmed", "source_id": self.source, "observed_at": confirmed_at},
                    "provider_result": provider_result,
                }),
            ).returning(Effect.id))
            if confirmed is None:
                raise PermissionError("The connector receipt changed before confirmation.")
            if "review" in document:
                db.add(Message(
                    session_id=row.session_id, turn_id=row.turn_id, role="assistant",
                    identity=f"effect-late-confirmation:{row.id}",
                    content=self.database.security.seal(
                        f"The provider confirmed {row.tool_name} after the action review. "
                        "The confirmation and the original review are both retained. "
                        "This action must not be repeated."
                    ),
                ))
                await db.execute(update(Session).where(Session.id == row.session_id).values(last_grants=None))
        self.confirmed = True
        from .pr_publications import creation_receipt, persist_publication, scoped_creations

        # Project only after host confirmation commits, even when Stop prevents
        # delivery of the tool result. This stays inside the existing activity.
        if self.name in scoped_creations(self.source):
            try:
                receipt = creation_receipt(
                    self.scope, self.name, json.loads(self.database.security.unseal(arguments)),
                    returned.return_value, confirmed_at,
                )
                if receipt is not None:
                    await persist_publication(self.database, self.scope, self.identity, receipt)
            except Exception:  # noqa: BLE001 - analytics cannot retry an acknowledged provider write
                logger.warning(
                    "Confirmed PR analytics receipt %s was not saved; coverage is incomplete.", self.identity,
                )

    def result(self, result: Any) -> ToolReturn:
        """Attach host evidence through the SDK, retaining the provider's content."""
        returned = result if isinstance(result, ToolReturn) else ToolReturn(result)
        metadata = (
            returned.metadata if isinstance(returned.metadata, dict)
            else {"provider_metadata": returned.metadata} if returned.metadata is not None else {}
        )
        return replace(returned, metadata={
            **metadata,
            CONNECTOR_OUTCOME: {
                "effect_id": self.identity, "source_id": self.source, "outcome": "confirmed",
            },
        })

"""Dispatch admission at the existing trusted SDK activity owner.

The workflow reserves an effect; this module claims its single physical attempt
and retains the SDK's typed result before acknowledging activity completion.
Guest-provided workflow IDs are not accepted by this interface.
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Awaitable, Callable
from typing import Any
from uuid import uuid4

from pydantic import TypeAdapter
from pydantic_ai.durable_exec.temporal import PydanticAIPayloadConverter
from sqlalchemy import select, update
from temporalio.api.common.v1 import Payload
from temporalio.converter import PayloadConverter
from temporalio.exceptions import ApplicationError

from .contracts import RunScope
from .database import Database
from .effects import effect_fingerprint
from .models import Effect, Session
from .storage import ObjectStore


def recovery_required() -> ApplicationError:
    return ApplicationError(
        "This action has no recoverable result or was already claimed. It was not repeated.",
        type="MoyaiEffectRecoveryRequired", non_retryable=True,
    )


async def dispatch_effect(
    database: Database, objects: ObjectStore, scope: RunScope, *,
    identity: str, name: str, args: dict[str, Any], result_type: Any,
    execute: Callable[[], Awaitable[Any]],
    converter: PayloadConverter | None = None,
    input_id: str | None = None,
) -> Any:
    converter = converter or PydanticAIPayloadConverter()
    schema = hashlib.sha256(json.dumps(TypeAdapter(result_type).json_schema(), sort_keys=True).encode()).hexdigest()
    claim = str(uuid4())
    async with database.sessions.begin() as db:
        await database.authorize_scope(scope, db=db)
        # Serialize with Stop using its existing session fence. A no-op update
        # also works in SQLite, whose SELECT FOR UPDATE is not a row lock.
        live = await db.scalar(update(Session).where(
            Session.id == scope.session_id, Session.active_turn == scope.turn_id,
            Session.status == "running", Session.deleted.is_(False),
        ).values(status=Session.status).returning(Session.id))
        # The session lock may have waited behind Stop or steering. Re-read
        # authority under that fence, retaining canonical lock ordering above.
        db.expire_all()
        await database.authorize_scope(scope, input_id=input_id, db=db)
        row = await db.scalar(select(Effect).where(Effect.id == identity))
        if (
            live is None or row is None or row.session_id != scope.session_id
            or row.turn_id != scope.turn_id or row.actor_id != scope.actor_id
            or row.tool_name != name or row.fingerprint != effect_fingerprint(name, args)
        ):
            raise recovery_required()
        reference = row.result_object
        if reference is None:
            claimed = await db.scalar(update(Effect).where(
                Effect.id == identity, Effect.state == "pending", Effect.dispatch_token.is_(None),
            ).values(dispatch_token=claim).returning(Effect.id))
            if claimed is None:
                raise recovery_required()
    if reference is not None:
        try:
            payload = Payload.FromString(await objects.get(reference))
            if (
                payload.metadata.get("moyai-result-format") != b"tool-activity-v1"
                or payload.metadata.get("moyai-result-schema") != schema.encode()
            ):
                raise recovery_required()
            return converter.from_payloads([payload], [result_type])[0]
        except Exception:  # noqa: BLE001 - missing/corrupt evidence must never authorize another write
            raise recovery_required() from None
    # A committed claim is never reset on timeout, cancellation or generic
    # failure. Browser and shell retain their finer pre-dispatch phase evidence.
    result = await execute()
    payload, = converter.to_payloads([result])
    payload.metadata["moyai-result-format"] = b"tool-activity-v1"
    payload.metadata["moyai-result-schema"] = schema.encode()
    reference = await objects.put(payload.SerializeToString())
    async with database.sessions.begin() as db:
        published = await db.scalar(update(Effect).where(
            Effect.id == identity, Effect.dispatch_token == claim, Effect.result_object.is_(None),
        ).values(result_object=reference).returning(Effect.id))
        if published is None:
            raise recovery_required()
    return result

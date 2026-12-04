"""Trusted side of a guest-driven resume after a human approved a specific tool call."""
from __future__ import annotations

from dataclasses import replace
from typing import TYPE_CHECKING

from pydantic import TypeAdapter
from pydantic_ai.messages import ModelMessagesTypeAdapter, ModelResponse
from sqlalchemy import select

from .contracts import PreparedTurn, RunScope
from .guest_contracts import ORDINARY_CHAT_PROFILE, GuestOperationConflict, GuestOperationRef
from .guest_execution import MAX_CONTEXT_BYTES, operation_ref
from .guest_models import GuestOperation, GuestRun
from .guest_resume import HumanDecisions, resolved_input
from .models import new_id

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

    from .guest_workspace_tools import GuestWorkspaceTools
    from .runtime import Runtime


class GuestResumptions:
    def __init__(self, runtime: Runtime, tools: GuestWorkspaceTools):
        self.runtime = runtime
        self.tools = tools

    async def _load(self, db: AsyncSession, scope: RunScope) -> tuple[GuestOperation, PreparedTurn, dict[str, GuestOperation]]:
        database = self.runtime.database
        await database.authorize_scope(scope, db=db)
        root = await database.guests.authorize(db, scope)
        if root.kind != 'resume' or root.parent_id or not root.arguments:
            raise GuestOperationConflict()
        prepared = TypeAdapter(PreparedTurn).validate_json(database.security.unseal(root.arguments))
        rows = await db.scalars(select(GuestOperation).where(GuestOperation.parent_id == root.id,
                                GuestOperation.run_id == root.run_id, GuestOperation.kind == 'tool'))
        return root, prepared, {row.slot: row for row in rows}

    async def execute(self, scope: RunScope, call_id: str) -> GuestOperationRef:
        database = self.runtime.database
        async with database.sessions() as db:
            _, prepared, rows = await self._load(db, scope)
            decisions = HumanDecisions.load(prepared)
            if decisions.approved.keys() != rows.keys() or call_id not in rows or scope.guest is None:
                raise GuestOperationConflict()
            for prior in decisions.approved:
                if prior == call_id:
                    break
                if rows[prior].result_object is None:
                    raise GuestOperationConflict()
            operation = operation_ref(rows[call_id])
        current = replace(scope, guest=replace(scope.guest, operation_id=operation.id))
        response = next(m for m in reversed(decisions.conversation.messages) if isinstance(m, ModelResponse))
        receipt = await self.tools.project(current, operation, response, [], 0, ORDINARY_CHAT_PROFILE, decisions=decisions)
        if receipt.deferred is not None:
            # An additional approval cannot be implied by the first one.
            raise GuestOperationConflict()
        return operation

    async def finish(self, scope: RunScope) -> GuestOperationRef:
        db_owner, objects = self.runtime.database, self.runtime.objects
        async with db_owner.sessions() as db:
            root, prepared, rows = await self._load(db, scope)
            existing = await db_owner.guests.successor(db, root)
            if existing is not None:
                return operation_ref(existing)
            refs = [operation_ref(row) for row in rows.values()]
        references, receipts = await db_owner.guests.call_receipts(refs, objects)
        history = await resolved_input(prepared, self.runtime.models[scope.model], executed=receipts)
        encoded = ModelMessagesTypeAdapter.dump_json(history)
        if len(encoded) > MAX_CONTEXT_BYTES:
            raise GuestOperationConflict()
        async with db_owner.sessions.begin() as db:
            await db_owner.fence_scope(db, scope)
            root, _, rows = await self._load(db, scope)
            existing = await db_owner.guests.successor(db, root)
            if existing is not None:
                return operation_ref(existing)
            run = await db.get(GuestRun, root.run_id)
            if (run is None or run.head_id != root.id
                    or {row.id: row.result_object for row in rows.values()} != references):
                raise GuestOperationConflict()
            return db_owner.guests.append_model(db, run, root, identity=new_id(), name=scope.model, messages=encoded)

"""Pair a settled guest graph with the filesystem captured at that boundary.

The coordinator can request a capture. It cannot use a previous head's files
to repair a later graph. A checkpoint carries no credentials and grants no
right to launch a replacement or poll a Temporal namespace.
"""

from __future__ import annotations

import hashlib
from collections.abc import Awaitable, Callable
from dataclasses import replace
from typing import TYPE_CHECKING, Literal

from pydantic import BaseModel, ConfigDict, TypeAdapter
from pydantic_ai.workspaces import WorkspaceRef
from sqlalchemy import select

from .continuations.product_continuation_errors import preparation_blocked
from .contracts import RunScope
from .guest_contracts import GUEST_PROTOCOL, GuestBinding, GuestCredential, GuestOperationConflict
from .guest_models import GuestExecution, GuestNamespace, GuestOperation, GuestRun
from .maintenance_workspace import maintenance_workspace
from .models import Event, Session
from .workspace_recovery import preserve_restoration, product_bindings, require_settled

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession

    from .database import Database

_KIND = "guest_workspace_boundary"


class GuestFrontier(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    protocol: int
    execution: str
    incarnation: str
    namespace_id: str
    session: str
    turn: str
    workspace: WorkspaceRef
    workspace_scope: str
    revision: int
    root: str
    operation: str
    input_digest: str
    product_context: str | None
    restoration: str | None

    @property
    def identity(self) -> str:
        return f"{_KIND}:{self.execution}:{self.incarnation}:{self.operation}:{self.revision}"


class GuestCheckpoint(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    version: Literal["guest-checkpoint-v1"] = "guest-checkpoint-v1"
    frontier: GuestFrontier
    files: str


class GuestCheckpoints:
    def __init__(self, database: Database):
        self.database = database

    async def _frontier(self, db: AsyncSession, scope: RunScope, *, recovery: bool = False) -> GuestFrontier:
        await self.database.fence_scope(db, scope)
        binding = scope.guest
        if binding is None:
            raise GuestOperationConflict()
        op = await self.database.guests.authorize(db, scope)
        root = await db.get(GuestRun, op.run_id)
        session = await db.get(Session, scope.session_id)
        namespace = await db.get(GuestNamespace, binding.execution_id)
        if recovery and root is not None:
            head = await db.get(GuestOperation, root.head_id)
            if head is None or head.run_id != root.id:
                raise GuestOperationConflict()
            op = head
        if (root is None or root.depth or root.parent_operation_id or root.head_id != op.id
                or op.kind != "model" or not op.arguments
                or session is None or not session.workspace or not session.workspace_scope
                or maintenance_workspace(session.snapshot) is not None
                or namespace is None or not namespace.namespace_id or namespace.retired_at is not None
                or namespace.namespace_deleted_at is not None):
            raise GuestOperationConflict()
        # A broker can finish a text response after AWS loses the worker.
        # With no issued calls, the files have not advanced past this input.
        if op.result_object is not None and (not recovery or await db.scalar(
            select(GuestOperation.id).where(GuestOperation.parent_id == op.id).limit(1)
        )):
            raise GuestOperationConflict()
        # The broker only issues a new root head once every sibling has an
        # immutable result. Check descendants too: a running helper is never a
        # settled boundary even if the supplied parent operation looks valid.
        unsettled = await db.scalar(select(GuestOperation.id).join(GuestRun).where(
            GuestRun.execution_id == binding.execution_id, GuestOperation.kind.in_(("helper", "tool")),
            GuestOperation.result_object.is_(None),
        ).limit(1))
        if unsettled:
            raise GuestOperationConflict()
        await require_settled(db, session.id)
        workspace = TypeAdapter(WorkspaceRef).validate_json(session.workspace)
        context, restoration = (
            await product_bindings(db, scope, {"id": workspace.id})
            if self.database.product_authority_enabled else (None, None)
        )
        return GuestFrontier(
            protocol=GUEST_PROTOCOL, execution=binding.execution_id, incarnation=binding.incarnation,
            namespace_id=namespace.namespace_id, session=session.id, turn=scope.turn_id, workspace=workspace,
            workspace_scope=session.workspace_scope, revision=session.revision, root=root.id, operation=op.id,
            input_digest=hashlib.sha256(self.database.security.unseal(op.arguments)).hexdigest(),
            product_context=context, restoration=restoration,
        )

    async def _saved(self, db: AsyncSession, frontier: GuestFrontier) -> GuestCheckpoint | None:
        row = await db.scalar(select(Event).where(Event.identity == frontier.identity))
        if row is None:
            return None
        saved = GuestCheckpoint.model_validate_json(self.database.security.unseal(row.content))
        if (row.kind != _KIND or row.session_id != frontier.session or row.turn_id != frontier.turn
                or saved.frontier != frontier):
            raise GuestOperationConflict()
        return saved

    async def capture(
        self, scope: RunScope, snapshot: Callable[[WorkspaceRef], Awaitable[str]],
    ) -> GuestCheckpoint:
        async with self.database.sessions.begin() as db:
            frontier = await self._frontier(db, scope)
            saved = await self._saved(db, frontier)
            if saved is not None:
                return saved
        # Provider capture freezes the workspace and verifies the checksum and
        # pinned image. Never hold a database lock during that external work.
        files = await snapshot(frontier.workspace)
        async with self.database.sessions.begin() as db:
            current = await self._frontier(db, scope)
            if current != frontier:
                # A human can claim *and release* the computer during the upload.
                # Skip these files just as for a currently held lease. The live
                # turn may keep reasoning only if every other binding still matches.
                if current.model_copy(update={"revision": frontier.revision}) == frontier:
                    raise preparation_blocked("workspace_in_use")
                raise GuestOperationConflict()
            saved = await self._saved(db, frontier)
            if saved is None:
                saved = GuestCheckpoint(frontier=frontier, files=files)
                db.add(Event(session_id=frontier.session, turn_id=frontier.turn, kind=_KIND,
                             identity=frontier.identity, content=self.database.security.seal(saved.model_dump_json())))
            return saved

    async def matching(self, scope: RunScope) -> GuestCheckpoint:
        """Only return files for the *current* settled graph and live authority."""
        async with self.database.sessions.begin() as db:
            frontier = await self._frontier(db, scope)
            saved = await self._saved(db, frontier)
            if saved is None:
                raise GuestOperationConflict()
            return saved

    async def _recovery_point(self, db: AsyncSession, scope: RunScope) -> GuestCheckpoint:
        frontier = await self._frontier(db, scope, recovery=True)
        saved = await self._saved(db, frontier)
        if saved is None:
            raise preparation_blocked("workspace_checkpoint_missing")
        return saved

    async def for_replacement(self, scope: RunScope) -> GuestCheckpoint:
        async with self.database.sessions.begin() as db:
            return await self._recovery_point(db, scope)

    async def adopt(self, scope: RunScope, saved: GuestCheckpoint, replacement: WorkspaceRef) -> GuestBinding:
        """Called after provider-confirmed loss and verified restore. No remote I/O under this fence."""
        source = saved.frontier
        if replacement.provider != "lambda" or replacement == source.workspace:
            raise GuestOperationConflict()
        async with self.database.sessions.begin() as db:
            if await self._recovery_point(db, scope) != saved:
                raise GuestOperationConflict()
            execution = await db.get(GuestExecution, source.execution)
            session = await db.get(Session, scope.session_id)
            assert execution is not None and session is not None
            original = GuestCredential.model_validate_json(self.database.security.unseal(execution.credential))
            if (original.incarnation, original.execution_id, original.root_id) != (
                source.incarnation, source.execution, source.root
            ):
                raise GuestOperationConflict()
            guests = self.database.guests
            fresh = guests.fresh_incarnation(original.execution_id, original.root_id,
                                             original.model_operation_id, original.profile)
            if self.database.product_authority_enabled:
                await preserve_restoration(db, session.id, source.workspace.id, replacement.id, scope.workspace_key)
            guests.save_credential(execution, fresh)
            session.workspace = execution.workspace = TypeAdapter(WorkspaceRef).dump_json(replacement).decode()
            session.revision += 1
            binding = GuestBinding(fresh.execution_id, fresh.incarnation, fresh.model_operation_id)
            # If the replacement itself disappears before doing work, keep the
            # same verified files usable at exactly this new incarnation/revision.
            current = await self._frontier(db, replace(scope, guest=binding), recovery=True)
            copied = GuestCheckpoint(frontier=current, files=saved.files)
            db.add(Event(session_id=current.session, turn_id=current.turn, kind=_KIND, identity=current.identity,
                         content=self.database.security.seal(copied.model_dump_json())))
            return binding

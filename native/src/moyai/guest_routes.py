"""A bounded guest protocol; every route resolves server-owned scope."""

from __future__ import annotations

from collections.abc import AsyncIterator
from functools import partial
from typing import TYPE_CHECKING
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from opentelemetry.trace import get_current_span

from .contracts import RunScope
from .guest_contracts import (
    GUEST_ROUTE_PREFIX,
    GuestHelperInput,
    GuestHelperResult,
    GuestHelperStart,
    GuestModelResult,
    GuestOperationRef,
    GuestToolCallInput,
    GuestToolResult,
)
from .guest_execution import TOOL_RESULT
from .guest_inference import GuestInference
from .guest_resolution import GuestResumptions
from .guest_workspace_tools import GuestWorkspaceTools
from .steering import prepare_guidance
from .tracing import SESSION, lens_session

if TYPE_CHECKING:
    from .runtime import Runtime


def guest_routes(runtime: Runtime) -> APIRouter:
    router = APIRouter(prefix=GUEST_ROUTE_PREFIX + "/{execution_id}/{operation_id}")
    workspace = GuestWorkspaceTools(runtime)
    inference = GuestInference(runtime, workspace=workspace)
    resumptions = GuestResumptions(runtime, workspace)
    bearer = HTTPBearer(auto_error=False, scheme_name="GuestExecutionBearer")

    async def scope(
        execution_id: UUID, operation_id: UUID,
        credential: HTTPAuthorizationCredentials | None = Depends(bearer),
    ) -> AsyncIterator[RunScope]:
        if (
            not runtime.settings.guest_broker_enabled or credential is None or runtime.product_inference.remote
        ):
            raise HTTPException(403, "Guest execution is unavailable.")
        try:
            admitted = await runtime.database.guests.resolve(
                str(execution_id), credential.credentials, str(operation_id),
            )
        except PermissionError:
            raise HTTPException(403, "Guest execution is unavailable.") from None
        # A guest's request is its own trace: name the session on its span and on every span under it.
        get_current_span().set_attribute(SESSION, admitted.session_id)
        with lens_session(admitted.session_id):
            yield admitted

    @router.post("/model", operation_id="requestGuestModel")
    async def model(admitted: RunScope = Depends(scope)) -> GuestModelResult:
        try:
            return await inference.request(admitted)
        except PermissionError:
            raise HTTPException(409, "The guest operation could not be admitted.") from None

    @router.post("/next", operation_id="advanceGuestModel")
    async def advance(admitted: RunScope = Depends(scope)) -> GuestOperationRef:
        try:
            return await runtime.database.guests.next_model(
                admitted, runtime.objects, prepare_guidance=partial(prepare_guidance, runtime),
            )
        except PermissionError:
            raise HTTPException(409, "The execution frontier has unresolved work.") from None

    @router.post("/helper", operation_id="startGuestHelper")
    async def helper(body: GuestHelperInput, admitted: RunScope = Depends(scope)) -> GuestHelperStart:
        try:
            child_scope, _, _ = await runtime.database.guests.selected_call(
                admitted, runtime.objects, body.tool_call_id, kind="helper",
            )
            task, operation = await runtime.database.guests.helper(child_scope)
            return GuestHelperStart(task=task, operation=operation)
        except PermissionError:
            raise HTTPException(409, "The helper is outside the accepted execution frontier.") from None

    @router.post("/workspace-tool", operation_id="executeGuestWorkspaceTool")
    async def workspace_tool(body: GuestToolCallInput, admitted: RunScope = Depends(scope)) -> GuestToolResult:
        try:
            part = await workspace.execute(admitted, body.tool_call_id)
            return GuestToolResult(result=TOOL_RESULT.dump_json(part).decode())
        except PermissionError:
            raise HTTPException(409, "The workspace tool is outside the admitted execution.") from None

    @router.post('/approved-tool', operation_id='executeGuestApprovedTool')
    async def approved(body: GuestToolCallInput, admitted: RunScope = Depends(scope)) -> GuestOperationRef:
        try:
            return await resumptions.execute(admitted, body.tool_call_id)
        except PermissionError:
            raise HTTPException(409, 'The reviewed action could not be admitted.') from None

    @router.post('/resolved-input', operation_id='finishGuestApprovedInput')
    async def resolved(admitted: RunScope = Depends(scope)) -> GuestOperationRef:
        try:
            return await resumptions.finish(admitted)
        except PermissionError:
            raise HTTPException(409, 'The reviewed actions have unresolved work.') from None

    @router.post("/helper-result", operation_id="finishGuestHelper")
    async def helper_result(admitted: RunScope = Depends(scope)) -> GuestHelperResult:
        try:
            return GuestHelperResult(output=await runtime.database.guests.finish_helper(admitted, runtime.objects))
        except PermissionError:
            raise HTTPException(409, "The helper has no accepted terminal result.") from None

    return router

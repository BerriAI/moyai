"""A bounded guest protocol; every route resolves server-owned scope."""

from __future__ import annotations

from dataclasses import replace
from typing import TYPE_CHECKING
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

from .contracts import RunScope
from .guest_contracts import (
    GUEST_ROUTE_PREFIX,
    GuestHelperInput,
    GuestHelperResult,
    GuestHelperStart,
    GuestModelResult,
    GuestOperationConflict,
    GuestOperationRef,
)
from .guest_inference import GuestInference

if TYPE_CHECKING:
    from .runtime import Runtime


def guest_routes(runtime: Runtime) -> APIRouter:
    router = APIRouter(prefix=GUEST_ROUTE_PREFIX + "/{execution_id}/{operation_id}")
    inference = GuestInference(runtime)
    bearer = HTTPBearer(auto_error=False, scheme_name="GuestExecutionBearer")

    async def scope(
        execution_id: UUID, operation_id: UUID,
        credential: HTTPAuthorizationCredentials | None = Depends(bearer),
    ) -> RunScope:
        if (
            not runtime.settings.guest_execution_enabled or credential is None
            or runtime.product_inference is None or runtime.product_inference.remote
        ):
            raise HTTPException(403, "Guest execution is unavailable.")
        try:
            return await runtime.database.guests.resolve(
                str(execution_id), credential.credentials, str(operation_id),
            )
        except PermissionError:
            raise HTTPException(403, "Guest execution is unavailable.") from None

    @router.post("/model", operation_id="requestGuestModel")
    async def model(admitted: RunScope = Depends(scope)) -> GuestModelResult:
        try:
            return await inference.request(admitted)
        except PermissionError:
            raise HTTPException(409, "The guest operation could not be admitted.") from None

    @router.post("/next", operation_id="advanceGuestModel")
    async def advance(admitted: RunScope = Depends(scope)) -> GuestOperationRef:
        try:
            return await runtime.database.guests.next_model(admitted, runtime.objects)
        except PermissionError:
            raise HTTPException(409, "The execution frontier has unresolved work.") from None

    @router.post("/helper", operation_id="startGuestHelper")
    async def helper(body: GuestHelperInput, admitted: RunScope = Depends(scope)) -> GuestHelperStart:
        try:
            result = await runtime.database.guests.result(admitted, runtime.objects)
            call = next((
                call for call in result.calls if call.tool_call_id == body.tool_call_id and call.kind == "helper"
            ), None) if result is not None else None
            if call is None or admitted.guest is None:
                raise GuestOperationConflict()
            child_scope = replace(admitted, guest=replace(admitted.guest, operation_id=call.id))
            task, operation = await runtime.database.guests.helper(child_scope)
            return GuestHelperStart(task=task, operation=operation)
        except PermissionError:
            raise HTTPException(409, "The helper is outside the accepted execution frontier.") from None

    @router.post("/helper-result", operation_id="finishGuestHelper")
    async def helper_result(admitted: RunScope = Depends(scope)) -> GuestHelperResult:
        try:
            return GuestHelperResult(output=await runtime.database.guests.finish_helper(admitted, runtime.objects))
        except PermissionError:
            raise HTTPException(409, "The helper has no accepted terminal result.") from None

    return router

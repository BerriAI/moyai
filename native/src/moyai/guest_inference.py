"""Trusted model dispatch for the credential-free guest SDK adapter."""

from __future__ import annotations

import asyncio
from dataclasses import replace
from functools import partial
from typing import TYPE_CHECKING

from pydantic_ai.messages import ModelRequest
from pydantic_ai.models import ModelRequestParameters

from .guest_agent_spec import INSTRUCTIONS, helper_definitions
from .guest_checkpoints import GuestCheckpoints
from .guest_contracts import (
    ORDINARY_CHAT_PROFILE,
    GuestAccessDenied,
    GuestModelResult,
    GuestOperationConflict,
)
from .inference_usage import INFERENCE_ACTIVITY, InferenceActivity
from .models import new_id

if TYPE_CHECKING:
    from .contracts import RunScope
    from .guest_workspace_tools import GuestWorkspaceTools
    from .runtime import Runtime


class GuestInference:
    def __init__(self, runtime: Runtime, *, workspace: GuestWorkspaceTools | None = None):
        self.runtime = runtime
        self.workspace = workspace
        self.pending: dict[tuple[str, str], asyncio.Task[GuestModelResult]] = {}

    async def request(self, scope: RunScope) -> GuestModelResult:
        runtime = self.runtime
        service = runtime.product_inference
        binding = scope.guest
        if binding is None or service is None:
            raise GuestAccessDenied()
        saved = await runtime.database.guests.result(scope, runtime.objects)
        if saved is not None:
            await runtime.database.authorize_scope(scope)
            return saved
        # A replacement owns a different delivery grant. Never join an in-flight
        # coroutine whose publication is fenced to its predecessor. The durable
        # inference identity remains the same across both workers.
        delivery = (binding.incarnation, binding.operation_id)
        task = self.pending.get(delivery)
        if task is None:
            # A local join avoids unnecessary concurrent requests. PostgreSQL's
            # existing inference admission remains authoritative across replicas.
            task = service.track_response(asyncio.create_task(self._perform(scope)))
            self.pending[delivery] = task
            task.add_done_callback(lambda _: self.pending.pop(delivery, None))
        result = await asyncio.shield(task)
        # Keep completed evidence even if Stop or replacement wins while the
        # provider is running, but never deliver it under revoked authority.
        await runtime.database.authorize_scope(scope)
        return result

    async def _perform(self, scope: RunScope) -> GuestModelResult:
        runtime = self.runtime
        binding = scope.guest
        assert binding is not None
        messages, depth = await runtime.database.guests.model_input(scope)
        model = runtime.models[scope.model]
        async with runtime.database.sessions() as db:
            operation = await runtime.database.guests.authorize(db, scope)
            logical = f"guest/{scope.turn_id}/{operation.run_id}/{operation.id}"
        activity = InferenceActivity(
            runtime.database, scope, f"{logical}/{new_id()}", logical_identity=logical,
            foreground=depth == 0,
        )
        token = INFERENCE_ACTIVITY.set(activity)
        try:
            last = messages[-1]
            if not isinstance(last, ModelRequest):
                raise GuestAccessDenied()
            profile = await runtime.database.guests.workspace_profile(scope)
            if profile == ORDINARY_CHAT_PROFILE and depth == 0:
                from temporalio.exceptions import ApplicationError

                from .guest_supervisor import capture_guest_files
                from .lambda_control import LambdaControl
                from .maintenance_workspace import wait_reason
                # Only at a root model boundary; an unfinished helper or a human
                # control lease cannot authorize a graph/files recovery point.
                # Keep image capture outside the model provider's timeout.
                try:
                    await GuestCheckpoints(runtime.database).capture(
                        scope, partial(capture_guest_files, LambdaControl(runtime.settings)),
                    )
                except ApplicationError as error:
                    # An active human lease is allowed to coexist with reasoning.
                    # Do not record a recovery point or relax dispatch admission.
                    if wait_reason(error) not in {"workspace_in_use", "workspace_uncertain_effect"}:
                        raise
            async with asyncio.timeout(runtime.settings.model_timeout_seconds):
                if profile is None:
                    messages[-1] = replace(last, instructions=INSTRUCTIONS)
                    response = await model.request(messages, None, ModelRequestParameters(
                        function_tools=await helper_definitions(model, depth=depth),
                    ))
                else:
                    from .guest_model_step import request_workspace_model
                    if self.workspace is None:
                        raise GuestAccessDenied()
                    response = await request_workspace_model(runtime, self.workspace, scope, profile, messages,
                                                             depth=depth, run_id=operation.run_id)
                await activity.result(response)
                return await runtime.database.guests.publish_model(scope, runtime.objects, response)
        except Exception:
            if activity.admission_error is not None:
                raise GuestOperationConflict() from None
            raise
        finally:
            INFERENCE_ACTIVITY.reset(token)

"""The SDK runs the main graph and synchronous helpers on the guest worker."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import replace
from datetime import timedelta
from typing import Any

from temporalio import workflow
from temporalio.common import RetryPolicy

with workflow.unsafe.imports_passed_through():
    from pydantic_ai.agent import AbstractAgent
    from pydantic_ai.durable_exec.temporal import PydanticAIWorkflow
    from pydantic_ai.usage import UsageLimits

    from .guest_agent import GuestInputActivities, GuestRunInput, current_guest_agent, response_operation


@workflow.defn(name="MoyaiGuestTurnV2")
class GuestTurnWorkflow(PydanticAIWorkflow):
    __pydantic_ai_agents__: Sequence[AbstractAgent[Any, Any]] = ()

    @workflow.run
    async def run(self, request: GuestRunInput) -> str:
        if request.approved_calls:
            options: workflow.ActivityConfig = {
                "start_to_close_timeout": timedelta(minutes=10),
                "retry_policy": RetryPolicy(maximum_attempts=3),
            }
            for call_id in request.approved_calls:
                await workflow.execute_activity_method(
                    GuestInputActivities.execute, args=[request.initial_operation_id, call_id], **options,
                )
            initial = await workflow.execute_activity_method(
                GuestInputActivities.finish, request.initial_operation_id, **options,
            )
            request = replace(request, initial_operation_id=initial)
        agent = current_guest_agent()
        result = await agent.run(
            request.prompt, deps=request, run_id=request.run_id, usage_limits=UsageLimits(request_limit=None),
        )
        # The trusted parent retrieves the actual terminal result from its own
        # storage. A guest workflow's returned text never settles the answer.
        return response_operation(result.response)

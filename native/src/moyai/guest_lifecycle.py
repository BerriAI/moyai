"""Trusted Temporal activities for placing an ordinary chat on its session VM."""

from __future__ import annotations

import json
from dataclasses import replace
from typing import TYPE_CHECKING

from fastapi import HTTPException
from pydantic import TypeAdapter
from pydantic_ai import ConversationTypeAdapter
from pydantic_ai.messages import ModelMessage, ModelRequest, UserPromptPart
from pydantic_ai.workspaces import WorkspaceRef, WorkspaceUnavailableError
from temporalio import activity

from .activity_heartbeat import heartbeating
from .continuations.product_continuation_errors import preparation_blocked
from .contracts import CompletedTurn, GuestObservation, PreparedTurn, RunScope
from .guest_contracts import ORDINARY_CHAT_PROFILE, GuestAccessDenied, GuestBinding
from .images import prompt_content
from .models import Session
from .worker_capacity import finish_cleanup

if TYPE_CHECKING:
    from .lambda_control import LambdaControl
    from .runtime import Runtime
    from .settings import Settings


def assign_execution(prepared: PreparedTurn, settings: Settings) -> None:
    # Review and discovery jobs use separate, structured agents. A saved
    # session computer takes precedence over a changed installation default.
    provider = (prepared.workspace or {}).get("provider", settings.sandbox_provider)
    if (
        settings.uses_guest_agent(provider)
        and not prepared.scope.attention
        and not prepared.scope.discovery
        and prepared.scope.responsibility_id is None
    ):
        prepared.execution = "lambda_guest"


def admitted_messages(prepared: PreparedTurn) -> list[ModelMessage]:
    if prepared.deferred_results is not None:
        raise preparation_blocked("guest_input_unsupported")
    messages = (
        ConversationTypeAdapter.validate_json(prepared.conversation).messages if prepared.conversation else []
    )
    prompt = prompt_content(prepared.prompt, prepared.images)
    if not prompt:
        raise preparation_blocked("guest_input_unsupported")
    return [*messages, ModelRequest(parts=[UserPromptPart(prompt)])]


async def session_computer(runtime: Runtime, control: LambdaControl, prepared: PreparedTurn) -> WorkspaceRef:
    scope = prepared.scope
    async with runtime.database.sessions.begin() as db:
        await runtime.database.fence_scope(db, scope)
        session = await db.get(Session, scope.session_id)
        assert session is not None
        if session.workspace is not None:
            ref = TypeAdapter(WorkspaceRef).validate_json(session.workspace)
            if (
                ref.provider != "lambda"
                or session.workspace_scope != scope.workspace_key
                or (prepared.workspace is not None and prepared.workspace != json.loads(session.workspace))
            ):
                raise GuestAccessDenied()
            return ref
        if prepared.workspace is not None:
            raise GuestAccessDenied()
    # Finish the ownership transaction even if cancellation arrives during AWS
    # allocation. Stop may win the fence, in which case the unowned VM is removed.
    return await finish_cleanup(_allocate_computer(runtime, control, scope))


async def _allocate_computer(runtime: Runtime, control: LambdaControl, scope: RunScope) -> WorkspaceRef:
    from .guest_supervisor import allocate_guest_vm, terminate_unowned

    async def check_turn() -> None:
        async with runtime.database.sessions.begin() as db:
            await runtime.database.fence_scope(db, scope)

    vm = await allocate_guest_vm(
        control, f"guest:{scope.session_id}:{scope.workspace_key}:{scope.turn_id}", before_retry=check_turn,
    )
    ref = WorkspaceRef(provider="lambda", id=vm.id)
    try:
        async with runtime.database.sessions.begin() as db:
            await runtime.database.fence_scope(db, scope)
            session = await db.get(Session, scope.session_id)
            assert session is not None
            if session.workspace is not None and (
                session.workspace_scope != scope.workspace_key
                or TypeAdapter(WorkspaceRef).validate_json(session.workspace) != ref
            ):
                raise GuestAccessDenied()
            session.workspace = TypeAdapter(WorkspaceRef).dump_json(ref).decode()
            session.workspace_scope = scope.workspace_key
    except (PermissionError, HTTPException) as error:
        if isinstance(error, HTTPException) and error.status_code not in {401, 403, 404}:
            raise
        await terminate_unowned(runtime.database, scope.session_id, vm)
        raise
    return ref


@activity.defn(name="moyai_guest_launch_v1")
async def launch_guest(prepared: PreparedTurn) -> GuestBinding:
    from .guest_supervisor import require_profile
    from .runtime import current

    runtime = current()
    supervisor = await runtime.guest_supervisor()
    require_profile(ORDINARY_CHAT_PROFILE)
    resume = None
    if prepared.deferred_results is None:
        messages = admitted_messages(prepared)
    else:
        from .guest_resume import HumanDecisions, resolved_input
        decisions = HumanDecisions.load(prepared)
        if decisions.approved:
            resume, messages = prepared, decisions.conversation.messages
        else:
            messages = await resolved_input(prepared, runtime.models[prepared.scope.model])
    async with heartbeating("Starting the protected agent on the session computer."):
        ref = await session_computer(runtime, supervisor.control, prepared)
        return await supervisor.launch_or_refresh(
            prepared.scope, ref, messages, profile=ORDINARY_CHAT_PROFILE, resume=resume
        )


@activity.defn(name="moyai_guest_result_v1")
async def guest_result(scope: RunScope, probe_worker: bool = False) -> CompletedTurn | None:
    from .runtime import current

    runtime = current()
    # Most model/tool steps need no call to the AWS control plane. Periodic
    # liveness probes still surface a dead guest with no terminal model result.
    if not probe_worker and not await runtime.database.guests.root_ready(scope):
        return None
    return await (await runtime.guest_supervisor()).completed(scope)


@activity.defn(name="moyai_guest_observe_v1")
async def observe_guest(scope: RunScope, probe: bool, renew: bool) -> GuestObservation:
    from .runtime import current

    async with heartbeating("Checking the protected agent on the session computer."):
        supervisor = await current().guest_supervisor()
        return await supervisor.observe(scope, probe=probe, renew=renew)


@activity.defn(name="moyai_guest_release_v1")
async def release_guest(scope: RunScope) -> None:
    from .runtime import current

    runtime = current()
    binding = await runtime.database.guests.binding_for_cleanup(scope)
    if binding is None:
        return
    admitted = replace(scope, guest=binding)
    # Revocation is valid after answer settlement, expiry, Stop, and config
    # loss. It must commit before any network dependency or namespace cleanup.
    workspace = await runtime.database.guests.retire(admitted)
    supervisor = await runtime.guest_supervisor()
    try:
        await supervisor.stop_worker(binding, workspace)
    except WorkspaceUnavailableError:
        pass
    await supervisor.namespaces.delete_retired(execution_id=binding.execution_id)


GUEST_ACTIVITIES = [launch_guest, guest_result, observe_guest, release_guest]

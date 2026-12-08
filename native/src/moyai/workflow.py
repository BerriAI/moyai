"""One durable execution owner. Pydantic AI owns every agent step."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Sequence
from contextlib import asynccontextmanager, suppress
from dataclasses import asdict, replace
from datetime import timedelta
from typing import Any

from temporalio import workflow
from temporalio.common import RetryPolicy
from temporalio.exceptions import ActivityError, ApplicationError, is_cancelled_exception

with workflow.unsafe.imports_passed_through():
    # Modal's import-time client setup belongs to the worker process. Workspace
    # I/O still runs in the native SDK's activities, never in workflow code.
    import modal  # noqa: F401
    from pydantic import TypeAdapter
    from pydantic_ai import (
        Conversation,
        ConversationTypeAdapter,
        DeferredToolRequests,
        DeferredToolResults,
        ModelRequestNode,
        RunCancelled,
    )
    from pydantic_ai._agent_graph import build_run_context
    from pydantic_ai.agent import AbstractAgent
    from pydantic_ai.durable_exec.temporal import AgentEventStream, PydanticAIWorkflow
    from pydantic_ai.exceptions import UserError
    from pydantic_ai.messages import ModelRequest, UserPromptPart
    from pydantic_ai.run import AgentRun
    from pydantic_ai.usage import UsageLimits
    from pydantic_ai.workspaces import WorkspaceRef, WorkspaceUnavailableError
    from pydantic_ai_harness.step_persistence import is_provider_valid

    from .active_workspace import VERSION as ACTIVE_WORKSPACE_VERSION
    from .agent_messages import (
        DELIVERY_VERSION,
        AgentMail,
        MailObsolete,
        MailRead,
        MailReady,
        model_message,
        read_agent_mail_v2,
        receipts,
    )
    from .bot_questions import VERSION as BOT_QUESTIONS_VERSION
    from .computer_keepalive import VERSION as COMPUTER_KEEPALIVE_VERSION
    from .computer_keepalive import Keepalive
    from .continuations.product_continuation_errors import public_preparation_message
    from .contracts import CompletedTurn, PreparedTurn, RunScope, SteeringInput
    from .deployment_handoff import VERSION as DEPLOYMENT_HANDOFF_VERSION
    from .deployment_handoff import DeploymentHandoff
    from .dot_contracts import DotAssessment, DotDecision, DotJudgment, DotResearch
    from .dot_sync import VERSION as DOT_SYNC_VERSION
    from .dot_sync import SyncInput
    from .failure_diagnostics import FAILURE_VERSION, capture_failure
    from .guest_lifecycle import guest_result, launch_guest, observe_guest, release_guest
    from .history_handoff import VERSION as HISTORY_VERSION
    from .history_handoff import AgentCheckpoint, CheckpointSave, HistoryHandoff, HistoryLimits
    from .images import prompt_content
    from .live_events import public_event_sink
    from .maintenance_workspace import VERSION as MAINTENANCE_WORKSPACE_VERSION
    from .maintenance_workspace import MaintenanceResume, wait_reason
    from .product_drain import DRAIN_VERSION, DrainDecision
    from .request_limits import unlimited_model_requests
    from .responsibility_contracts import ResponsibilityDecision
    from .runtime import current
    from .steering import guidance_request
    from .workspace_recovery import VERSION as WORKSPACE_CHECKPOINT_VERSION


CONTROL = {
    "start_to_close_timeout": timedelta(seconds=60),
    "schedule_to_close_timeout": timedelta(minutes=3),
    "retry_policy": RetryPolicy(maximum_attempts=3),
}
PREPARE_VERSION = "moyai-turn-preparation-timeout-v1"
DOT_CALENDAR_SYNC_VERSION = "moyai-dot-calendar-inputs-v1"
DOT_GMAIL_WATCH_VERSION = "moyai-dot-gmail-watch-v1"
DOT_CALENDAR_WATCH_VERSION = "moyai-dot-calendar-watches-v1"
DOT_CONTEXT_VERSION = "moyai-dot-shared-context-v1"
PREPARE = {
    **CONTROL,
    "start_to_close_timeout": timedelta(minutes=20),
    "schedule_to_close_timeout": timedelta(minutes=20),
    "heartbeat_timeout": timedelta(seconds=30),
}
ACTIVE_FILES = {
    "start_to_close_timeout": timedelta(minutes=4),
    "schedule_to_close_timeout": timedelta(minutes=12),
    "retry_policy": RetryPolicy(maximum_attempts=3),
}
MAINTENANCE_FILES = {
    "start_to_close_timeout": timedelta(minutes=17),
    "schedule_to_close_timeout": timedelta(minutes=20),
    "retry_policy": RetryPolicy(maximum_attempts=1),
}
MAINTENANCE_RESTORE = {
    # Lambda permits 3 minutes to run, 3 to bootstrap, then 15 to restore.
    # Leave bounded room for provider/storage requests and publication.
    "start_to_close_timeout": timedelta(minutes=25),
    "schedule_to_close_timeout": timedelta(minutes=30),
    "retry_policy": RetryPolicy(maximum_attempts=1),
}


def _bot_questions_enabled(prepared: PreparedTurn, checkpoint_workspace: bool) -> bool:
    # Recorded preparation gates this marker; ordinary chats and
    # legacy deferred continuations do not acquire a new patch.
    return (
        checkpoint_workspace and prepared.deferred_results is None
        and prepared.scope.bot is not None and not prepared.scope.delegation_depth
        and workflow.patched(BOT_QUESTIONS_VERSION)
    )


def _enable_web_questions(prepared: PreparedTurn, checkpoint_workspace: bool, fresh: bool) -> None:
    if fresh:
        prepared.scope.bot_questions = _bot_questions_enabled(prepared, checkpoint_workspace)
    prepared.scope.bot_account_requests = bool(
        fresh and prepared.scope.bot_questions and prepared.scope.bot_account_requests
        and workflow.patched("moyai-web-bot-account-consent-v1")
    )


@workflow.defn(name="MoyaiPydanticTurnV1")
class TurnWorkflow(PydanticAIWorkflow):
    __pydantic_ai_agents__: Sequence[AbstractAgent[Any, Any]] = ()

    @workflow.init
    def __init__(self, turn_id: str, handoff: HistoryHandoff | None = None):
        self.turn_id = turn_id
        self.events = AgentEventStream(
            prior_state=handoff.stream_state if handoff else None,
            drain_timeout=timedelta(seconds=1),
        )
        self.agent_run: AgentRun[RunScope, str | DeferredToolRequests | ResponsibilityDecision | DotDecision | DotResearch | DotAssessment] | None = None
        self.scope: RunScope | None = None
        self.pending_agent_mail: list[int] = list(handoff.pending_agent_mail) if handoff else []
        self.enqueued_agent_mail: set[int] = set()
        self.mail_handlers: set[int] = set()
        self.mail_closing = False
        self.guest_placement = False
        self.finished = False
        self.steered: set[str] = set(handoff.steered) if handoff else set()
        self.pending_steering: list[str] = list(handoff.pending_steering) if handoff else []
        self.handing_off = False
        self.maintenance_notice = 0
        self.deployment_handoff = handoff.pending_deployment_handoff if handoff else None
        self.previous_deployment_handoff = handoff.deployment_handoff if handoff else None

    @workflow.signal
    def checkpoint_handoff(self, request: DeploymentHandoff) -> None:
        if (
            request != self.previous_deployment_handoff
            and request.applies_to(workflow.info().get_current_deployment_version())
        ):
            self.deployment_handoff = request

    @workflow.query
    def deployment_checkpoint(self) -> dict[str, Any]:
        version = workflow.info().get_current_deployment_version()
        return {
            "deployment_name": version.deployment_name if version else None,
            "build_id": version.build_id if version else None,
            "request_id": self.deployment_handoff.request_id if self.deployment_handoff else None,
            "previous_request_id": (
                self.previous_deployment_handoff.request_id if self.previous_deployment_handoff else None
            ),
            "saving": self.handing_off,
        }

    @workflow.signal
    def maintenance_changed(self, generation: int) -> None:
        # A signal is only a wake-up hint; the activity rechecks persisted CAS
        # intent. Duplicate, delayed or future hints never authorize execution.
        if type(generation) is int and generation >= 0:
            self.maintenance_notice += 1

    async def maintenance_checkpoint(self, turn_id: str, boundary: str) -> None:
        while True:
            notice = self.maintenance_notice
            decision = await workflow.execute_activity(
                "moyai_product_drain_checkpoint_v1", args=[turn_id, boundary],
                result_type=DrainDecision, **CONTROL,
            )
            if not decision.paused:
                return
            await workflow.wait_condition(lambda notice=notice: self.maintenance_notice != notice)

    async def keep_computer_alive(self, scope: RunScope) -> None:
        while True:
            try:
                state = await workflow.execute_activity(
                    "moyai_keep_computer_alive_v1", scope, result_type=Keepalive,
                    start_to_close_timeout=timedelta(seconds=20),
                    schedule_to_close_timeout=timedelta(seconds=30),
                    retry_policy=RetryPolicy(maximum_attempts=1),
                )
            except ActivityError as error:
                if is_cancelled_exception(error):
                    raise asyncio.CancelledError from error
                # Do not confuse a maintenance transport failure with a failed
                # agent action, or keep a worker activity slot while waiting.
                workflow.logger.warning("Active computer maintenance will retry.")
                state = Keepalive(True)
            if not state.active:
                return
            await workflow.sleep(state.delay)

    async def resume_maintenance_workspace(self, handoff: HistoryHandoff) -> AgentCheckpoint:
        previous = workflow.info().continued_run_id
        if previous is None:
            raise ValueError("A maintenance workspace requires its direct workflow continuation.")
        while True:
            notice = self.maintenance_notice
            try:
                state = await workflow.execute_activity(
                    "moyai_load_maintenance_checkpoint_v1",
                    args=[self.turn_id, handoff.checkpoint, previous],
                    result_type=MaintenanceResume, **MAINTENANCE_RESTORE,
                )
            except ActivityError as error:
                if (
                    isinstance(error.cause, ApplicationError)
                    and error.cause.type == "MoyaiMaintenanceRestorePending"
                ):
                    await workflow.sleep(5)
                    continue
                raise
            if not state.paused:
                if state.checkpoint is None:
                    raise ValueError("The maintenance continuation has no verified workspace binding.")
                return state.checkpoint
            await workflow.wait_condition(lambda notice=notice: self.maintenance_notice != notice)

    async def preserve_maintenance_workspace(
        self, checkpoint: AgentCheckpoint, boundary: str,
    ) -> CheckpointSave:
        """Keep the live graph quiescent when a lease/provider refuses capture."""
        while True:
            notice = self.maintenance_notice
            try:
                return await workflow.execute_activity(
                    "moyai_save_maintenance_checkpoint_v1",
                    args=[checkpoint, boundary],
                    result_type=CheckpointSave, **MAINTENANCE_FILES,
                )
            except ActivityError as error:
                if is_cancelled_exception(error):
                    raise asyncio.CancelledError from error
                if error.cause is None or wait_reason(error.cause) is None:
                    raise
                workflow.logger.warning("Workspace capture is blocked; the settled graph remains waiting.")
            # A lease expiry or provider recovery need not change the maintenance
            # generation. A durable timer makes those cases retryable as well.
            try:
                await workflow.wait_condition(
                    lambda notice=notice: self.maintenance_notice != notice,
                    timeout=timedelta(seconds=5),
                )
            except TimeoutError:
                pass

    @workflow.signal
    async def agent_message(self, message_id: int) -> None:
        if message_id in self.enqueued_agent_mail or message_id in self.mail_handlers:
            return
        recoverable = workflow.patched(DELIVERY_VERSION)
        if message_id not in self.pending_agent_mail:
            self.pending_agent_mail.append(message_id)
        if self.handing_off:
            return
        self.mail_handlers.add(message_id)
        try:
            # Signal order is durable. Preserve it while loading encrypted
            # payloads so a quick completion read cannot overtake progress.
            await workflow.wait_condition(lambda: (
                self.finished or self.handing_off or (recoverable and self.mail_closing)
                or (self.agent_run is not None and self.pending_agent_mail[0] == message_id)
            ))
            if (
                self.finished or self.handing_off or (recoverable and self.mail_closing)
                or self.agent_run is None or self.scope is None
            ):
                return
            mail = await self.load_agent_mail(message_id, recoverable=recoverable)
            if self.handing_off or (recoverable and (self.finished or self.mail_closing)):
                return
            if mail is not None:
                try:
                    self.agent_run.enqueue(model_message(mail), priority="asap")
                except UserError:
                    return  # Preserve durable mail without starting another turn.
                self.enqueued_agent_mail.add(message_id)
            self.pending_agent_mail.remove(message_id)
        finally:
            self.mail_handlers.discard(message_id)

    async def load_agent_mail(self, message_id: int, *, recoverable: bool) -> AgentMail | None:
        """Resolve the queue head without surrendering ownership on a failed read."""
        while True:
            if recoverable and (self.finished or self.handing_off or self.mail_closing):
                return None
            try:
                if not recoverable:
                    # Recorded executions keep their original activity and
                    # empty-read semantics. New signals use the typed protocol.
                    legacy = await workflow.execute_activity(
                        "moyai_read_agent_mail_v1", args=[self.scope, message_id], result_type=MailRead, **CONTROL,
                    )
                    return legacy.mail
                result = await workflow.execute_activity(
                    read_agent_mail_v2, args=[self.scope, message_id], **CONTROL,
                )
                if isinstance(result, MailReady):
                    return result.mail
                if isinstance(result, MailObsolete):
                    return None
                # Unavailable is a live authorization refusal, not a receipt.
            except ActivityError:
                workflow.logger.warning("Agent mail read failed; retaining delivery intent.")
            if self.finished or self.handing_off or (recoverable and self.mail_closing):
                return None
            if recoverable:
                # Retry through Temporal, without waking the model or delaying
                # shutdown/history handoff behind a non-interruptible timer.
                with suppress(TimeoutError):
                    await workflow.wait_condition(
                        lambda: self.finished or self.handing_off or self.mail_closing, timeout=5,
                    )
            else:
                await workflow.sleep(5)

    @asynccontextmanager
    async def agent_mail_lifetime(self) -> AsyncIterator[None]:
        try:
            yield
        finally:
            # AgentEventStream.close waits for every signal handler, including
            # mail. Close delivery before that outer context exits, even when
            # agent startup or cancellation raises before self.finished is set.
            # Legacy histories ignore this state through DELIVERY_VERSION.
            self.mail_closing = True

    @workflow.signal
    async def steer(self, turn_id: str) -> None:
        if turn_id in self.steered:
            return
        if turn_id not in self.pending_steering:
            self.pending_steering.append(turn_id)
        if self.handing_off:
            return
        self.steered.add(turn_id)
        if self.guest_placement:
            # The root guest consumes the persisted input at its next model boundary.
            self.pending_steering.remove(turn_id)
            return
        try:
            value = await workflow.execute_activity(
                "moyai_prepare_steering_v1",
                args=[self.turn_id, turn_id], result_type=SteeringInput, **CONTROL,
            )
        except ActivityError:
            self.steered.discard(turn_id)
            if not self.handing_off:
                self.pending_steering.remove(turn_id)
            workflow.logger.warning("Steering preparation did not settle; the saved input remains pending.")
            return
        await workflow.wait_condition(lambda: self.agent_run is not None or self.finished or self.guest_placement)
        if self.guest_placement:
            self.pending_steering.remove(turn_id)
            return
        if self.handing_off:
            self.steered.discard(turn_id)
            return
        enqueue_id = None
        if not self.finished and self.agent_run is not None:
            try:
                enqueue_id = self.agent_run.enqueue(
                    guidance_request(value, self.turn_id, identify=workflow.patched("moyai-steering-part-identity-v1")),
                    priority=value.mode,
                )
            except UserError:
                pass  # Native final drain won the race; preserve it as a queued follow-up.
        await workflow.execute_activity(
            "moyai_steering_receipt_v1", args=[turn_id, enqueue_id], **CONTROL
        )
        self.pending_steering.remove(turn_id)

    async def discovery_result(
        self, scope: RunScope, output: DotResearch | DotAssessment, conversation: Conversation,
    ) -> tuple[DotJudgment, Conversation]:
        report = output.research if isinstance(output, DotAssessment) else output
        prompt = await workflow.execute_activity(
            "moyai_dot_judgment_input_v1",
            args=[scope, report.model_dump_json(), ConversationTypeAdapter.dump_json(conversation).decode()],
            result_type=str, **CONTROL,
        )
        if isinstance(output, DotAssessment):
            return output.judgment, conversation
        # Preserve the activity names, arguments and SDK run identity in older
        # two-phase histories. New private investigations finish in one agent.
        runtime = current()
        judgment_scope = replace(scope, attention_judgment=True)
        result = await runtime.dot_judgment_agent.run(
            prompt, deps=judgment_scope, run_id=judgment_scope.root_run_id,
            model=runtime.models.get(scope.model, scope.model),
            usage_limits=UsageLimits(
                request_limit=4, tool_calls_limit=4, input_tokens_limit=60_000, output_tokens_limit=8000,
            ),
        )
        final_conversation = result.conversation
        final_conversation.messages[:0] = conversation.messages
        final_conversation.usage.incr(conversation.usage)
        return result.output, final_conversation

    @workflow.run
    async def run(self, turn_id: str, handoff: HistoryHandoff | None = None) -> dict:
        prepared: PreparedTurn | None = None
        keepalive: asyncio.Task[None] | None = None
        preserve_maintenance = False
        active_workspace = False
        try:
            history_handoff = workflow.patched(HISTORY_VERSION)
            active_workspace = workflow.patched(ACTIVE_WORKSPACE_VERSION) and history_handoff
            preserve_maintenance = workflow.patched(MAINTENANCE_WORKSPACE_VERSION) and history_handoff
            deployment_handoff = workflow.patched(DEPLOYMENT_HANDOFF_VERSION)
            if self.deployment_handoff and not self.deployment_handoff.applies_to(
                workflow.info().get_current_deployment_version(),
            ):
                self.deployment_handoff = None
            checkpoint_workspace = workflow.patched(WORKSPACE_CHECKPOINT_VERSION)
            keep_computer = workflow.patched(COMPUTER_KEEPALIVE_VERSION)
            maintenance = workflow.patched(DRAIN_VERSION)
            if maintenance and not (handoff is not None and handoff.maintenance_workspace):
                await self.maintenance_checkpoint(turn_id, "before_prepare")
            resumed: AgentCheckpoint | None = None
            if handoff is not None and handoff.maintenance_workspace:
                if not preserve_maintenance:
                    raise ValueError("This worker cannot restore a maintenance workspace.")
                resumed = await self.resume_maintenance_workspace(handoff)
                prepared = resumed.prepared
            elif handoff is not None:
                resumed = await workflow.execute_activity(
                    "moyai_load_history_checkpoint_v1", args=[turn_id, handoff.checkpoint],
                    result_type=AgentCheckpoint, **CONTROL,
                )
                assert resumed is not None
                prepared = resumed.prepared
            else:
                place_execution = workflow.patched("moyai-lambda-guest-placement-v1")
                prepared = await workflow.execute_activity(
                    "moyai_prepare_turn_v1",
                    args=[turn_id, checkpoint_workspace, True] if place_execution else (
                        [turn_id, True] if checkpoint_workspace else [turn_id]
                    ), result_type=PreparedTurn,
                    **(PREPARE if workflow.patched(PREPARE_VERSION) else CONTROL),
                )
            if prepared is None:
                raise ValueError("Turn preparation returned no authorized input.")
            _enable_web_questions(prepared, checkpoint_workspace, resumed is None)
            if prepared.scope.discovery and resumed is None and workflow.patched(DOT_SYNC_VERSION):
                sync_activity = "moyai_dot_sync_input_v1"
                if workflow.patched(DOT_CALENDAR_SYNC_VERSION):
                    sync_activity = (
                        "moyai_dot_sync_input_v3" if workflow.patched(DOT_CALENDAR_WATCH_VERSION)
                        else "moyai_dot_sync_input_v2"
                    )
                    if sync_activity == "moyai_dot_sync_input_v3" and workflow.patched(DOT_GMAIL_WATCH_VERSION):
                        sync_activity = "moyai_dot_sync_input_v4"
                synced = await workflow.execute_activity(
                    sync_activity, prepared.scope, result_type=SyncInput,
                    start_to_close_timeout=timedelta(minutes=10),
                    schedule_to_close_timeout=timedelta(minutes=20),
                    heartbeat_timeout=timedelta(seconds=30),
                    retry_policy=RetryPolicy(maximum_attempts=2),
                )
                if synced.skip:
                    # Use the normal acceptance and settlement path, including
                    # Stop/consent fences and occurrence fairness. No agent runs.
                    accepted = await workflow.execute_activity(
                        "moyai_save_answer_v1", CompletedTurn(
                            scope=prepared.scope,
                            conversation=ConversationTypeAdapter.dump_json(Conversation(
                                conversation_id=prepared.scope.conversation_id,
                            )).decode(),
                            output=DotJudgment(items=[], notify_observation=None, message="").model_dump_json(),
                            workspace=None, usage={},
                        ), result_type=bool, **CONTROL,
                    )
                    self.finished = True
                    if not accepted:
                        await workflow.execute_activity("moyai_stopped_turn_v1", args=[turn_id, None], **CONTROL)
                        return {"turn_id": turn_id, "status": "stopped"}
                    await workflow.execute_activity("moyai_save_computer_v1", args=[turn_id, None], **CONTROL)
                    return {"turn_id": turn_id, "status": "completed"}
                if synced.prompt:
                    prepared.prompt += "\n\n" + synced.prompt
                    prepared.scope.discovery_records = synced.records
            if keep_computer:
                keepalive = asyncio.create_task(self.keep_computer_alive(prepared.scope))
            if prepared.execution == "lambda_guest":
                self.guest_placement = True
                if resumed is not None:
                    # A coordinator checkpoint cannot resume a guest graph by
                    # entering agent.iter here, even after an interrupted rollout.
                    raise ApplicationError("Guest execution needs its own verified recovery checkpoint.", non_retryable=True)
                completed = await self.run_guest(prepared)
                self.finished = True
                await workflow.wait_condition(workflow.all_handlers_finished)
                if prepared.conversation:
                    # The broker accounts for this execution (including helpers);
                    # the trusted preparation owns usage before this user input.
                    saved = ConversationTypeAdapter.validate_json(completed.conversation)
                    saved.usage.incr(ConversationTypeAdapter.validate_json(prepared.conversation).usage)
                    completed.conversation = ConversationTypeAdapter.dump_json(saved).decode()
                    completed.usage = asdict(saved.usage)
                completed.checkpoint_workspace = checkpoint_workspace
                return await self.settle_result(turn_id, completed, checkpoint_workspace)
            if prepared.harness:
                return await self.run_harness(prepared, checkpoint_workspace)
            limits = await workflow.execute_activity(
                "moyai_history_limits_v1", result_type=HistoryLimits, **CONTROL,
            ) if history_handoff else None
            runtime = current()
            reviewer = prepared.scope.responsibility_id is not None
            shared_context = (
                prepared.scope.discovery and prepared.scope.discovery_scan_accounts is not None
                and workflow.patched(DOT_CONTEXT_VERSION)
            )
            agent = (
                runtime.dot_context_agent if shared_context else
                runtime.discovery_agent if prepared.scope.discovery else
                runtime.attention_agent if prepared.scope.attention else
                runtime.responsibility_agent if reviewer else runtime.agent
            )
            conversation = (
                ConversationTypeAdapter.validate_json(resumed.conversation) if resumed else
                ConversationTypeAdapter.validate_json(prepared.conversation)
                if prepared.conversation else Conversation(conversation_id=prepared.scope.conversation_id)
            )
            workspace_value = resumed.workspace if resumed else prepared.workspace
            workspace = (
                TypeAdapter(WorkspaceRef).validate_python(workspace_value)
                if workspace_value else None
            )
            deferred_results = (
                TypeAdapter(DeferredToolResults).validate_python(prepared.deferred_results)
                if prepared.deferred_results and resumed is None else None
            )
            initial_requests = conversation.usage.requests
            checkpoint_ref: str | None = None
            checkpoint_release: DeploymentHandoff | None = None
            checkpoint_maintenance = False
            async with (
                self.events,
                self.agent_mail_lifetime(),
                public_event_sink(self.events.stream),
                agent.iter(
                    None if resumed else prompt_content(prepared.prompt, prepared.images),
                    conversation=conversation,
                    run_id=prepared.scope.root_run_id,
                    model=runtime.models.get(prepared.scope.model, prepared.scope.model),
                    deps=prepared.scope,
                    deferred_tool_results=deferred_results,
                    workspace=workspace,
                    usage_limits=UsageLimits(
                        # Discovery may use 12 sequential tools, then needs a
                        # final structured response and SDK correction headroom.
                        request_limit=16 if prepared.scope.discovery else
                        8 if prepared.scope.attention else 3 if reviewer else
                        None if unlimited_model_requests() else runtime.settings.model_request_limit,
                        tool_calls_limit=12 if prepared.scope.discovery else None,
                        input_tokens_limit=60_000 if prepared.scope.discovery else None,
                        output_tokens_limit=12_000 if prepared.scope.discovery else None,
                    ),
                ) as agent_run,
            ):
                self.agent_run = agent_run
                self.scope = prepared.scope
                if resumed is not None:
                    # These are the pinned SDK's exported graph/context records.
                    # Carry budgets and step IDs instead of granting fresh retries.
                    agent_run.ctx.state.run_step = resumed.run_step
                    agent_run.ctx.state.output_retries_used = resumed.output_retries_used
                    agent_run.ctx.deps.tool_manager.ctx = replace(
                        build_run_context(agent_run.ctx), run_step=-1, retries=resumed.tool_retries,
                    )
                for steering_id in list(self.pending_steering):
                    await self.steer(steering_id)
                for message_id in list(self.pending_agent_mail):
                    await self.agent_message(message_id)
                # This is the public SDK iterator, not another model/tool dispatch loop.
                boundary = 0
                async for node in agent_run:
                    # This is an SDK graph boundary, not another agent loop.
                    # A running delegation batch settles before this returns.
                    # Completed answers/deferrals still finish their bookkeeping.
                    maintenance_generation = None
                    if maintenance and agent_run.result is None:
                        if preserve_maintenance:
                            # A new SDK run can resume a settled request, carrying
                            # its original tool results and retry budgets. Do not
                            # snapshot an unfinished model/tool batch.
                            if isinstance(node, ModelRequestNode) and not agent_run.pending_messages:
                                decision = await workflow.execute_activity(
                                    "moyai_maintenance_boundary_v1",
                                    args=[turn_id, f"native_node:{boundary}"],
                                    result_type=DrainDecision, **CONTROL,
                                )
                                if decision.paused:
                                    maintenance_generation = decision.generation
                        else:
                            # Old histories retain their exact activity sequence.
                            await self.maintenance_checkpoint(turn_id, f"native_node:{boundary}")
                    if (
                        limits is not None and isinstance(node, ModelRequestNode)
                        and (maintenance_generation is not None or agent_run.usage.requests > initial_requests)
                        and not agent_run.pending_messages
                        and (
                            maintenance_generation is not None or self.history_full(limits)
                            or (deployment_handoff and self.deployment_handoff is not None)
                        )
                    ):
                        # No model request or tool batch is active here. Freeze
                        # steering before the first await; later signals carry
                        # into the next execution without an enqueue receipt.
                        self.handing_off = True
                        # Poll handlers do not mutate the agent. Keep them live
                        # until persistence succeeds; detaching is irreversible.
                        await workflow.wait_condition(
                            lambda: not self.steered.intersection(self.pending_steering) and not self.mail_handlers,
                        )
                        checkpoint = self.checkpoint(prepared, agent_run, node)
                        if deployment_handoff:
                            checkpoint.deployment_handoff = self.deployment_handoff
                            checkpoint.allow_history_only = self.history_full(limits)
                        try:
                            if maintenance_generation is not None:
                                saved = await self.preserve_maintenance_workspace(
                                    checkpoint, f"native_node:{boundary}",
                                )
                            else:
                                saved = await workflow.execute_activity(
                                    "moyai_save_history_checkpoint_v1",
                                    checkpoint,
                                    result_type=CheckpointSave, **CONTROL,
                                )
                        except ActivityError as error:
                            if maintenance_generation is not None:
                                raise  # Only cancellation/authority failures escape the waiting loop.
                            if (
                                isinstance(error.cause, ApplicationError)
                                and error.cause.type == "MoyaiHistoryAuthorizationDenied"
                            ):
                                raise
                            workflow.logger.warning(
                                "History checkpoint could not be saved; continuing the live agent.",
                            )
                            saved = CheckpointSave()
                        if saved.reference is not None:
                            checkpoint_ref = saved.reference
                            checkpoint_maintenance = maintenance_generation is not None
                            # Recorded v1 saves lack deployment_allowed. Their
                            # successful reference already passed the v1 gate.
                            checkpoint_release = (
                                checkpoint.deployment_handoff
                                if not checkpoint_maintenance and saved.deployment_allowed is not False else None
                            )
                            self.events.stream.detach_pollers()
                            await workflow.wait_condition(workflow.all_handlers_finished)
                            break
                        # An uncertain receipt or storage outage must not turn
                        # a still-live read/finalization path into a failed turn.
                        self.handing_off = False
                        for steering_id in list(self.pending_steering):
                            await self.steer(steering_id)
                        for message_id in list(self.pending_agent_mail):
                            await self.agent_message(message_id)
                    if (
                        active_workspace and isinstance(node, ModelRequestNode)
                        and not agent_run.pending_messages and agent_run.result is None
                        and agent_run.ctx.deps.workspace.ref is not None
                        and agent_run.ctx.deps.workspace.ref.provider == "modal"
                    ):
                        # Stop admitting guidance into this SDK run while its
                        # graph/files are saved. Later inputs follow the same
                        # continuation protocol as ordinary history rollover.
                        self.handing_off = True
                        await workflow.wait_condition(
                            lambda: not self.steered.intersection(self.pending_steering) and not self.mail_handlers,
                        )
                        saved = await workflow.execute_activity(
                            "moyai_active_workspace_boundary_v1",
                            args=[self.checkpoint(prepared, agent_run, node), False],
                            result_type=CheckpointSave, **ACTIVE_FILES,
                        )
                        if saved.reference is not None:
                            checkpoint_ref = saved.reference
                            self.events.stream.detach_pollers()
                            await workflow.wait_condition(workflow.all_handlers_finished)
                            break
                        self.handing_off = False
                        for steering_id in list(self.pending_steering):
                            await self.steer(steering_id)
                        for message_id in list(self.pending_agent_mail):
                            await self.agent_message(message_id)
                    boundary += 1
                result = agent_run.result
                if result is None and checkpoint_ref is None:
                    raise RuntimeError("The SDK ended without a run result.")
            if checkpoint_ref is not None:
                if keepalive is not None:
                    keepalive.cancel()
                    with suppress(asyncio.CancelledError):
                        await keepalive
                    keepalive = None
                self.events.stream.detach_pollers()
                await workflow.wait_condition(workflow.all_handlers_finished)
                self.continue_checkpoint(checkpoint_ref, checkpoint_release, checkpoint_maintenance)
            assert result is not None
            final_conversation = result.conversation
            final_usage = asdict(result.usage)
            assessment_judgment = None
            if prepared.scope.discovery:
                assert isinstance(result.output, (DotResearch, DotAssessment))
                assessment_judgment, final_conversation = await self.discovery_result(
                    prepared.scope, result.output, final_conversation,
                )
                final_usage = asdict(final_conversation.usage)
            self.finished = True
            await workflow.wait_condition(lambda: workflow.all_handlers_finished())
            waiting = isinstance(result.output, DeferredToolRequests)
            reference = (
                TypeAdapter(WorkspaceRef).dump_python(result.workspace.ref, mode="json")
                if result.workspace.ref else None
            )
            return await self.settle_result(turn_id, CompletedTurn(
                scope=prepared.scope,
                conversation=ConversationTypeAdapter.dump_json(final_conversation).decode(),
                output=(assessment_judgment.model_dump_json() if assessment_judgment is not None else
                        result.output.model_dump_json() if isinstance(result.output, (ResponsibilityDecision, DotDecision, DotJudgment)) else
                        "" if waiting else str(result.output)),
                workspace=reference,
                usage=final_usage,
                deferred=waiting,
                checkpoint_workspace=checkpoint_workspace and not prepared.scope.attention,
            ), checkpoint_workspace)
        except RunCancelled as error:
            self.finished = True
            conversation = ConversationTypeAdapter.dump_json(Conversation(
                messages=error.all_messages(), usage=error.usage,
                conversation_id=prepared.scope.conversation_id if prepared else turn_id,
            )).decode()
            await workflow.execute_activity(
                "moyai_stopped_turn_v1", args=[turn_id, conversation], **CONTROL
            )
            return {"turn_id": turn_id, "status": "stopped"}
        except asyncio.CancelledError as error:
            self.finished = True
            cancelled = RunCancelled.from_cancellation(error)
            conversation = None
            if cancelled is not None and prepared is not None:
                conversation = ConversationTypeAdapter.dump_json(Conversation(
                    messages=cancelled.all_messages(), usage=cancelled.usage,
                    conversation_id=prepared.scope.conversation_id,
                )).decode()
            await asyncio.shield(workflow.execute_activity(
                "moyai_stopped_turn_v1", args=[turn_id, conversation], **CONTROL
            ))
            # Temporal remains the cancellation and recovery authority.
            raise
        except Exception as original_error:
            error = original_error
            if (
                active_workspace and not self.finished and prepared is not None and self.agent_run is not None
                and public_preparation_message(error) is None
                and not self.agent_run.pending_messages
                and self.agent_run.all_messages()
                and is_provider_valid(self.agent_run.all_messages())
                and self.agent_run.ctx.deps.workspace.ref is not None
                and self.agent_run.ctx.deps.workspace.ref.provider == "modal"
            ):
                # Failures in workspace-backed startup/instruction reads can
                # escape before the next graph node. Only a settled graph may
                # cross this path; never invent results for unfinished tools.
                self.handing_off = True
                await workflow.wait_condition(
                    lambda: not self.steered.intersection(self.pending_steering) and not self.mail_handlers,
                )
                interrupted = self.checkpoint(prepared, self.agent_run, ModelRequestNode(ModelRequest(parts=[
                    UserPromptPart("The previous step failed. Inspect the recorded results before continuing."),
                ])))
                recovered = CheckpointSave()
                try:
                    recovered = await workflow.execute_activity(
                        "moyai_active_workspace_boundary_v1", args=[interrupted, True],
                        result_type=CheckpointSave, **ACTIVE_FILES,
                    )
                except ActivityError as recovery_error:
                    if is_cancelled_exception(recovery_error):
                        raise asyncio.CancelledError from recovery_error
                    # Preserve a specific recovery refusal for the public
                    # failure; arbitrary provider details remain private.
                    if public_preparation_message(recovery_error):
                        error = recovery_error
                if recovered.reference is not None:
                    if keepalive is not None:
                        keepalive.cancel()
                        with suppress(asyncio.CancelledError):
                            await keepalive
                        keepalive = None
                    self.events.stream.detach_pollers()
                    await workflow.wait_condition(workflow.all_handlers_finished)
                    self.continue_checkpoint(recovered.reference)
            self.finished = True
            message = (
                "The conversation's computer is no longer available. "
                "Your saved answers and downloads are preserved."
            ) if isinstance(error, WorkspaceUnavailableError) else (
                "The agent could not complete this turn. "
                "Inspect the saved activity before repeating a possibly completed action."
            )
            if (prepared is None or preserve_maintenance) and workflow.patched("moyai-public-preparation-errors-v1"):
                message = public_preparation_message(error) or message
            if prepared is not None and workflow.patched("moyai-failure-workspace-checkpoint-v1"):
                # Capture before failure settlement clears active ownership. A
                # capture failure must never prevent the original error settling.
                with suppress(ActivityError):
                    await workflow.execute_activity(
                        "moyai_preserve_failed_workspace_v1", turn_id,
                        start_to_close_timeout=timedelta(
                            minutes=17 if prepared.workspace and prepared.workspace.get("provider") in {"lambda", "kubernetes"} else 3,
                        ),
                        retry_policy=RetryPolicy(maximum_attempts=1),
                    )
            await workflow.execute_activity(
                "moyai_fail_turn_v1",
                args=[turn_id, message, capture_failure(error)] if workflow.patched(FAILURE_VERSION)
                else [turn_id, message],
                **CONTROL,
            )
            if isinstance(error, ApplicationError):
                raise error
            raise ApplicationError(
                "The agent turn failed; inspect its recorded activity before retrying.",
                type=type(error).__name__, non_retryable=True,
            ) from original_error
        finally:
            if prepared is not None and prepared.execution == "lambda_guest":
                # Even an ambiguous launch is revoked by trusted turn identity.
                try:
                    await asyncio.shield(workflow.execute_activity(
                        release_guest, prepared.scope, **CONTROL,
                    ))
                except ActivityError:
                    workflow.logger.exception("Guest cleanup could not finish; its credentials have a bounded lifetime.")
            # Keep maintenance running through answer/checkpoint settlement,
            # including deferred answers, but never beyond this execution.
            if keepalive is not None:
                keepalive.cancel()
                with suppress(asyncio.CancelledError):
                    await keepalive

    async def run_guest(self, prepared: PreparedTurn) -> CompletedTurn:
        # Keep the agent graph off the coordinator. All VM/credential I/O is
        # activity-owned; timers do not occupy an activity slot between polls.
        started = await workflow.execute_activity(
            launch_guest, prepared,
            **PREPARE,
        )
        admitted = replace(prepared.scope, guest=started)
        recover = workflow.patched("moyai-guest-replacement-v1")
        refresh_at = workflow.now() + timedelta(minutes=3)
        probe_at = workflow.now() + timedelta(minutes=1)
        delay = 1
        while True:
            probe = workflow.now() >= probe_at
            if probe:
                probe_at = workflow.now() + timedelta(minutes=1)
            renew = workflow.now() >= refresh_at
            if recover:
                observed = await workflow.execute_activity(observe_guest, args=[admitted, probe, renew], **PREPARE)
                admitted = replace(admitted, guest=observed.binding)
                completed = observed.completed
            else:
                completed = await workflow.execute_activity(guest_result, args=[admitted, probe], **CONTROL)
                renew = workflow.now() >= refresh_at
            if completed is not None:
                return completed
            if renew:
                if not recover:
                    renewed = await workflow.execute_activity(launch_guest, prepared, **CONTROL)
                    if renewed != started:
                        raise ApplicationError("Guest changed during credential renewal.", non_retryable=True)
                refresh_at = workflow.now() + timedelta(minutes=3)
            await workflow.sleep(delay)
            delay = min(10, delay * 2)

    async def run_harness(self, prepared: PreparedTurn, checkpoint_workspace: bool) -> dict:
        completed = await workflow.execute_activity(
            "moyai_harness_turn_v1", prepared, result_type=CompletedTurn,
            start_to_close_timeout=timedelta(hours=24), heartbeat_timeout=timedelta(seconds=30),
            # A retry would send the same prompt into the CLI's saved conversation again.
            retry_policy=RetryPolicy(maximum_attempts=1),
        )
        self.finished = True
        await self.events.close()
        completed.checkpoint_workspace = checkpoint_workspace
        return await self.settle_result(prepared.scope.turn_id, completed, checkpoint_workspace)

    async def settle_result(self, turn_id: str, completed: CompletedTurn, checkpoint_workspace: bool) -> dict:
        reference = completed.workspace
        accepted = await workflow.execute_activity("moyai_save_answer_v1", completed, result_type=bool, **CONTROL)
        if not accepted:
            await workflow.execute_activity(
                "moyai_stopped_turn_v1",
                args=[turn_id, completed.conversation],
                **CONTROL,
            )
            return {"turn_id": turn_id, "status": "stopped"}
        if not completed.deferred or checkpoint_workspace:
            try:
                await workflow.execute_activity(
                    "moyai_save_computer_v1", args=[turn_id, reference],
                    start_to_close_timeout=timedelta(
                        minutes=17 if reference and reference.get("provider") in {"lambda", "kubernetes"} else 3,
                    ),
                    retry_policy=RetryPolicy(maximum_attempts=1),
                )
            except ActivityError:
                # Worker loss/timeouts bypass the activity's own error handler.
                # The answer is already committed; only snapshot settlement failed.
                await workflow.execute_activity(
                    "moyai_settle_answer_v1", turn_id, **CONTROL,
                )
        return {"turn_id": turn_id, "status": "waiting" if completed.deferred else "completed"}

    @staticmethod
    def history_full(limits: HistoryLimits) -> bool:
        info = workflow.info()
        return (
            info.is_continue_as_new_suggested()
            or info.get_current_history_size() >= limits.max_bytes
            or info.get_current_history_length() >= limits.max_events
        )

    def continue_checkpoint(
        self, reference: str, release: DeploymentHandoff | None = None, maintenance: bool = False,
    ) -> None:
        workflow.continue_as_new(
            args=[
                self.turn_id, HistoryHandoff(
                    checkpoint=reference, stream_state=self.events.stream.get_state(),
                    steered=sorted(self.steered), pending_steering=list(self.pending_steering),
                    pending_agent_mail=list(self.pending_agent_mail),
                    deployment_handoff=release or self.previous_deployment_handoff,
                    # Signals received during capture remain pending; a restore
                    # does not implicitly authorize a deployment version change.
                    pending_deployment_handoff=self.deployment_handoff if self.deployment_handoff != release else None,
                    maintenance_workspace=maintenance,
                ),
            ],
            initial_versioning_behavior=(
                workflow.ContinueAsNewVersioningBehavior.USE_RAMPING_VERSION if release is not None else None
            ),
        )

    @staticmethod
    def checkpoint(
        prepared: PreparedTurn, run: AgentRun[RunScope, str | DeferredToolRequests | ResponsibilityDecision | DotDecision | DotResearch | DotAssessment],
        node: ModelRequestNode[RunScope, str | DeferredToolRequests | ResponsibilityDecision | DotDecision | DotResearch | DotAssessment],
    ) -> AgentCheckpoint:
        # The next request holds the normalized results of the settled batch;
        # it has not been appended to all_messages() yet.
        messages = [*run.all_messages(), node.request]
        if prepared.scope.agent_messages:
            # The SDK can emit the final-drain event just before this graph
            # boundary. Its message is already in this snapshot even if the
            # event consumer has not yet acknowledged it.
            _, completed = receipts(messages)
            prepared = replace(prepared, scope=replace(
                prepared.scope, background_agents=[
                    child for child in prepared.scope.background_agents if child not in completed
                ],
            ))
        manager = run.ctx.deps.tool_manager
        retries = {
            name: count for name, count in (manager.ctx.retries if manager.ctx else {}).items()
            if name not in manager.succeeded_tools
        }
        for name in manager.failed_tools:
            retries[name] = (manager.ctx.retries.get(name, 0) if manager.ctx else 0) + 1
        workspace = run.ctx.deps.workspace
        reference = workspace.ref if workspace is not None else None
        return AgentCheckpoint(
            prepared=replace(prepared, prompt="", images=[], conversation=None, deferred_results=None),
            conversation=ConversationTypeAdapter.dump_json(Conversation(
                messages=messages, usage=run.usage, conversation_id=run.conversation_id,
            )).decode(),
            workspace=(
                TypeAdapter(WorkspaceRef).dump_python(reference, mode="json") if reference else None
            ),
            run_step=run.ctx.state.run_step,
            output_retries_used=run.ctx.state.output_retries_used,
            tool_retries=retries,
        )


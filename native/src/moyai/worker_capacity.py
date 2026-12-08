"""Versioned activity routing through Temporal's public interceptor API."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable, Mapping, Sequence
from contextlib import AsyncExitStack
from dataclasses import replace
from datetime import timedelta
from types import TracebackType
from typing import Literal, Self

import anyio
from temporalio import workflow
from temporalio.common import RetryPolicy
from temporalio.worker import (
    Interceptor,
    StartActivityInput,
    Worker,
    WorkerConfig,
    WorkflowInboundInterceptor,
    WorkflowInterceptorClassInput,
    WorkflowOutboundInterceptor,
)

ROUTING_VERSION = "moyai-activity-capacity-isolation-v1"
CHAT_CONTROL_ROUTING_VERSION = "moyai-chat-control-capacity-v2"
CHAT_CONTROL_OPERATIONS = (
    "__capability__moyai_private_instructions__load",
    "__capability__moyai_dot_instructions__load",
    "__capability__moyai_commentary__save",
    "__toolset__planning__call_tool",
)
PREPARATION_CONTROL_ROUTING_VERSION = "moyai-preparation-control-capacity-v1"
PREPARATION_CONTROL_OPERATIONS = (
    "__capability__moyai_dot_controls__available",
    "__capability__moyai_bot_instructions__load",
)
DOT_CONTROL_ROUTING_VERSION = "moyai-dot-control-capacity-v1"
DOT_CONTROL_OPERATIONS = (
    "__capability__moyai_dot_controls__available",
    "__toolset__moyai_dot_controls__call_tool",
)
BOT_INBOX_CONTROL_ROUTING_VERSION = "moyai-bot-inbox-control-capacity-v1"
BOT_INBOX_CONTROL_OPERATIONS = ("__capability__moyai_bot_inbox__available",)
BOT_TEMPLATE_CONTROL_ROUTING_VERSION = "moyai-bot-template-control-capacity-v1"
BOT_TEMPLATE_CONTROL_OPERATIONS = ("__capability__moyai_bot_templates__draft",)
WORKER_SHUTDOWN_VERSION = "moyai-worker-shared-drain-v1"
DELEGATION_RETRY_VERSION = "moyai-delegation-receipt-retries-v1"
WORKER_LOSS_RETRY_VERSION = "moyai-worker-loss-retries-v1"
WORKSPACE_READS = {"ensure", "exists", "list_dir", "read_bytes", "realpath", "stat"}
ActivityPool = Literal["model", "tools", "control"]


async def finish_cleanup[Result](operation: Awaitable[Result]) -> Result:
    """Retain the caller's cancellation, but never abandon owned poller cleanup."""
    task = asyncio.ensure_future(operation)
    cancelled = False
    with anyio.CancelScope(shield=True):
        while not task.done():
            try:
                await asyncio.shield(task)
            except asyncio.CancelledError:
                cancelled = True
    result = task.result()
    if cancelled:
        raise asyncio.CancelledError
    return result


def activity_pool(name: str, args: Sequence[object] = ()) -> ActivityPool:
    if name in {
        "moyai_guest_launch_v1", "moyai_guest_result_v1", "moyai_guest_release_v1", "moyai_guest_observe_v1",
        "moyai_active_workspace_boundary_v1", "moyai_dot_sync_input_v1",
        "moyai_dot_sync_input_v2", "moyai_dot_sync_input_v3", "moyai_dot_sync_input_v4",
    }:
        # Cloud I/O must not occupy the control capacity needed for Stop.
        # The workflow patches introduce these activities on their first use.
        return "tools"
    if name.startswith("agent__"):
        if name.endswith((
            "__model_request", "__model_request_stream",
            "__model_compact_messages", "__model_cancel_suspended_response",
        )):
            return "model"
        if name.endswith((
            "__event_stream_handler", "__get_tools", "__get_instructions", "__validate_args",
            # Introduced with its own capability patch; no old routing exists.
            "__capability__moyai_product_automations_v1__monitor_available",
            "__capability__moyai_session_context__render_local",
            *CHAT_CONTROL_OPERATIONS, *DOT_CONTROL_OPERATIONS, *PREPARATION_CONTROL_OPERATIONS,
            *BOT_INBOX_CONTROL_OPERATIONS, *BOT_TEMPLATE_CONTROL_OPERATIONS,
        )) or any(
            marker in name for marker in (
                "__capability__step_persistence__", "__capability__moyai_effects__",
                "__capability__moyai_authority__", "__capability__planning__",
                "__capability__moyai_interactive_delegation__",
                "__capability__memory__load_snapshot",
            )
        ):
            return "control"
        return "tools"
    if (
        name == "moyai_save_computer_v1" and len(args) > 1
        and isinstance(args[1], Mapping) and args[1].get("provider") == "modal"
    ):
        return "tools"
    return "control"


def repeats_after_worker_loss(name: str, args: Sequence[object] = ()) -> bool:
    """Turn operations another worker may run again: reads, and local writes keyed to one identity."""
    if not name.startswith("agent__moyai__"):
        return False
    if name.endswith("__capability__workspace__call"):
        return getattr(getattr(args[0] if args else None, "call", None), "method", None) in WORKSPACE_READS
    return activity_pool(name) == "control" and not name.endswith((
        "__call_tool", "__moyai_interactive_delegation__start", "__moyai_interactive_delegation__send_message",
    ))


class CapacityOutbound(WorkflowOutboundInterceptor):
    def __init__(self, next: WorkflowOutboundInterceptor):
        super().__init__(next)
        self.model_started = False

    def start_activity(self, input: StartActivityInput) -> workflow.ActivityHandle[object]:
        queue = workflow.info().task_queue
        pool = activity_pool(input.activity, input.args)
        if pool == "model":
            self.model_started = True
        elif not self.model_started and input.activity.endswith("__capability__workspace__call"):
            # The SDK uses one activity type for both startup workspace
            # validation/catalog reads and later commands. Before the first
            # model request these are preparation, not model-selected tools.
            # This state belongs to one workflow and is rebuilt during replay.
            pool = "control"
        # Old histories keep their exact queue. Explicit SDK/tool routing also
        # remains authoritative. New histories record this decision in Temporal.
        if input.task_queue in (None, queue) and workflow.patched(ROUTING_VERSION):
            if (
                input.activity.endswith(CHAT_CONTROL_OPERATIONS)
                and not workflow.patched(CHAT_CONTROL_ROUTING_VERSION)
            ):
                # Existing split histories used tool capacity for these local
                # database operations. Preserve their recorded queue on replay.
                pool = "tools"
            if input.activity.endswith((*PREPARATION_CONTROL_OPERATIONS, *DOT_CONTROL_OPERATIONS)):
                # Both branches shipped a patch for Dot availability. Preserve
                # the control queue when either recorded decision exists; older
                # split histories with neither marker retain their tool queue.
                preparation = input.activity.endswith(PREPARATION_CONTROL_OPERATIONS) and workflow.patched(
                    PREPARATION_CONTROL_ROUTING_VERSION,
                )
                dot = input.activity.endswith(DOT_CONTROL_OPERATIONS) and workflow.patched(DOT_CONTROL_ROUTING_VERSION)
                pool = "control" if preparation or dot else "tools"
            if input.activity.endswith(BOT_INBOX_CONTROL_OPERATIONS):
                # Tool availability is local admission work, needed even by
                # ordinary chats. Retain the tool queue in prior inbox histories.
                pool = "control" if workflow.patched(BOT_INBOX_CONTROL_ROUTING_VERSION) else "tools"
            if input.activity.endswith(BOT_TEMPLATE_CONTROL_OPERATIONS):
                # Every chat reads its local draft scope before a model call.
                # Preserve the original tool queue for recorded histories.
                pool = "control" if workflow.patched(BOT_TEMPLATE_CONTROL_ROUTING_VERSION) else "tools"
            input = replace(input, task_queue=f"{queue}-{pool}")
        if (
            input.activity in {
                "agent__moyai__capability__moyai_interactive_delegation__start",
                "agent__moyai__capability__moyai_interactive_delegation__send_message",
            }
            and workflow.patched(DELEGATION_RETRY_VERSION)
        ):
            # Only these native database commands have immutable admission
            # receipts. Never inherit this policy into model or external writes.
            input = replace(input, retry_policy=RetryPolicy(
                maximum_attempts=3, initial_interval=timedelta(seconds=1),
            ))
        if repeats_after_worker_loss(input.activity, input.args) and workflow.patched(WORKER_LOSS_RETRY_VERSION):
            input = replace(input, retry_policy=replace(input.retry_policy or RetryPolicy(), maximum_attempts=3))
        return self.next.start_activity(input)


class CapacityInbound(WorkflowInboundInterceptor):
    def init(self, outbound: WorkflowOutboundInterceptor) -> None:
        self.next.init(CapacityOutbound(outbound))


class ActivityCapacity(Interceptor):
    def workflow_interceptor_class(
        self, input: WorkflowInterceptorClassInput,
    ) -> type[WorkflowInboundInterceptor]:
        return CapacityInbound


class WorkerPools:
    """One process owner, with independently bounded Temporal activity pools."""

    def __init__(
        self, workers: tuple[Worker, ...], *, register: Callable[[], Awaitable[None]] | None = None,
    ):
        self.workers = workers
        self.register = register
        self.stack: AsyncExitStack | None = None

    @property
    def is_running(self) -> bool:
        return all(worker.is_running for worker in self.workers)

    def config(self) -> WorkerConfig:
        return self.workers[0].config()

    async def __aenter__(self) -> Self:
        stack = AsyncExitStack()
        entered: list[Worker] = []
        try:
            if self.register is not None:
                await self.register()
            for worker in self.workers:
                await stack.enter_async_context(worker)
                entered.append(worker)
        except BaseException:
            try:
                await finish_cleanup(self._shutdown_workers(entered))
            finally:
                await finish_cleanup(stack.aclose())
            raise
        self.stack = stack
        return self

    async def __aexit__(
        self, exc_type: type[BaseException] | None,
        exc: BaseException | None, traceback: TracebackType | None,
    ) -> bool | None:
        assert self.stack is not None
        try:
            await finish_cleanup(self._shutdown())
        finally:
            result = await finish_cleanup(self.stack.__aexit__(exc_type, exc, traceback))
        return result

    async def run(self) -> None:
        async with self:
            await asyncio.Future[None]()

    async def shutdown(self) -> None:
        await finish_cleanup(self._shutdown())

    async def _shutdown(self) -> None:
        workers = self.workers if self.stack is not None else tuple(
            worker for worker in self.workers if worker.is_running
        )
        await self._shutdown_workers(workers)

    @staticmethod
    async def _shutdown_workers(workers: Sequence[Worker]) -> None:
        # Every poller starts the same bounded grace window together. During
        # rolling replacement, the ready candidate owns new workflow/control
        # polling while these activities finish on their original worker.
        results = await asyncio.gather(
            *(worker.shutdown() for worker in workers),
            return_exceptions=True,
        )
        for result in results:
            if isinstance(result, BaseException):
                raise result

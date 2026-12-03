"""Native Temporal worker and idempotent application-to-workflow dispatch."""

from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass, field
from datetime import timedelta

from pydantic_ai.durable_exec.temporal import AgentPlugin
from temporalio.client import WorkflowExecutionStatus
from temporalio.common import VersioningBehavior, WorkerDeploymentVersion, WorkflowIDReusePolicy
from temporalio.exceptions import WorkflowAlreadyStartedError
from temporalio.service import RPCError, RPCStatusCode
from temporalio.worker import (
    Interceptor,
    Worker,
    WorkerDeploymentConfig,
)

from .activities import ACTIVITIES
from .agent_messages import MailDispatch, dispatch_mail
from .bot_configuration_dispatch import BotConfigurationDispatch
from .bot_coordinator_events import BotCoordinatorEvents, CoordinatorEventDispatch
from .bot_promise_workflow import BotPromiseWorkflow, dispatch_promises, promise_step
from .dispatch_wakeups import DispatchWakeups
from .execution import ExecutionAuthority
from .models import Turn
from .preferences.settings_runtime import SETTINGS_ACTIVITIES, SETTINGS_WORKFLOWS, settings_worker_identity
from .product_drain import ProductDrainError, drain_checkpoint
from .responsibility_dispatch import ResponsibilityDispatch, dispatch_responsibilities
from .responsibility_workflow import ResponsibilityWorkflow, responsibility_step
from .runtime import Runtime, configure
from .swarm_runtime import SWARM_ACTIVITIES, SwarmWorkflow, dispatch_missions
from .worker_capacity import ActivityCapacity, WorkerPools
from .workflow import TurnWorkflow

logger = logging.getLogger(__name__)


def make_worker(runtime: Runtime) -> WorkerPools:
    if runtime.client is None:
        raise RuntimeError("Connect to Temporal before creating the worker.")
    configure(runtime)
    TurnWorkflow.__pydantic_ai_agents__ = [
        runtime.agent, runtime.responsibility_agent, runtime.attention_agent,
        runtime.discovery_agent, runtime.dot_judgment_agent, runtime.dot_context_agent,
    ]
    product_workflows = []
    product_activities = []
    if runtime.product_automations is not None:
        from .automations.product_automations import (
            PRODUCT_AUTOMATION_ACTIVITIES,
            PRODUCT_AUTOMATION_WORKFLOWS,
        )
        product_workflows.extend(PRODUCT_AUTOMATION_WORKFLOWS)
        product_activities.extend(PRODUCT_AUTOMATION_ACTIVITIES)
    interceptors: list[Interceptor] = [ExecutionAuthority(runtime.database), ActivityCapacity()]
    agent_plugins = [AgentPlugin(agent) for agent in (
        runtime.agent, runtime.responsibility_agent, runtime.attention_agent,
        runtime.discovery_agent, runtime.dot_judgment_agent, runtime.dot_context_agent,
    )]
    identity = settings_worker_identity()
    review = getattr(runtime, "product_memory_review", None)
    if review is not None:
        from .product_memory_review import (
            MEMORY_REVIEW_ACTIVITIES,
            MEMORY_REVIEW_WORKFLOWS,
            MemoryReviewWorkflow,
            ReviewAuthority,
        )
        MemoryReviewWorkflow.__pydantic_ai_agents__ = [review.agent]
        product_workflows.extend(MEMORY_REVIEW_WORKFLOWS)
        product_activities.extend(MEMORY_REVIEW_ACTIVITIES)
        interceptors.append(ReviewAuthority(review))
        agent_plugins.append(AgentPlugin(review.agent))
        identity += "-memory-review-v1-"
    learning = getattr(runtime, "product_skill_learning", None)
    if learning is not None:
        from .product_memory_review import ReviewAuthority
        from .product_skill_learning import AGENT_NAME as LEARNING_AGENT
        from .product_skill_learning import WORKER_MARKER
        from .skill_learning_workflow import (
            SKILL_LEARNING_ACTIVITIES,
            SKILL_LEARNING_WORKFLOWS,
            SkillLearningWorkflow,
        )
        SkillLearningWorkflow.__pydantic_ai_agents__ = [learning.agent]
        product_workflows.extend(SKILL_LEARNING_WORKFLOWS)
        product_activities.extend(SKILL_LEARNING_ACTIVITIES)
        interceptors.append(ReviewAuthority(learning, LEARNING_AGENT))
        agent_plugins.append(AgentPlugin(learning.agent))
        identity += WORKER_MARKER
    drain = getattr(runtime, "product_drain", None)
    activities = [*ACTIVITIES, drain_checkpoint, responsibility_step, promise_step, *SETTINGS_ACTIVITIES, *product_activities, *SWARM_ACTIVITIES]
    activity_pools = ("control", "model", "tools")
    # WorkerPools starts all poller shutdowns concurrently, so each active
    # operation gets the shared process budget without multiplying that budget.
    shutdown_timeout = timedelta(seconds=runtime.settings.worker_shutdown_seconds)
    deployment = (
        WorkerDeploymentConfig(
            version=WorkerDeploymentVersion(
                deployment_name=runtime.settings.worker_deployment,
                build_id=runtime.settings.worker_build_id,
            ),
            use_worker_versioning=True,
            default_versioning_behavior=VersioningBehavior.PINNED,
        )
        if runtime.settings.worker_deployment else None
    )
    legacy = Worker(
        runtime.client,
        identity=identity,
        task_queue=runtime.settings.temporal_queue,
        workflows=[TurnWorkflow, SwarmWorkflow, ResponsibilityWorkflow, BotPromiseWorkflow, *SETTINGS_WORKFLOWS, *product_workflows],
        activities=activities,
        interceptors=interceptors,
        max_concurrent_activities=runtime.settings.temporal_worker_activities,
        max_cached_workflows=runtime.settings.temporal_workflow_cache_size,
        graceful_shutdown_timeout=shutdown_timeout,
        deployment_config=deployment,
    )
    pools = tuple(Worker(
        runtime.client, identity=identity,
        task_queue=f"{runtime.settings.temporal_queue}-{pool}",
        activities=activities, plugins=agent_plugins, interceptors=interceptors,
        max_concurrent_activities=runtime.settings.temporal_worker_activities,
        max_cached_workflows=runtime.settings.temporal_workflow_cache_size,
        graceful_shutdown_timeout=shutdown_timeout,
        deployment_config=deployment,
    ) for pool in activity_pools)
    # All pollers belong to the same canonical process owner. Register once,
    # before any poller can execute; retirement still follows owner disappearance.
    return WorkerPools((legacy, *pools), register=drain.register_worker if drain is not None else None)


@dataclass
class DispatchState:
    starting_after: tuple[str, str] | None = None
    starting_through: tuple[str, str] | None = None
    backlog: bool = False
    mail: MailDispatch = field(default_factory=MailDispatch)
    bot_events: CoordinatorEventDispatch = field(default_factory=CoordinatorEventDispatch)
    bot_configuration: BotConfigurationDispatch = field(default_factory=BotConfigurationDispatch)
    responsibilities: ResponsibilityDispatch = field(default_factory=ResponsibilityDispatch)


async def dispatch_once(runtime: Runtime, state: DispatchState | None = None) -> int:
    state = state if state is not None else DispatchState()
    state.backlog = False
    client = await runtime.connect()
    drain = getattr(runtime, "product_drain", None)
    if drain is not None:
        if getattr(runtime.database, "product_drain", None) is not drain:
            raise ProductDrainError("Maintenance admission is not bound to this runtime.")
        await drain.notify(runtime)
    batch_size = runtime.settings.temporal_dispatch_batch_size
    try:
        async with asyncio.timeout(2):
            await runtime.database.goals.reconcile()
    except asyncio.CancelledError:
        raise
    except Exception:
        logger.warning("Goal continuation remains pending.", exc_info=True)
    if state.starting_through is None:
        # Freeze each scan round before claiming more work. Later arrivals
        # cannot extend it indefinitely and starve retries near the beginning.
        state.starting_through = await runtime.database.dispatch_boundary()
    claimed = await runtime.database.claim_batch(batch_size)
    starting = await runtime.database.starting_turns(
        limit=batch_size, after=state.starting_after, through=state.starting_through,
    )
    slots = asyncio.Semaphore(runtime.settings.temporal_dispatch_concurrency)

    async def start(turn: Turn) -> bool:
        async with slots:
            try:
                async with asyncio.timeout(10):
                    await client.start_workflow(
                        TurnWorkflow.run, turn.id, id=turn.workflow_id,
                        task_queue=runtime.settings.temporal_queue,
                        id_reuse_policy=WorkflowIDReusePolicy.REJECT_DUPLICATE,
                    )
            except WorkflowAlreadyStartedError:
                # The deterministic ID also reconciles a lost acknowledgment.
                pass
            except (RPCError, TimeoutError):
                logger.warning("Temporal did not acknowledge dispatch; the saved request will be reconciled.")
                return False
            return True

    results = await asyncio.gather(*(start(turn) for turn in starting))
    dispatched = sum(results)
    full_page = len(starting) == batch_size
    later = (
        bool(await runtime.database.starting_turns(limit=1, after=state.starting_through))
        if not full_page and state.starting_through is not None else False
    )
    selected = {turn.id for turn in starting}
    newly_claimed_outside_page = any(turn.id not in selected for turn in claimed)
    if full_page:
        state.starting_after = starting[-1].created_at, starting[-1].id
    else:
        state.starting_after = state.starting_through = None
    state.backlog = all(results) and (
        len(claimed) == batch_size or full_page or later or newly_claimed_outside_page
    )
    for turn, parent in await runtime.database.pending_steering():
        if parent.status not in {"starting", "running"}:
            if turn.status == "steering":
                await runtime.database.steering_receipt(turn.id, None)
            else:
                await runtime.database.steering_uncertain(turn.id)
            continue
        # Persist intent before the RPC. If its acknowledgment is lost and the
        # parent closes, absence of an enqueue receipt is not permission to rerun.
        await runtime.database.signal_attempted(turn.id)
        try:
            await client.get_workflow_handle(parent.workflow_id).signal(TurnWorkflow.steer, turn.id)
        except RPCError:
            continue
    for turn in await runtime.database.pending_stops():
        handle = client.get_workflow_handle(turn.workflow_id)
        try:
            description = await handle.describe()
            if description.status == WorkflowExecutionStatus.RUNNING:
                await handle.cancel()
            else:
                await runtime.database.stopped(turn.id)
        except RPCError as error:
            if error.status == RPCStatusCode.NOT_FOUND:
                # A Stop admitted before workflow creation never needs to start the run.
                await runtime.database.stopped(turn.id)
    try:
        async with asyncio.timeout(3):
            await dispatch_mail(runtime, state.mail)
    except asyncio.CancelledError:
        raise
    except Exception:
        logger.warning("Agent message delivery remains pending.", exc_info=True)
    try:
        async with asyncio.timeout(3):
            await BotCoordinatorEvents(runtime.database).dispatch(state.bot_events)
    except asyncio.CancelledError:
        raise
    except Exception:
        logger.warning("Bot child input admission remains pending.", exc_info=True)
    try:
        async with asyncio.timeout(3):
            await state.bot_configuration.dispatch(runtime.database)
    except asyncio.CancelledError:
        raise
    except Exception:
        logger.warning("Bot configuration admission remains pending.", exc_info=True)
    try:
        async with asyncio.timeout(3):
            await dispatch_missions(runtime)
    except asyncio.CancelledError:
        raise
    except Exception:
        logger.warning("Swarm coordination dispatch remains pending.", exc_info=True)
    try:
        async with asyncio.timeout(2):
            await dispatch_responsibilities(runtime, state.responsibilities)
    except asyncio.CancelledError:
        raise
    except Exception:
        logger.warning("Responsibility wake delivery remains pending.", exc_info=True)
    if runtime.product_automations is not None:
        try:
            # Keep automation RPC outages from delaying manual input/Stop.
            # The persisted pending intent and deterministic workflow ID make
            # another dispatcher pass safe after an unacknowledged RPC.
            async with asyncio.timeout(2):
                await runtime.product_automations.dispatch_pending(limit=5)
        except TimeoutError:
            logger.warning("Automation synchronization remains pending.")
    try:
        async with asyncio.timeout(2):
            await dispatch_promises(runtime)
    except asyncio.CancelledError:
        raise
    except Exception:
        logger.warning("Promise synchronization remains pending.", exc_info=True)
    review = getattr(runtime, "product_memory_review", None)
    if review is not None:
        try:
            # Dispatch only durable intent. Temporal owns review execution and
            # deduplicates the workflow if an acknowledgment is lost.
            async with asyncio.timeout(2):
                await review.dispatch_pending(runtime, limit=5)
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001 - background review cannot fail manual dispatch
            logger.warning("Memory-review synchronization remains pending.")
    learning = getattr(runtime, "product_skill_learning", None)
    if learning is not None:
        try:
            async with asyncio.timeout(3):
                await learning.dispatch_pending(runtime, limit=5)
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001 - learning cannot delay ordinary dispatch
            logger.warning("Skill-learning synchronization remains pending.")
    return dispatched


async def dispatcher(
    runtime: Runtime, *, wakeups: DispatchWakeups | None = None, stop: asyncio.Event | None = None,
) -> None:
    state = DispatchState()
    question_cursor = 0
    slack = getattr(runtime, "product_slack", None)
    # Answer settlement already commits a dispatch hint. Fan it out on the
    # coordinator's existing listener; Slack retains its own durable scan/event.
    async with (
        wakeups or DispatchWakeups(
            runtime.settings, observers=(slack.delivery_wakeup,) if slack is not None else (),
        ) as listener,
    ):
        while stop is None or not stop.is_set():
            # Clear before reading durable rows, so a commit during/after the
            # scan cannot be lost between deciding to wait and actually waiting.
            listener.event.clear()
            try:
                from .questions import expire_optional_questions
                question_cursor = await expire_optional_questions(runtime.database, after=question_cursor)
                await dispatch_once(runtime, state)
            except asyncio.CancelledError:
                raise
            except Exception:
                state.backlog = False
                logger.exception("Dispatch is temporarily unavailable; saved inputs remain queued.")
            if state.backlog:
                await asyncio.sleep(0)  # Yield to HTTP/owner monitoring, without a polling delay.
            else:
                await listener.wait()


async def reconcile_workflows(runtime: Runtime, *, stop: asyncio.Event | None = None) -> None:
    """Reflect terminal Temporal outcomes after an app write/ack failed.

    This never resumes a snapshot or starts an agent; Temporal stays the sole
    execution authority. It only settles stale application status records.
    """
    from .background_stop import pause
    from .bot_deletion import BotDeletionService

    deletion = BotDeletionService(runtime)
    while stop is None or not stop.is_set():
        try:
            client = await runtime.connect()
            for turn in await runtime.database.unsettled_turns():
                try:
                    description = await client.get_workflow_handle(turn.workflow_id).describe()
                except RPCError:
                    continue
                if description.status == WorkflowExecutionStatus.CANCELED:
                    await runtime.database.stopped(turn.id)
                elif description.status in {
                    WorkflowExecutionStatus.FAILED, WorkflowExecutionStatus.TIMED_OUT,
                    WorkflowExecutionStatus.TERMINATED, WorkflowExecutionStatus.COMPLETED,
                }:
                    await runtime.database.fail(
                        turn.id,
                        "Execution ended before the application could confirm settlement. "
                        "Inspect the saved activity before repeating an action.",
                        only_unsettled=True,
                    )
            await deletion.reconcile()
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("Execution status reconciliation is temporarily unavailable.")
        await pause(5, stop)


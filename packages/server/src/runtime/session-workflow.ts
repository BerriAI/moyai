import {
  ActivityFailure, ApplicationFailure, CancellationScope, CancelledFailure, TimeoutFailure, allHandlersFinished, condition, continueAsNew,
  defineSignal, isCancellation, patched, proxyActivities, setHandler, workflowInfo,
} from "@temporalio/workflow"
import type { SessionCommand } from "../db/store.js"
import { MAX_TURN_DURATION_MS } from "./turn-limits.js"

interface SessionActivities {
  executeTurn(command: SessionCommand): Promise<void>
  triggerAutomation(id: string, revision: string, occurrence: string, scheduledAt: Date): Promise<void>
  failDisconnectedTurn(command: SessionCommand, workerId: string): Promise<void>
  failInterruptedTurn(command: SessionCommand, timedOut: boolean): Promise<void>
  deliverControl(command: SessionCommand): Promise<boolean | void>
}

const turnTimeouts = {
  // Runner relay credentials are minted per admission; RUN_CREDENTIAL_TTL_MS must cover this window.
  startToCloseTimeout: MAX_TURN_DURATION_MS,
  heartbeatTimeout: "15 seconds",
} as const
const { executeTurn } = proxyActivities<SessionActivities>({
  ...turnTimeouts,
  retry: { maximumInterval: "30 seconds", nonRetryableErrorTypes: ["RunnerDisconnected"] },
})
const { executeTurn: reattachTurn } = proxyActivities<SessionActivities>({
  ...turnTimeouts,
  retry: { maximumAttempts: 3, nonRetryableErrorTypes: ["SessionActivityInterrupted"] },
})
const { deliverControl, failDisconnectedTurn, failInterruptedTurn, triggerAutomation } = proxyActivities<SessionActivities>({
  startToCloseTimeout: "2 minutes",
  retry: { maximumInterval: "10 seconds" },
})

export const sessionCommand = defineSignal<[SessionCommand, string?]>("sessionCommand")

function disconnectedWorker(error: unknown): string | undefined {
  if (!(error instanceof ActivityFailure) || !(error.cause instanceof ApplicationFailure)) return
  if (error.cause.type === "RunnerDisconnected") return error.cause.details?.[0] as string
}

async function executeOrReattach(command: SessionCommand) {
  // Start a fresh retry policy only after losing a submitted turn's stream.
  // Checkpoint waits and earlier worker restarts belong to the first activity.
  for (;;) {
    try {
      return await executeTurn(command)
    } catch (error) {
      if (!disconnectedWorker(error)) throw error
    }
    try {
      return await reattachTurn(command)
    } catch (error) {
      const workerId = disconnectedWorker(error)
      if (workerId) return failDisconnectedTurn(command, workerId)
      if (isCancellation(error) || !(error instanceof ActivityFailure)) throw error
      // A worker interruption returns to the normal retry policy.
    }
  }
}

async function runTurn(command: SessionCommand, scope: CancellationScope, stopped: () => boolean) {
  try {
    await scope.run(() => executeOrReattach(command))
  } catch (error) {
    const workflowCancelled = CancellationScope.current().consideredCancelled
    if (!workflowCancelled && stopped() && isCancellation(error)) return
    const cause = error instanceof ActivityFailure ? error.cause : error
    const timedOut = cause instanceof TimeoutFailure || (cause instanceof CancelledFailure && cause.message === "TIMED_OUT")
    if (!(timedOut || isCancellation(error)) || !patched("finalize-interrupted-turn")) throw error
    await CancellationScope.nonCancellable(() => failInterruptedTurn(command, timedOut))
    if (workflowCancelled) throw error
  }
}

// One workflow per session. The agent may be waiting on a permission while the
// turn activity is in flight, so control signals must bypass the turn queue.
export async function sessionWorkflow(queue: SessionCommand[] = [], lastCommandSeq?: string, lastUnsequencedCommandId?: string): Promise<void> {
  let active: { runId: string; scope: CancellationScope; stopped: boolean } | undefined
  setHandler(sessionCommand, async (command, seq) => {
    if (command.sessionId !== workflowInfo().workflowId) return
    if (seq !== undefined) {
      if (lastCommandSeq === undefined || BigInt(seq) > BigInt(lastCommandSeq)) lastCommandSeq = seq
      else if (patched("deduplicate-session-commands")) return
      if (command.id === lastUnsequencedCommandId && patched("deduplicate-unsequenced-session-command")) return
    }
    // Dispatch cannot advance past an unacknowledged command for this session.
    lastUnsequencedCommandId = seq === undefined ? command.id : undefined
    if (command.kind === "turn") queue.push(command)
    else {
      const finalized = await deliverControl(command)
      if (finalized === true && active?.runId === command.runId && patched("cancel-finalized-turn")) {
        active.stopped = true
        active.scope.cancel()
      }
    }
  })
  for (;;) {
    if (workflowInfo().continueAsNewSuggested) {
      await condition(allHandlersFinished)
      if (lastUnsequencedCommandId !== undefined) {
        return continueAsNew<typeof sessionWorkflow>(queue, lastCommandSeq, lastUnsequencedCommandId)
      }
      return lastCommandSeq === undefined
        ? continueAsNew<typeof sessionWorkflow>(queue)
        : continueAsNew<typeof sessionWorkflow>(queue, lastCommandSeq)
    }
    if (!queue.length) {
      await condition(() => queue.length > 0, "1 hour")
      if (!queue.length) {
        await condition(allHandlersFinished)
        if (!queue.length) return
      }
    }
    const command = queue.shift()!
    const turn = { runId: command.runId, scope: new CancellationScope(), stopped: false }
    active = turn
    await runTurn(command, turn.scope, () => turn.stopped)
    active = undefined
  }
}

// Schedules start short admission workflows. The regular session workflow owns
// execution and recovery, so neither prompts nor results enter Temporal history.
export async function scheduledAutomation(id: string, revision: string) {
  const info = workflowInfo()
  const start = info.searchAttributes.TemporalScheduledStartTime?.[0]
  const scheduledAt = start instanceof Date ? start : info.startTime
  await triggerAutomation(id, revision, info.workflowId, scheduledAt)
}

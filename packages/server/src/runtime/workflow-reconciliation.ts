import { type Client, WorkflowContinuedAsNewError, WorkflowNotFoundError } from "@temporalio/client"
import type { DeliveredTurn, PostgresStore } from "../db/store.js"
import type { SessionOrchestrator } from "./lifecycle.js"

const terminal = new Set(["COMPLETED", "FAILED", "CANCELLED", "TERMINATED", "TIMED_OUT"])

type ExecutionState = { successor?: string; closedStatus?: string }

export function startWorkflowReconciliation(
  store: Pick<PostgresStore, "leaseDeliveredTurns" | "advanceDeliveredTurnWorkflow">,
  sessions: Pick<SessionOrchestrator, "failClosedWorkflowTurn">,
  client: Client,
  withDeadline: <T>(fn: () => Promise<T>) => Promise<T>,
) {
  let pending: Promise<void> | undefined
  let stopped = false

  async function executionState(command: DeliveredTurn): Promise<ExecutionState> {
    const state: ExecutionState = {}
    let runId = command.workflowRunId ?? undefined
    for (let i = 0; i < 16; i++) {
      const handle = client.workflow.getHandle(command.sessionId, runId, { followRuns: false })
      try {
        const { status } = await withDeadline(() => handle.describe())
        if (terminal.has(status.name)) state.closedStatus = status.name
        if (status.name !== "CONTINUED_AS_NEW") return state
        await withDeadline(() => handle.result())
        return state
      } catch (error) {
        if (error instanceof WorkflowContinuedAsNewError) {
          runId = error.newExecutionRunId
          state.successor = runId
          continue
        }
        if (!(error instanceof WorkflowNotFoundError)) {
          if (!state.successor) throw error
          console.warn("Commit could not reconcile a Temporal session turn")
        }
        return state
      }
    }
    return state
  }

  async function reconcile() {
    const commands = await store.leaseDeliveredTurns(50)
    const executions = new Map<string, Promise<ExecutionState>>()
    let next = 0
    await Promise.all(Array.from({ length: Math.min(commands.length, 5) }, async () => {
      while (!stopped && next < commands.length) {
        const command = commands[next++]
        const key = JSON.stringify([command.sessionId, command.workflowRunId])
        try {
          let execution = executions.get(key)
          if (!execution) {
            execution = executionState(command)
            executions.set(key, execution)
          }
          const { successor, closedStatus } = await execution
          if (successor && !await store.advanceDeliveredTurnWorkflow(command, successor)) continue
          if (closedStatus) await sessions.failClosedWorkflowTurn(
            successor ? { ...command, workflowRunId: successor } : command, closedStatus,
          )
        } catch {
          console.warn("Commit could not reconcile a Temporal session turn")
        }
      }
    }))
  }

  const timer = setInterval(() => {
    if (!pending) {
      pending = reconcile().catch(() => {
        console.warn("Commit could not scan for closed Temporal session workflows")
      }).finally(() => { pending = undefined })
    }
  }, 5_000)
  timer.unref()
  return async () => {
    stopped = true
    clearInterval(timer)
    await pending
  }
}

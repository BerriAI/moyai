import { type Client, WorkflowContinuedAsNewError, WorkflowNotFoundError } from "@temporalio/client"
import type { DeliveredTurn, PostgresStore } from "../db/store.js"
import type { SessionOrchestrator } from "./lifecycle.js"

const terminal = new Set(["COMPLETED", "FAILED", "CANCELLED", "TERMINATED", "TIMED_OUT"])

export function startWorkflowReconciliation(
  store: PostgresStore,
  sessions: SessionOrchestrator,
  client: Client,
  withDeadline: <T>(fn: () => Promise<T>) => Promise<T>,
) {
  let pending: Promise<void> | undefined
  let stopped = false

  async function closedStatus(command: DeliveredTurn): Promise<string | undefined> {
    let runId = command.workflowRunId ?? undefined
    for (let i = 0; i < 16; i++) {
      const handle = client.workflow.getHandle(command.sessionId, runId, { followRuns: false })
      try {
        const { status } = await withDeadline(() => handle.describe())
        if (terminal.has(status.name)) return status.name
        if (status.name !== "CONTINUED_AS_NEW") return
        await withDeadline(() => handle.result())
        return
      } catch (error) {
        if (error instanceof WorkflowContinuedAsNewError) {
          runId = error.newExecutionRunId
          continue
        }
        if (error instanceof WorkflowNotFoundError && runId) return "no longer available"
        throw error
      }
    }
  }

  async function reconcile() {
    const commands = await store.leaseDeliveredTurns(50)
    const executions = new Map<string, Promise<string | undefined>>()
    let next = 0
    await Promise.all(Array.from({ length: Math.min(commands.length, 5) }, async () => {
      while (!stopped && next < commands.length) {
        const command = commands[next++]
        const key = JSON.stringify([command.sessionId, command.workflowRunId])
        try {
          let execution = executions.get(key)
          if (!execution) {
            execution = closedStatus(command)
            executions.set(key, execution)
          }
          const status = await execution
          if (status) await sessions.failClosedWorkflowTurn(command, status)
        } catch {
          console.warn("Moyai could not reconcile a Temporal session turn")
        }
      }
    }))
  }

  const timer = setInterval(() => {
    if (!pending) {
      pending = reconcile().catch(() => {
        console.warn("Moyai could not scan for closed Temporal session workflows")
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

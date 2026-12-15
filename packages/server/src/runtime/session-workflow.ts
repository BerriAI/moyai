import { allHandlersFinished, condition, continueAsNew, defineSignal, proxyActivities, setHandler, workflowInfo } from "@temporalio/workflow"
import type { SessionCommand } from "../db/store.js"

interface SessionActivities {
  executeTurn(command: SessionCommand): Promise<void>
  triggerAutomation(id: string, revision: string, occurrence: string, scheduledAt: Date): Promise<void>
  deliverControl(command: SessionCommand): Promise<void>
}

const { executeTurn } = proxyActivities<SessionActivities>({
  startToCloseTimeout: "24 hours",
  heartbeatTimeout: "15 seconds",
  retry: { maximumInterval: "30 seconds" },
})
const { deliverControl, triggerAutomation } = proxyActivities<SessionActivities>({
  startToCloseTimeout: "2 minutes",
  retry: { maximumInterval: "10 seconds" },
})

export const sessionCommand = defineSignal<[SessionCommand]>("sessionCommand")

// One workflow per session. The agent may be waiting on a permission while the
// turn activity is in flight, so control signals must bypass the turn queue.
export async function sessionWorkflow(queue: SessionCommand[] = []): Promise<void> {
  setHandler(sessionCommand, async command => {
    if (command.sessionId !== workflowInfo().workflowId) return
    if (command.kind === "turn") queue.push(command)
    else await deliverControl(command)
  })
  for (;;) {
    if (workflowInfo().continueAsNewSuggested) {
      await condition(allHandlersFinished)
      return continueAsNew<typeof sessionWorkflow>(queue)
    }
    if (!queue.length) {
      await condition(() => queue.length > 0, "1 hour")
      if (!queue.length) {
        await condition(allHandlersFinished)
        if (!queue.length) return
      }
    }
    await executeTurn(queue.shift()!)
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

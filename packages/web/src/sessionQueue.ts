import type { Run } from "@commit/shared"
import type { SessionTimeline } from "./components/sessionTimeline"

/** Returns runs queued behind the active turn for a session, in FIFO order. */
export function computeFollowUpRuns(runs: Run[], sessionId: string, observed?: SessionTimeline["runQueueStates"]): Array<{ id: string }> {
  return runs
    .filter(run => {
      if (run.sessionId !== sessionId || run.finishedAt) return false
      const eventState = observed?.get(run.id)
      if (eventState?.sessionId === sessionId) return eventState.state === "queued"
      return run.status === "queued"
    })
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
    .map(r => ({ id: r.id }))
}

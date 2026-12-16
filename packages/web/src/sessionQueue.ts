import type { Run } from "@moyai/shared"

/** Returns runs queued behind the active turn for a session, in FIFO order. */
export function computeFollowUpRuns(runs: Run[], sessionId: string): Array<{ id: string }> {
  return runs
    .filter(r => r.sessionId === sessionId && r.status === "queued" && !r.finishedAt)
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
    .map(r => ({ id: r.id }))
}

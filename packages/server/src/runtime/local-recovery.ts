import { turnSecretsKey, type Store } from "../db/store.js"

/** A new local process keeps the workspace and history, but cannot inherit a running turn or runner port. */
export async function recoverLocalSessions(store: Store): Promise<void> {
  for (const saved of await store.listSessions()) {
    await store.withSession(saved.id, async (tx, session) => {
      const unfinished = await tx.listRuns(session.id, { unfinishedOnly: true })
      const now = new Date().toISOString()
      for (const run of unfinished) {
        await tx.updateRun(run.id, { status: "interrupted", finishedAt: now, error: "Interrupted when local Moyai stopped." })
        await tx.expirePendingApprovals(run.id)
        await tx.updateGatewayGrant(turnSecretsKey(run.id), async () => null)
        await tx.appendEvent(session.id, run.id, "status", { status: "interrupted", message: "Moyai stopped before this turn finished. Send a message to continue." })
      }
      const active = ["allocating", "running", "waiting_approval", "checkpointing"].includes(session.status)
      if (!session.sandboxId && !session.sandboxEndpoint && !active && !unfinished.length) return
      await tx.updateSession(session.id, {
        sandboxId: null, sandboxEndpoint: null, sandboxBootId: null,
        writerEpoch: session.writerEpoch + 1,
        checkpointStartedAt: null, idleCheckpointRetry: null,
        status: active ? "idle" : session.status,
        // nativeSessionId and checkpoint metadata remain intact. A new runner
        // uses the same session directory and the harness's saved conversation.
      })
    })
  }
}

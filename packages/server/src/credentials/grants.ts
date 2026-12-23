import type { Run } from "@moyai/shared"
import type { Store } from "../db/store.js"

export type CredentialGrant = {
  runId: string
  sessionId: string
  userId: string | null
  writerEpoch: number
  sandboxId: string | null
  expires: number
}

export async function activeCredentialGrant(store: Store, grant: CredentialGrant) {
  if (!Number.isFinite(grant.expires) || grant.expires <= Date.now() || !grant.sandboxId) return
  const [run, session] = await Promise.all([store.getRun(grant.runId), store.getSession(grant.sessionId)])
  if (!run || !session || run.finishedAt || !["running", "waiting_approval"].includes(run.status)
    || run.sessionId !== session.id || session.status === "archived"
    || (run.initiatorUserId ?? null) !== grant.userId || run.writerEpoch !== grant.writerEpoch
    || session.writerEpoch !== grant.writerEpoch || run.sandboxId !== grant.sandboxId
    || session.sandboxId !== grant.sandboxId) return
  return { run, session }
}

export function humanRunPrincipal(run: Run) {
  // Connector consent binds the relay to the owner, not a new human turn, and
  // a delegated bot task records its creator without acting as that person.
  return run.initiatorSource === "automation" || run.initiatorSource === "connector" || run.initiatorSource === "delegation"
    ? null : run.initiatorUserId ?? null
}

/**
 * A background child turn that inherited its parent turn's task-scoped grant
 * (taskOrigin.delegateMcp) carries the owner principal only so its connector
 * token passes the relay's run-initiator check. Owner-bound extras - personal
 * secrets, repositories, GitHub relays - stay withheld, matching what its
 * background parent held.
 */
export async function inheritedTaskScope(store: Store, run: Run) {
  if (!run.initiatorUserId || run.initiatorSource === "automation") return false
  const start = await store.turnStart(run.sessionId, run.id)
  const origin = start?.taskOrigin as { delegateMcp?: boolean } | undefined
  return origin?.delegateMcp === true && start?.background === true
}

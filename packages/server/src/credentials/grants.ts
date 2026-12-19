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
  return run.initiatorSource === "automation" ? null : run.initiatorUserId ?? null
}

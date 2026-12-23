import { setTimeout as delay } from "node:timers/promises"
import type { Run, Session } from "@moyai/shared"
import type { Store } from "../db/store.js"
import { RenewalUnavailable, SignInRequired, type DelegatedGatewayLogin, type LoginRef } from "../gateway/login.js"

interface ModelAccess extends LoginRef {
  runRevision?: string
}

export function isActiveRelayRun(run: Run | null): run is Run {
  return !!run && !run.finishedAt && (run.status === "running" || run.status === "waiting_approval")
}

// Only retry failures from the local sign-in check, before forwarding the
// request. A gateway response, stream failure or network error is final.
export async function withModelRenewal<T>(
  store: Store, login: DelegatedGatewayLogin, access: ModelAccess,
  run: Run, session: Session, expires: number, signal: AbortSignal,
  keepAlive: () => void, send: (revision: string, checkOwner: () => Promise<void>) => Promise<T>,
): Promise<T> {
  let revision = access.revision
  let paused: string | undefined
  let backoff = 1000
  const configuredTimeout = Number(process.env.MOYAI_MODEL_RENEWAL_TIMEOUT_MS)
  const maxWaitMs = Number.isSafeInteger(configuredTimeout) && configuredTimeout > 0 ? configuredTimeout : 60_000
  let deadline: number | undefined
  const status = async (code: string, message: string) => {
    if (paused === code) return
    await store.appendEvent(session.id, run.id, "status", { code, message })
    paused = code
  }
  const checkOwner = async () => {
    signal.throwIfAborted()
    const [live, owner] = await Promise.all([store.getRun(run.id), store.getSession(session.id)])
    if (expires <= Date.now() || !isActiveRelayRun(live) || live.sessionId !== session.id ||
        live.initiatorUserId !== access.userId || owner?.teamId !== session.teamId || owner?.status === "archived" ||
        live.writerEpoch !== run.writerEpoch || owner?.writerEpoch !== run.writerEpoch ||
        live.sandboxId !== run.sandboxId || owner.sandboxId !== run.sandboxId) {
      throw Object.assign(new Error("This run is no longer active."), { statusCode: 403 })
    }
  }

  for (;;) {
    signal.throwIfAborted()
    try {
      const result = await send(revision, checkOwner)
      if (paused) await status("auth_resumed", "Sign-in restored. Continuing the task.").catch(() => {})
      return result
    } catch (error) {
      if (!access.runRevision || !login.resolveRunRevision ||
          !(error instanceof SignInRequired || error instanceof RenewalUnavailable)) throw error
      const waitUntil = deadline ??= performance.now() + maxWaitMs
      const remainingWait = () => {
        const remaining = waitUntil - performance.now()
        if (remaining <= 0) throw error
        return remaining
      }
      remainingWait()
      let next = await login.resolveRunRevision(access.userId, access.runRevision)
      // A disabled account or another authorization failure cannot be fixed
      // by retrying the very same login.
      if (error instanceof SignInRequired && next === revision) throw error
      while (next === null || (error instanceof RenewalUnavailable && next === revision)) {
        remainingWait()
        await checkOwner()
        if (next === null) {
          await status("auth_required", "Task paused. Sign back in to Moyai with the same account to continue.")
        } else {
          await status("auth_retry", "Your sign-in provider is unavailable. Retrying automatically.")
        }
        keepAlive()
        const interval = next === null ? 2000 : backoff
        const remaining = Math.ceil(remainingWait())
        await delay(Math.min(interval, remaining), undefined, { signal })
        backoff = Math.min(15_000, backoff * 2)
        next = await login.resolveRunRevision(access.userId, access.runRevision)
        if (remaining <= interval && (next === null || (error instanceof RenewalUnavailable && next === revision))) throw error
        if (next !== null) break
      }
      await checkOwner()
      if (error instanceof RenewalUnavailable && next === revision) remainingWait()
      revision = next
    }
  }
}

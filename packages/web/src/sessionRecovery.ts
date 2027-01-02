import type { AuthOptions } from "@moyai/shared"
import { desktop } from "./desktop"

/**
 * With single sign-on ready, visitors go straight to the identity provider. Local workspaces also open
 * their configured gateway's sign-in directly. The desktop app signs in through
 * the system browser instead, so it waits for a click. `?local` keeps the password form
 * reachable for admins, and a sign-in notice (cancelled, failed, signed out) stops a redirect loop.
 */
export function straightToSso(options: AuthOptions, search: string, inDesktopApp = Boolean(desktop)): boolean {
  if (inDesktopApp) return false
  const params = new URLSearchParams(search)
  const direct = options.mode === "accounts" || (options.mode === "litellm" && options.localWorkspace === true)
  return direct && options.ssoSignIn && !params.has("local") && !params.has("signin")
}

export interface SessionRecoveryDeps {
  options: AuthOptions | undefined
  search: string
  startOidcLogin: () => Promise<{ url: string }>
  startGatewayLogin: () => Promise<{ url: string }>
  savePendingRoute: () => void
  replace: (url: string) => void
  showLogin: () => void
}

/**
 * An expired session in an open tab recovers the way a fresh page load does: bounce through the identity
 * provider, which signs the tab back in without a prompt while the provider session is still alive. Anything
 * else, or a failed start, falls back to the sign-in screen.
 */
export async function recoverEndedSession(deps: SessionRecoveryDeps): Promise<boolean> {
  if (!deps.options || !straightToSso(deps.options, deps.search)) {
    deps.showLogin()
    return false
  }
  try {
    deps.savePendingRoute()
    const { url } = await (deps.options.mode === "litellm" ? deps.startGatewayLogin() : deps.startOidcLogin())
    deps.replace(url)
    return true
  } catch {
    deps.showLogin()
    return false
  }
}

const REDIRECT_COOLDOWN_MS = 10_000

/**
 * Ensures concurrent 401 session-ended events only start one OIDC sign-in flow so they cannot
 * overwrite each other's flow cookie before navigation completes, while still allowing retries
 * if navigation does not unload the page or is restored from bfcache.
 */
export function createSessionRecovery(cooldownMs = REDIRECT_COOLDOWN_MS) {
  let inFlight = false
  let coolingDown = false
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const clearCooldown = () => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    coolingDown = false
  }
  const dispose = () => {
    disposed = true
    clearCooldown()
  }
  const recover = async (deps: SessionRecoveryDeps): Promise<void> => {
    if (disposed || inFlight || coolingDown) return
    inFlight = true
    let redirected = false
    try {
      redirected = await recoverEndedSession({
        ...deps,
        replace: url => { if (!disposed) deps.replace(url) },
        showLogin: () => { if (!disposed) deps.showLogin() },
      })
    } finally {
      inFlight = false
    }
    if (disposed || !redirected) return
    coolingDown = true
    timer = setTimeout(() => {
      timer = undefined
      coolingDown = false
    }, cooldownMs)
  }
  return { recover, reset: clearCooldown, dispose }
}

/**
 * Guards initial session loads against aborted navigations (e.g. leaving the tab for an API URL
 * while `/api/auth/config` or `/api/me` is in flight) and overlapping retries so stale completions
 * never freeze the page on the error screen in bfcache.
 */
export function createSessionLoader() {
  let generation = 0
  let controller: AbortController | null = null
  let interrupted = false

  const abort = () => {
    if (controller !== null) interrupted = true
    generation += 1
    controller?.abort()
    controller = null
  }

  const run = async (task: (signal: AbortSignal, isCurrent: () => boolean) => Promise<void>): Promise<void> => {
    controller?.abort()
    interrupted = false
    const next = new AbortController()
    controller = next
    const gen = ++generation
    const isCurrent = () => !next.signal.aborted && gen === generation
    try {
      await task(next.signal, isCurrent)
    } catch (err) {
      if (!isCurrent()) return
      throw err
    } finally {
      if (controller === next) controller = null
    }
  }

  return { run, abort, wasInterrupted: () => interrupted }
}

export function shouldRetrySessionLoadOnPageShow(
  persisted: boolean,
  status: "loading" | "ready" | "login" | "setup" | "error",
  interrupted = false,
): boolean {
  return persisted && (interrupted || status === "error" || status === "loading")
}

import type { AuthOptions } from "@moyai/shared"

/**
 * With single sign-on ready, visitors go straight to the identity provider. `?local` keeps the password form
 * reachable for admins, and a sign-in notice (cancelled, failed, signed out) stops a redirect loop.
 */
export function straightToSso(options: AuthOptions, search: string): boolean {
  const params = new URLSearchParams(search)
  return options.mode === "accounts" && options.ssoSignIn && !params.has("local") && !params.has("signin")
}

export interface SessionRecoveryDeps {
  options: AuthOptions | undefined
  search: string
  startOidcLogin: () => Promise<{ url: string }>
  savePendingSessionId: () => void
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
    deps.savePendingSessionId()
    const { url } = await deps.startOidcLogin()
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
  let active = false
  let generation = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  const reset = () => {
    generation++
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    active = false
  }
  const recover = async (deps: SessionRecoveryDeps): Promise<void> => {
    if (active) return
    active = true
    const run = generation
    const redirected = await recoverEndedSession({
      ...deps,
      replace: url => {
        if (run === generation) deps.replace(url)
      },
      showLogin: () => {
        if (run === generation) deps.showLogin()
      },
    })
    if (run !== generation) return
    if (!redirected) {
      active = false
      return
    }
    timer = setTimeout(() => {
      if (run !== generation) return
      timer = undefined
      active = false
    }, cooldownMs)
  }
  return { recover, reset }
}

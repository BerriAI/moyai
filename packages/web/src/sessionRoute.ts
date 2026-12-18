const SESSION_PATH_RE = /^\/sessions\/([^/]+)\/?$/
const PENDING_SESSION_KEY = "moyai:sign-in-session"

type RouteStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">

function defaultStorage(): RouteStorage | null {
  try { return window.sessionStorage }
  catch { return null }
}

export function sessionPath(sessionId: string | null): string {
  return sessionId ? `/sessions/${encodeURIComponent(sessionId)}` : "/"
}

export function parseSessionId(pathname: string): string | null {
  const match = SESSION_PATH_RE.exec(pathname)
  if (!match) return null
  try {
    const id = decodeURIComponent(match[1]).trim()
    return id || null
  } catch {
    return null
  }
}

export function buildSessionUrl(currentHref: string, sessionId: string | null): string | null {
  const url = new URL(currentHref)
  const target = sessionPath(sessionId)
  if (url.pathname === target) return null
  url.pathname = target
  return `${url.pathname}${url.search}${url.hash}`
}

export function savePendingSessionId(pathname: string, storage: RouteStorage | null = defaultStorage()): void {
  if (!storage) return
  const id = parseSessionId(pathname)
  try {
    if (id) storage.setItem(PENDING_SESSION_KEY, id)
    else storage.removeItem(PENDING_SESSION_KEY)
  } catch { /* Storage is optional. */ }
}

export function consumePendingSessionId(pathname: string, storage: RouteStorage | null = defaultStorage()): string | null {
  if (!storage) return null
  try {
    const saved = storage.getItem(PENDING_SESSION_KEY)?.trim() || null
    storage.removeItem(PENDING_SESSION_KEY)
    return pathname === "/" ? saved : null
  } catch {
    return null
  }
}

const SLACK_RETURN_KEY = "moyai:slack-return"

export function parseSlackReturn(fragment: string) {
  const params = new URLSearchParams(fragment)
  const teams = params.get("teams_sign_in") || params.get("teams_profile_link")
  if (teams) return { provider: "teams" as const, signIn: !!params.get("teams_sign_in"), token: teams }
  const signIn = params.get("slack_sign_in")
  const token = signIn || params.get("slack_profile_link")
  return token ? { signIn: !!signIn, token } : null
}

// A private Slack link stays in this tab through the sign-in redirect, a reload
// or a failed attempt, until its page clears it.
export function readSlackReturn(fragment: string, storage: RouteStorage | null = defaultStorage()) {
  const opened = parseSlackReturn(fragment)
  try {
    if (!opened) return parseSlackReturn(storage?.getItem(SLACK_RETURN_KEY) ?? "")
    storage?.setItem(SLACK_RETURN_KEY, fragment)
  } catch { /* Storage is optional. */ }
  return opened
}

export function clearSlackReturn(storage: RouteStorage | null = defaultStorage()): void {
  try { storage?.removeItem(SLACK_RETURN_KEY) } catch { /* Storage is optional. */ }
}

const SESSION_PATH_RE = /^\/sessions\/([^/]+)\/?$/
const PENDING_SESSION_KEY = "commit:sign-in-session"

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

const SESSION_PATH_RE = /^\/sessions\/([^/]+)\/?$/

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

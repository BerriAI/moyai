import { appRouteUrl, parseAppRoute } from "./appRoute"

type RouteStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">

function defaultStorage(): RouteStorage | null {
  try { return window.sessionStorage }
  catch { return null }
}

export function sessionPath(sessionId: string | null): string {
  return appRouteUrl({ tab: "sessions", sessionId })
}

export function parseSessionId(pathname: string): string | null {
  const route = parseAppRoute(pathname)
  return route.tab === "sessions" ? route.sessionId : null
}

export function buildSessionUrl(currentHref: string, sessionId: string | null): string | null {
  const url = new URL(currentHref)
  const target = sessionPath(sessionId)
  if (url.pathname === target) return null
  url.pathname = target
  return `${url.pathname}${url.search}${url.hash}`
}

const SLACK_RETURN_KEY = "moyai:slack-return"

export function parseSlackReturn(fragment: string) {
  const params = new URLSearchParams(fragment)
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

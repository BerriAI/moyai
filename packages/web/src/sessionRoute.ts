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

/** Chat apps whose "sign in to Moyai again" prompts open `#<surface>_sign_in=<token>`. */
export const CHAT_SIGN_IN_SURFACES = ["slack", "teams"] as const
export type ChatSignInSurface = typeof CHAT_SIGN_IN_SURFACES[number]

export function parseSlackReturn(fragment: string): { signIn: boolean; token: string; surface: ChatSignInSurface } | null {
  const params = new URLSearchParams(fragment)
  for (const surface of CHAT_SIGN_IN_SURFACES) {
    const token = params.get(`${surface}_sign_in`)
    if (token) return { signIn: true, token, surface }
  }
  const token = params.get("slack_profile_link")
  return token ? { signIn: false, token, surface: "slack" } : null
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

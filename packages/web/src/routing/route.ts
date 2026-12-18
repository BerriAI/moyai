import { matchPath } from "react-router"

export const SETTINGS_SECTIONS = [
  "profile",
  "usage",
  "team",
  "roles",
  "members",
  "teams",
  "sso",
  "slack",
  "github",
  "cloud-access",
  "gateway",
  "harnesses",
  "session-defaults",
  "feedback",
] as const

export type SettingsSection = typeof SETTINGS_SECTIONS[number]

const ROUTED_TABS = ["board", "bots", "automations", "skills", "integrations"] as const
type SimpleTab = typeof ROUTED_TABS[number]

export type NavTab = "sessions" | "settings" | SimpleTab

export type AppRoute =
  | { tab: "sessions"; sessionId: string | null }
  | { tab: SimpleTab }
  | { tab: "settings"; section: SettingsSection }

const SETTINGS_SECTION_SET = new Set<string>(SETTINGS_SECTIONS)
const PENDING_ROUTE_KEY = "moyai:sign-in-route"
const LEGACY_PENDING_SESSION_KEY = "moyai:sign-in-session"

type RouteStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">

function defaultStorage(): RouteStorage | null {
  try { return window.sessionStorage }
  catch { return null }
}

export function isSettingsSection(value: string): value is SettingsSection {
  return SETTINGS_SECTION_SET.has(value)
}

function safeDecodeSegment(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw).trim()
    return decoded || null
  } catch {
    return null
  }
}

export function parseRoute(pathname: string): AppRoute {
  const sessionMatch = matchPath("/sessions/:id", pathname)
  if (sessionMatch?.params.id) {
    const id = safeDecodeSegment(sessionMatch.params.id)
    if (id) return { tab: "sessions", sessionId: id }
  }

  const settingsSectionMatch = matchPath("/settings/:section", pathname)
  if (settingsSectionMatch?.params.section) {
    const section = settingsSectionMatch.params.section
    return { tab: "settings", section: isSettingsSection(section) ? section : "profile" }
  }
  if (matchPath("/settings", pathname)) {
    return { tab: "settings", section: "profile" }
  }

  for (const tab of ROUTED_TABS) {
    if (matchPath(`/${tab}`, pathname)) return { tab }
  }

  return { tab: "sessions", sessionId: null }
}

export function routePath(route: AppRoute): string {
  switch (route.tab) {
    case "sessions":
      return route.sessionId ? `/sessions/${encodeURIComponent(route.sessionId)}` : "/"
    case "settings":
      return route.section === "profile" ? "/settings" : `/settings/${route.section}`
    default:
      return `/${route.tab}`
  }
}

export function sessionPath(sessionId: string | null): string {
  return routePath({ tab: "sessions", sessionId })
}

export function parseSessionId(pathname: string): string | null {
  const route = parseRoute(pathname)
  return route.tab === "sessions" ? route.sessionId : null
}

export function savePendingRoute(pathname: string, storage: RouteStorage | null = defaultStorage()): void {
  if (!storage) return
  const target = routePath(parseRoute(pathname))
  try {
    if (target !== "/") storage.setItem(PENDING_ROUTE_KEY, target)
    else storage.removeItem(PENDING_ROUTE_KEY)
    storage.removeItem(LEGACY_PENDING_SESSION_KEY)
  } catch { /* Storage is optional. */ }
}

export function consumePendingRoute(pathname: string, storage: RouteStorage | null = defaultStorage()): string | null {
  if (!storage) return null
  try {
    const savedRoute = storage.getItem(PENDING_ROUTE_KEY)?.trim() || null
    const legacySession = storage.getItem(LEGACY_PENDING_SESSION_KEY)?.trim() || null
    storage.removeItem(PENDING_ROUTE_KEY)
    storage.removeItem(LEGACY_PENDING_SESSION_KEY)
    if (pathname !== "/") return null
    if (savedRoute) {
      const canonical = routePath(parseRoute(savedRoute))
      return canonical === "/" ? null : canonical
    }
    return legacySession ? sessionPath(legacySession) : null
  } catch {
    return null
  }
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

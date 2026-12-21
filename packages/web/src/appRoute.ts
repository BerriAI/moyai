import type { BoardLayout, BoardScope } from "./components/kanbanState"

const settingsSections = [
  "profile", "profiles", "secrets", "knowledge", "usage", "team", "roles", "members", "teams", "sso", "slack", "github",
  "cloud-access", "gateway", "harnesses", "session-defaults", "sandboxes", "runtime", "memory", "feedback", "telemetry",
] as const

export type SettingsSection = typeof settingsSections[number]
export type AutomationFilter = "all" | "active" | "paused"
export type IntegrationCategory = "connectors" | "triggers"

export type AppRoute =
  | { tab: "sessions"; sessionId: string | null }
  | { tab: "board"; scope: BoardScope; layout: BoardLayout; q: string; agent: string | null }
  | { tab: "bots"; q: string }
  | { tab: "outcomes"; outcomeId: string | null }
  | { tab: "automations"; filter: AutomationFilter; q: string; automationId: string | null }
  | { tab: "artifacts"; artifactId: string | null; q: string }
  | { tab: "skills"; skillName: string | null; q: string }
  | { tab: "integrations"; category: IntegrationCategory; q: string }
  | { tab: "settings"; section: SettingsSection }

export type NavTab = AppRoute["tab"]

export function defaultRoute(tab: NavTab): AppRoute {
  switch (tab) {
    case "sessions": return { tab, sessionId: null }
    case "board": return { tab, scope: { kind: "all" }, layout: "board", q: "", agent: null }
    case "bots": return { tab, q: "" }
    case "outcomes": return { tab, outcomeId: null }
    case "automations": return { tab, filter: "all", q: "", automationId: null }
    case "artifacts": return { tab, artifactId: null, q: "" }
    case "skills": return { tab, skillName: null, q: "" }
    case "integrations": return { tab, category: "connectors", q: "" }
    case "settings": return { tab, section: "profile" }
  }
}

export function resolveSettingsSection(section: SettingsSection, visible: readonly SettingsSection[]): SettingsSection {
  return visible.includes(section) ? section : "profile"
}

function decodeSegment(segment: string | undefined): string | null {
  if (!segment) return null
  try {
    const value = decodeURIComponent(segment)
    return value.trim() && value !== "." && value !== ".." ? value : null
  } catch {
    return null
  }
}

export function parseAppRoute(pathname: string, search = ""): AppRoute {
  const [, page, segment] = /^\/([^/]+)(?:\/([^/]+))?\/?$/.exec(pathname) ?? []
  const params = new URLSearchParams(search)
  const q = params.get("q") ?? ""
  switch (page) {
    case "sessions": return { tab: page, sessionId: decodeSegment(segment)?.trim() || null }
    case "settings": {
      const requested = decodeSegment(segment)
      const section = settingsSections.find(value => value === requested) ?? "profile"
      return { tab: page, section }
    }
    case "artifacts": return { tab: page, artifactId: decodeSegment(segment), q }
    case "outcomes": return { tab: page, outcomeId: decodeSegment(segment) }
    case "automations": {
      // The detail URL keeps the list's filter and search for the way back.
      const automationId = decodeSegment(segment)
      const filter = params.get("filter")
      if (automationId) return { tab: page, q, filter: filter === "active" || filter === "paused" ? filter : "all", automationId }
      break
    }
    case "skills": {
      const skillName = decodeSegment(segment)
      return { tab: page, skillName, q: skillName ? "" : q }
    }
  }
  if (!segment) switch (page) {
    case "board": {
      const folderId = params.get("project")
      const view = params.get("view")
      const scope: BoardScope = folderId ? { kind: "project", folderId }
        : view === "unassigned" ? { kind: "unassigned" }
        : { kind: "all" }
      return { tab: page, scope, layout: params.get("layout") === "list" ? "list" : "board", q, agent: params.get("agent") || null }
    }
    case "bots": return { tab: page, q }
    case "automations": {
      const filter = params.get("filter")
      return { tab: page, q, filter: filter === "active" || filter === "paused" ? filter : "all", automationId: null }
    }
    case "integrations": return { tab: page, q, category: params.get("tab") === "triggers" ? "triggers" : "connectors" }
  }
  return defaultRoute("sessions")
}

const returnParams = ["github", "github_error", "slack", "slack_error", "bot_slack", "bot_slack_error", "local", "signin"] as const
type ReturnParam = typeof returnParams[number]

export function appRouteUrl(
  route: AppRoute,
  current?: Pick<Location, "search" | "hash">,
  consumed: readonly ReturnParam[] = [],
): string {
  let path = `/${route.tab}`
  const params = new URLSearchParams()
  switch (route.tab) {
    case "sessions": path = route.sessionId ? `/sessions/${encodeURIComponent(route.sessionId)}` : "/"; break
    case "settings": if (route.section !== "profile") path += "/" + route.section; break
    case "artifacts": if (route.artifactId) path += "/" + encodeURIComponent(route.artifactId); break
    case "outcomes": if (route.outcomeId) path += "/" + encodeURIComponent(route.outcomeId); break
    case "skills": if (route.skillName) path += "/" + encodeURIComponent(route.skillName); break
    case "board":
      if (route.scope.kind === "project") params.set("project", route.scope.folderId)
      else if (route.scope.kind === "unassigned") params.set("view", "unassigned")
      if (route.layout === "list") params.set("layout", "list")
      break
    case "automations":
      if (route.automationId) path += "/" + encodeURIComponent(route.automationId)
      if (route.filter !== "all") params.set("filter", route.filter)
      break
    case "integrations": if (route.category !== "connectors") params.set("tab", route.category); break
  }
  if ("q" in route && route.q && !(route.tab === "skills" && route.skillName)) params.set("q", route.q)
  if (route.tab === "board" && route.agent) params.set("agent", route.agent)

  const currentParams = new URLSearchParams(current?.search)
  for (const name of returnParams) {
    if (consumed.includes(name)) continue
    for (const value of currentParams.getAll(name)) params.append(name, value)
  }
  const search = params.toString()
  return path + (search ? "?" + search : "") + (current?.hash ?? "")
}

export function readAppRoute(location: Pick<Location, "pathname" | "search">, isAdmin: boolean) {
  const params = new URLSearchParams(location.search)
  const github = { result: params.get("github"), error: params.get("github_error") }
  const hasGitHubReturn = params.has("github") || params.has("github_error")
  const slack = isAdmin && (params.has("slack") || params.has("slack_error"))
  const slackError = slack && !hasGitHubReturn ? params.get("slack_error") || null : null
  const consumed: ReturnParam[] = ["github", "github_error"]
  if (slack) {
    consumed.push("slack")
    if (!slackError) consumed.push("slack_error")
  }
  const route: AppRoute = hasGitHubReturn ? { tab: "settings", section: "github" }
    : slack ? { tab: "settings", section: "slack" }
    : parseAppRoute(location.pathname, location.search)
  return { route, github, slackError, consumed }
}

const PENDING_ROUTE_KEY = "moyai:sign-in-route"
type RouteStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">

function defaultStorage(): RouteStorage | null {
  try { return window.sessionStorage }
  catch { return null }
}

function pendingRoute(path: string): string | null {
  if (!path.startsWith("/") || path.startsWith("//") || /[\\\u0000-\u0020\u007f]/.test(path)) return null
  const base = "https://moyai.invalid"
  const url = new URL(path, base)
  if (url.origin !== base) return null
  const canonical = appRouteUrl(parseAppRoute(url.pathname, url.search), url, ["signin", "local"])
  return canonical === "/" ? null : canonical
}

export function savePendingRoute(path: string, storage: RouteStorage | null = defaultStorage()): void {
  try {
    const route = pendingRoute(path)
    if (route) storage?.setItem(PENDING_ROUTE_KEY, route)
    else storage?.removeItem(PENDING_ROUTE_KEY)
  } catch { /* Storage is optional. */ }
}

export function consumePendingRoute(pathname: string, storage: RouteStorage | null = defaultStorage()): string | null {
  try {
    const saved = storage?.getItem(PENDING_ROUTE_KEY)
    storage?.removeItem(PENDING_ROUTE_KEY)
    return pathname === "/" && saved ? pendingRoute(saved) : null
  } catch {
    return null
  }
}

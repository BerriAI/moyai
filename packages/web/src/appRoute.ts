import type { BoardLayout, BoardScope } from "./components/kanbanState"

const settingsSections = [
  "profile", "profiles", "secrets", "usage", "team", "roles", "members", "teams", "sso", "slack", "microsoft-teams", "git",
  "cloud-access", "gateway", "harnesses", "sandboxes", "runtime", "memory", "feedback", "telemetry",
] as const

export type SettingsSection = typeof settingsSections[number]
export type IntegrationCategory = "connections" | "triggers"
export type CustomizationRoute =
  | { tab: "customizations"; section: "knowledge" | "mcp"; q: string }
  | { tab: "customizations"; section: "skills"; skillName: string | null; q: string }

export type AppRoute =
  | { tab: "sessions"; sessionId: string | null }
  | { tab: "board"; scope: BoardScope; layout: BoardLayout; q: string; agent: string | null }
  | { tab: "bots"; q: string; outcomeId: string | null; archived: boolean }
  | { tab: "artifacts"; artifactId: string | null; q: string }
  | CustomizationRoute
  | { tab: "connections"; category: IntegrationCategory; q: string }
  | { tab: "settings"; section: SettingsSection }

export type NavTab = AppRoute["tab"]

export function defaultRoute(tab: NavTab): AppRoute {
  switch (tab) {
    case "sessions": return { tab, sessionId: null }
    case "board": return { tab, scope: { kind: "all" }, layout: "board", q: "", agent: null }
    case "bots": return { tab, q: "", outcomeId: null, archived: false }
    case "artifacts": return { tab, artifactId: null, q: "" }
    case "customizations": return { tab, section: "knowledge", q: "" }
    case "connections": return { tab, category: "connections", q: "" }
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
  const params = new URLSearchParams(search)
  const q = params.get("q") ?? ""
  const customization = /^\/customizations(?:\/(knowledge|skills|mcp)(?:\/([^/]+))?)?\/?$/.exec(pathname)
  if (customization) {
    const [, section, detail] = customization
    if (section === "skills") return skillRoute(detail, q)
    if (!detail) return { tab: "customizations", section: section === "mcp" ? "mcp" : "knowledge", q }
  }
  const [, page, segment] = /^\/([^/]+)(?:\/([^/]+))?\/?$/.exec(pathname) ?? []
  switch (page) {
    case "sessions": return { tab: page, sessionId: decodeSegment(segment)?.trim() || null }
    case "settings": {
      const segmentValue = decodeSegment(segment)
      if (segmentValue === "knowledge") return { tab: "customizations", section: "knowledge", q }
      // Keep old links working: session defaults moved onto the Harnesses page, GitHub and GitLab share one Git page.
      const requested = segmentValue === "session-defaults" ? "harnesses"
        : segmentValue === "github" || segmentValue === "gitlab" ? "git" : segmentValue
      const section = settingsSections.find(value => value === requested) ?? "profile"
      return { tab: page, section }
    }
    case "artifacts": return { tab: page, artifactId: decodeSegment(segment), q }
    // Outcomes used to have their own page; old links open them on the bots page.
    case "outcomes": return { tab: "bots", q: "", outcomeId: decodeSegment(segment), archived: false }
    case "skills": return skillRoute(segment, q)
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
    case "bots": return { tab: page, q, outcomeId: params.get("outcome") || null, archived: params.get("view") === "archived" }
    // Automations moved into each bot's settings.
    case "automations": return defaultRoute("bots")
    case "knowledge": return { tab: "customizations", section: "knowledge", q }
    case "connectors": return { tab: "customizations", section: "mcp", q }
    case "integrations":
      if (params.get("tab") === "triggers") return { tab: "connections", category: "triggers", q }
      return { tab: "customizations", section: "mcp", q }
    case "connections": return params.get("tab") === "triggers" ? { tab: page, category: "triggers", q } : defaultRoute("connections")
  }
  return defaultRoute("sessions")
}

function skillRoute(segment: string | undefined, q: string): CustomizationRoute {
  const skillName = decodeSegment(segment)
  return { tab: "customizations", section: "skills", skillName, q: skillName ? "" : q }
}

const returnParams = ["github", "github_error", "gitlab", "gitlab_error", "slack", "slack_error", "bot_slack", "bot_slack_error", "local", "signin"] as const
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
    case "bots":
      if (route.archived) params.set("view", "archived")
      if (route.outcomeId) params.set("outcome", route.outcomeId)
      break
    case "customizations":
      path += "/" + route.section
      if (route.section === "skills" && route.skillName) path += "/" + encodeURIComponent(route.skillName)
      break
    case "board":
      if (route.scope.kind === "project") params.set("project", route.scope.folderId)
      else if (route.scope.kind === "unassigned") params.set("view", "unassigned")
      if (route.layout === "list") params.set("layout", "list")
      break
    case "connections": if (route.category === "triggers") params.set("tab", route.category); break
  }
  if ("q" in route && route.q && !("skillName" in route && route.skillName)) params.set("q", route.q)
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
  const route: AppRoute = hasGitHubReturn ? { tab: "settings", section: "git" }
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

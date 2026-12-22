import type { BoardLayout, BoardScope } from "./components/kanbanState"

const settingsSections = [
  "profile", "session-preferences", "personal-credentials", "usage", "people-and-access", "connections",
  "security-privacy", "gateway", "harnesses", "session-execution",
] as const

export type SettingsSection = typeof settingsSections[number]
const connectionProviders = ["github", "gitlab", "slack", "microsoft-teams"] as const
export type ConnectionProvider = typeof connectionProviders[number]
const peopleAccessTabs = ["users", "team-members", "teams", "roles", "sso"] as const
export type PeopleAccessTab = typeof peopleAccessTabs[number]

export type SettingsRoute = { tab: "settings"; section: SettingsSection; provider?: ConnectionProvider; workspace?: true; peopleTab?: PeopleAccessTab }

export type AppRoute =
  | { tab: "sessions"; sessionId: string | null }
  | { tab: "board"; scope: BoardScope; layout: BoardLayout; q: string; harnessId: string | null }
  | { tab: "bots"; q: string; outcomeId: string | null; archived: boolean }
  | { tab: "knowledge"; q: string }
  | { tab: "artifacts"; artifactId: string | null; q: string }
  | { tab: "skills"; skillName: string | null; q: string }
  | { tab: "connectors"; q: string }
  | SettingsRoute

export type NavTab = AppRoute["tab"]

export function defaultRoute(tab: NavTab): AppRoute {
  switch (tab) {
    case "sessions": return { tab, sessionId: null }
    case "board": return { tab, scope: { kind: "all" }, layout: "board", q: "", harnessId: null }
    case "bots": return { tab, q: "", outcomeId: null, archived: false }
    case "knowledge": return { tab, q: "" }
    case "artifacts": return { tab, artifactId: null, q: "" }
    case "skills": return { tab, skillName: null, q: "" }
    case "connectors": return { tab, q: "" }
    case "settings": return { tab, section: "profile" }
  }
}

export function resolveSettingsSection(section: SettingsSection, visible: readonly SettingsSection[]): SettingsSection {
  return visible.includes(section) ? section : "profile"
}

function connectionsRoute(provider?: ConnectionProvider, workspace?: boolean): AppRoute {
  return { tab: "settings", section: "connections", ...(provider && { provider, ...(workspace && { workspace: true }) }) }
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
      const segmentValue = decodeSegment(segment)
      // Knowledge moved out of Account settings into Resources.
      if (segmentValue === "knowledge") return { tab: "knowledge", q }
      if (segmentValue === "automation-triggers") return defaultRoute("bots")
      const legacyProvider = connectionProviders.find(provider => provider === segmentValue)
      if (segmentValue === "connections" || segmentValue === "git" || legacyProvider) {
        const provider = legacyProvider ?? (segmentValue === "git" ? "github" : connectionProviders.find(value => value === params.get("provider")))
        return connectionsRoute(provider, !!legacyProvider || segmentValue === "git" || params.get("view") !== "account")
      }
      const legacyPeopleTab = segmentValue === "members" ? "users" : segmentValue === "team" ? "team-members"
        : segmentValue === "teams" || segmentValue === "roles" || segmentValue === "sso" ? segmentValue : undefined
      if (legacyPeopleTab || segmentValue === "people-and-access") {
        const peopleTab = legacyPeopleTab ?? peopleAccessTabs.find(tab => tab === params.get("tab"))
        return peopleTab ? { tab: page, section: "people-and-access", peopleTab } : { tab: page, section: "people-and-access" }
      }
      const requested = segmentValue === "session-defaults" ? "harnesses"
        : segmentValue === "profiles" ? "session-preferences"
        : segmentValue === "secrets" ? "personal-credentials"
        : segmentValue === "cloud-access" || segmentValue === "telemetry" ? "security-privacy"
        : segmentValue === "runtime" || segmentValue === "sandboxes" ? "session-execution"
        : segmentValue
      const section = settingsSections.find(value => value === requested) ?? "profile"
      return { tab: page, section }
    }
    case "artifacts": return { tab: page, artifactId: decodeSegment(segment), q }
    // Outcomes used to have their own page; old links open them on the bots page.
    case "outcomes": return { tab: "bots", q: "", outcomeId: decodeSegment(segment), archived: false }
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
      const harnessId = (params.get("harness") ?? params.get("agent")) || null
      return { tab: page, scope, layout: params.get("layout") === "list" ? "list" : "board", q, harnessId }
    }
    case "bots": return { tab: page, q, outcomeId: params.get("outcome") || null, archived: params.get("view") === "archived" }
    // Automations moved into each bot's settings.
    case "automations": return defaultRoute("bots")
    case "knowledge": return { tab: page, q }
    case "connections": {
      const provider = connectionProviders.find(value => value === params.get("provider"))
      return connectionsRoute(provider, params.get("view") === "workspace")
    }
    case "connectors": return { tab: page, q }
    case "integrations": return params.get("tab") === "triggers" ? defaultRoute("bots")
      : params.has("q") || params.get("tab") === "connectors" ? { tab: "connectors", q } : connectionsRoute()
  }
  return defaultRoute("sessions")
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
    case "settings":
      if (route.section !== "profile") path += "/" + route.section
      if (route.section === "connections" && route.provider) {
        params.set("provider", route.provider)
        params.set("view", route.workspace ? "workspace" : "account")
      }
      if (route.section === "people-and-access" && route.peopleTab) params.set("tab", route.peopleTab)
      break
    case "artifacts": if (route.artifactId) path += "/" + encodeURIComponent(route.artifactId); break
    case "bots":
      if (route.archived) params.set("view", "archived")
      if (route.outcomeId) params.set("outcome", route.outcomeId)
      break
    case "skills": if (route.skillName) path += "/" + encodeURIComponent(route.skillName); break
    case "board":
      if (route.scope.kind === "project") params.set("project", route.scope.folderId)
      else if (route.scope.kind === "unassigned") params.set("view", "unassigned")
      if (route.layout === "list") params.set("layout", "list")
      break
  }
  if ("q" in route && route.q && !(route.tab === "skills" && route.skillName)) params.set("q", route.q)
  if (route.tab === "board" && route.harnessId) params.set("harness", route.harnessId)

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
  const gitlab = { result: params.get("gitlab"), error: params.get("gitlab_error") }
  const hasGitHubReturn = params.has("github") || params.has("github_error")
  const hasGitLabReturn = params.has("gitlab") || params.has("gitlab_error")
  const slack = isAdmin && (params.has("slack") || params.has("slack_error"))
  const slackError = slack && !hasGitHubReturn && !hasGitLabReturn ? params.get("slack_error") || null : null
  const consumed: ReturnParam[] = ["github", "github_error", "gitlab", "gitlab_error"]
  if (slack) {
    consumed.push("slack")
    if (!slackError) consumed.push("slack_error")
  }
  const provider = hasGitHubReturn ? "github" : hasGitLabReturn ? "gitlab" : slack ? "slack" : null
  const requested = provider ? connectionsRoute(provider, provider === "slack" || (provider === "github" &&
    (github.result === "installed" || (params.has("github_error") && params.get("view") === "workspace"))))
    : parseAppRoute(location.pathname, location.search)
  const route = requested.tab === "settings" && requested.section === "connections" && requested.workspace && !isAdmin
    ? connectionsRoute(requested.provider) : requested
  return { route, github, gitlab, slackError, consumed }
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

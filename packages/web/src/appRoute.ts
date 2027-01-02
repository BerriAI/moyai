import { settingsSection } from "./settingsSection"
import type { BoardScope } from "./components/kanbanState"
import { navTab } from "./navTab"

const settingsSections = [
  "profile", "session-preferences", "personal-credentials", "usage", "people-and-access", "connections",
  "security-privacy", "gateway", "harnesses", "session-execution", "notifications",
] as const

export type BuiltInSettingsSection = typeof settingsSections[number]
/** A built-in section, or one a plugin added to the `settings.section` slot. */
export type SettingsSection = BuiltInSettingsSection | (string & {})
const connectionProviders = ["github", "gitlab", "slack", "microsoft-teams", "onepassword"] as const
export type ConnectionProvider = typeof connectionProviders[number]
const peopleAccessTabs = ["users", "team-members", "teams", "roles", "sso"] as const
export type PeopleAccessTab = typeof peopleAccessTabs[number]

export type SettingsRoute = { tab: "settings"; section: SettingsSection; provider?: ConnectionProvider; workspace?: true; peopleTab?: PeopleAccessTab }

export type CustomizationRoute =
  | { tab: "customizations"; section: "knowledge" | "mcp" | "agents"; q: string }
  | { tab: "customizations"; section: "skills"; skillName: string | null; q: string }

export type AutomationRoute = { tab: "automations"; automationId: string | null; q: string }

export type ArtifactRoute = { tab: "artifacts"; artifactId: string | null; q: string }

export type AppRoute =
  | { tab: "sessions"; sessionId: string | null }
  | { tab: "board"; scope: BoardScope; q: string; harnessId: string | null }
  | { tab: "bots"; outcomeId: string | null }
  | AutomationRoute
  | { tab: "notifications" }
  | ArtifactRoute
  | CustomizationRoute
  | SettingsRoute
  | PluginRoute

/** A tab a plugin added to the `nav.tab` slot, at `/plugin/<id>`. */
export type PluginRoute = { tab: "plugin"; id: string }

/** The built-in tabs. */
export type NavTab = Exclude<AppRoute["tab"], "plugin">

/** The id of the `nav.tab` entry a route belongs to. */
export function routeTabId(route: AppRoute): string {
  return route.tab === "plugin" ? route.id : route.tab
}

/** Where a tab opens: `tab` is a built-in tab or the id of one a plugin added. */
export function defaultRoute(tab: string): AppRoute {
  switch (tab) {
    case "sessions": return { tab, sessionId: null }
    case "board": return { tab, scope: { kind: "all" }, q: "", harnessId: null }
    case "bots": return { tab, outcomeId: null }
    case "automations": return { tab, automationId: null, q: "" }
    case "notifications": return { tab }
    case "artifacts": return { tab, artifactId: null, q: "" }
    case "customizations": return { tab, section: "knowledge", q: "" }
    case "settings": return { tab, section: "profile" }
    default: return { tab: "plugin", id: tab }
  }
}

/** Workspace apps the caller may configure: `true` for every app (Admin), `false` for none, or a granted subset. */
export type WorkspaceApps = boolean | ReadonlySet<ConnectionProvider>

/** Whether `apps` covers `provider`, or any workspace app when no provider is given. */
export function canManageWorkspaceApp(apps: WorkspaceApps, provider?: ConnectionProvider): boolean {
  if (typeof apps === "boolean") return apps
  return provider ? apps.has(provider) : apps.size > 0
}

export function resolveSettingsSection(section: SettingsSection, visible: readonly SettingsSection[]): SettingsSection {
  return visible.includes(section) ? section : "profile"
}

function connectionsRoute(provider?: ConnectionProvider, workspace?: boolean): AppRoute {
  return { tab: "settings", section: "connections", ...(provider && { provider, ...((workspace || provider === "onepassword") && { workspace: true }) }) }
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

function isOnePasswordLocator(value: string | null): boolean {
  return /^(?:shared[-_ ]+)?(?:one|1)[-_ ]?password(?:[-_ ]+(?:vaults|connection))?$/i.test(value ?? "")
}

function hasOnePasswordHash(hash: string | undefined): boolean {
  return isOnePasswordLocator(decodeSegment(hash?.slice(1)))
}

export function parseAppRoute(pathname: string, search = "", hash = ""): AppRoute {
  const params = new URLSearchParams(search)
  const q = params.get("q") ?? ""
  const customization = /^\/customizations(?:\/(knowledge|skills|mcp|agents)(?:\/([^/]+))?)?\/?$/.exec(pathname)
  if (customization) {
    const [, section, detail] = customization
    if (section === "skills") return skillRoute(detail, q)
    if (!detail) return { tab: "customizations", section: section === "mcp" || section === "agents" ? section : "knowledge", q }
  }
  const [, page, segment] = /^\/([^/]+)(?:\/([^/]+))?\/?$/.exec(pathname) ?? []
  switch (page) {
    case "sessions": {
      const sessionId = decodeSegment(segment)?.trim() || null
      // The API keeps the session list's event stream at this name. Read as a session, it would never finish loading.
      return { tab: page, sessionId: sessionId === "stream" ? null : sessionId }
    }
    case "settings": {
      const segmentValue = decodeSegment(segment)
      // A section a plugin added owns its address, ahead of the former addresses below.
      if (segmentValue && !settingsSections.some(value => value === segmentValue) && settingsSection.get(segmentValue)) {
        return { tab: page, section: segmentValue }
      }
      if (segmentValue === "knowledge") return { tab: "customizations", section: "knowledge", q }
      if (segmentValue === "automation-triggers") return defaultRoute("automations")
      if (isOnePasswordLocator(segmentValue) || (
        segmentValue !== null && ["security-privacy", "secrets", "personal-credentials", "cloud-access", "telemetry"].includes(segmentValue) &&
        (hasOnePasswordHash(hash) || [...params.keys()].some(isOnePasswordLocator) ||
          ["provider", "tab", "section"].some(key => isOnePasswordLocator(params.get(key)))
        )
      )) return connectionsRoute("onepassword")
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
    case "automations": return { tab: page, automationId: decodeSegment(segment), q }
    case "plugin": {
      // Its own prefix keeps a plugin's tab clear of every built-in and former address.
      const id = decodeSegment(segment)
      if (id && navTab.get(id) && defaultRoute(id).tab === "plugin") return { tab: page, id }
      break
    }
    case "artifacts": {
      // Old links picked a section with ?view= and a person with ?owner=; the one list and its from: filter replace them.
      const owner = params.get("owner")
      return { tab: page, artifactId: decodeSegment(segment), q: owner ? `from:${owner} ${q}`.trim() : q }
    }
    // Outcomes used to have their own page; old links open the one they name.
    case "outcomes": return { tab: "bots", outcomeId: decodeSegment(segment) }
    case "skills": return skillRoute(segment, q)
  }
  if (!segment) switch (page) {
    case "notifications": return { tab: page }
    case "board": {
      const folderId = params.get("project")
      const view = params.get("view")
      const scope: BoardScope = folderId ? { kind: "project", folderId }
        : view === "unassigned" ? { kind: "unassigned" }
        : { kind: "all" }
      const harnessId = (params.get("harness") ?? params.get("agent")) || null
      return { tab: page, scope, q, harnessId }
    }
    case "bots": return { tab: page, outcomeId: params.get("outcome") || null }
    case "knowledge": return { tab: "customizations", section: "knowledge", q }
    case "connections": {
      const provider = connectionProviders.find(value => value === params.get("provider"))
      return connectionsRoute(provider, params.get("view") === "workspace")
    }
    case "connectors": return { tab: "customizations", section: "mcp", q }
    case "integrations": return params.get("tab") === "triggers" ? defaultRoute("automations")
      : params.has("q") || params.get("tab") === "connectors" ? { tab: "customizations", section: "mcp", q } : connectionsRoute()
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
    case "settings":
      if (route.section !== "profile") path += "/" + encodeURIComponent(route.section)
      if (route.section === "connections" && route.provider) {
        params.set("provider", route.provider)
        params.set("view", route.workspace || route.provider === "onepassword" ? "workspace" : "account")
      }
      if (route.section === "people-and-access" && route.peopleTab) params.set("tab", route.peopleTab)
      break
    case "automations":
      if (route.automationId) path += "/" + encodeURIComponent(route.automationId)
      break
    case "artifacts":
      if (route.artifactId) path += "/" + encodeURIComponent(route.artifactId)
      break
    case "bots":
      if (route.outcomeId) params.set("outcome", route.outcomeId)
      break
    case "customizations":
      path += "/" + route.section
      if (route.section === "skills" && route.skillName) path += "/" + encodeURIComponent(route.skillName)
      break
    case "board":
      if (route.scope.kind === "project") params.set("project", route.scope.folderId)
      else if (route.scope.kind === "unassigned") params.set("view", "unassigned")
      break
    case "plugin": path += "/" + encodeURIComponent(route.id); break
  }
  if ("q" in route && route.q && !(route.tab === "customizations" && route.section === "skills" && route.skillName)) params.set("q", route.q)
  if (route.tab === "board" && route.harnessId) params.set("harness", route.harnessId)

  const currentParams = new URLSearchParams(current?.search)
  for (const name of returnParams) {
    if (consumed.includes(name)) continue
    for (const value of currentParams.getAll(name)) params.append(name, value)
  }
  const search = params.toString()
  const movedOnePassword = route.tab === "settings" && route.section === "connections" &&
    (!route.provider || route.provider === "onepassword") && hasOnePasswordHash(current?.hash)
  return path + (search ? "?" + search : "") + (movedOnePassword ? "" : current?.hash ?? "")
}

export function readAppRoute(location: Pick<Location, "pathname" | "search"> & Partial<Pick<Location, "hash">>, workspaceApps: WorkspaceApps) {
  const params = new URLSearchParams(location.search)
  const github = { result: params.get("github"), error: params.get("github_error") }
  const gitlab = { result: params.get("gitlab"), error: params.get("gitlab_error") }
  const hasGitHubReturn = params.has("github") || params.has("github_error")
  const hasGitLabReturn = params.has("gitlab") || params.has("gitlab_error")
  const slack = canManageWorkspaceApp(workspaceApps, "slack") && (params.has("slack") || params.has("slack_error"))
  const slackError = slack && !hasGitHubReturn && !hasGitLabReturn ? params.get("slack_error") || null : null
  const consumed: ReturnParam[] = ["github", "github_error", "gitlab", "gitlab_error"]
  if (slack) {
    consumed.push("slack")
    if (!slackError) consumed.push("slack_error")
  }
  const provider = hasGitHubReturn ? "github" : hasGitLabReturn ? "gitlab" : slack ? "slack" : null
  const requested = provider ? connectionsRoute(provider, provider === "slack" || (provider === "github" &&
    (github.result === "installed" || (params.has("github_error") && params.get("view") === "workspace"))))
    : parseAppRoute(location.pathname, location.search, location.hash)
  const route = requested.tab === "settings" && requested.section === "connections" && requested.workspace &&
    !canManageWorkspaceApp(workspaceApps, requested.provider)
    ? connectionsRoute(requested.provider === "onepassword" ? undefined : requested.provider) : requested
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
  const canonical = appRouteUrl(parseAppRoute(url.pathname, url.search, url.hash), url, ["signin", "local"])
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

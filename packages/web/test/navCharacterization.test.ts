// Characterization tests for app navigation: they pin what the URL <-> route mapping does today, so a refactor
// that moves or restructures it (see #2114) shows any behaviour change as a failure. They add to appRoute.test.ts.
import assert from "node:assert/strict"
import test from "node:test"
import {
  appRouteUrl, canManageWorkspaceApp, consumePendingRoute, defaultRoute, parseAppRoute, readAppRoute, savePendingRoute,
  type AppRoute, type NavTab, type WorkspaceApps,
} from "../src/appRoute"
import { pageForRoute } from "../src/pageUsage"

const base = "https://moyai.example.com"
const parse = (path: string) => {
  const url = new URL(path, base)
  return parseAppRoute(url.pathname, url.search, url.hash)
}
/** The address the app settles on when `path` is opened with nothing else in play. */
const canonical = (path: string) => appRouteUrl(parse(path))

test("every tab has one default route, one home URL and one usage page, and the three agree", () => {
  const tabs: Record<NavTab, [url: string, route: AppRoute, page: string]> = {
    sessions: ["/", { tab: "sessions", sessionId: null }, "home"],
    board: ["/board", { tab: "board", scope: { kind: "all" }, q: "", harnessId: null }, "board"],
    bots: ["/bots", { tab: "bots", outcomeId: null }, "bots"],
    automations: ["/automations", { tab: "automations", automationId: null, q: "" }, "automations"],
    notifications: ["/notifications", { tab: "notifications" }, "notifications"],
    artifacts: ["/artifacts", { tab: "artifacts", artifactId: null, q: "" }, "artifacts"],
    customizations: ["/customizations/knowledge", { tab: "customizations", section: "knowledge", q: "" }, "knowledge"],
    settings: ["/settings", { tab: "settings", section: "profile" }, "settings"],
  }
  for (const [tab, [url, route, page]] of Object.entries(tabs) as Array<[NavTab, typeof tabs[NavTab]]>) {
    assert.deepEqual(defaultRoute(tab), route, tab)
    assert.equal(appRouteUrl(route), url, tab)
    assert.deepEqual(parse(url), route, tab)
    assert.equal(pageForRoute(route), page, tab)
    // A trailing slash is the same page.
    if (url !== "/") assert.deepEqual(parse(url + "/"), route, tab)
  }
})

test("every settings section has its own URL, and only Profile lives at /settings", () => {
  const sections = [
    "profile", "session-preferences", "personal-credentials", "usage", "people-and-access", "connections",
    "security-privacy", "gateway", "harnesses", "session-execution", "notifications",
  ] as const
  for (const section of sections) {
    const url = section === "profile" ? "/settings" : "/settings/" + section
    assert.equal(appRouteUrl({ tab: "settings", section }), url)
    assert.deepEqual(parse(url), { tab: "settings", section })
    assert.deepEqual(parse(url + "/"), { tab: "settings", section })
    assert.equal(pageForRoute({ tab: "settings", section }), "settings")
  }
  // Section names are matched exactly.
  for (const path of ["/settings/Usage", "/settings/usage%20", "/settings/gate", "/settings/."]) {
    assert.deepEqual(parse(path), { tab: "settings", section: "profile" }, path)
  }
})

test("settings only writes the parameters its section owns", () => {
  for (const peopleTab of ["users", "team-members", "teams", "roles", "sso"] as const) {
    const route: AppRoute = { tab: "settings", section: "people-and-access", peopleTab }
    assert.equal(appRouteUrl(route), "/settings/people-and-access?tab=" + peopleTab)
    assert.deepEqual(parse(appRouteUrl(route)), route)
  }
  // The shell reopens Settings with whatever it last held, including fields of another section and unset ones.
  assert.equal(appRouteUrl({ tab: "settings", section: "usage", peopleTab: "roles" }), "/settings/usage")
  assert.equal(appRouteUrl({ tab: "settings", section: "usage", provider: "github", workspace: true }), "/settings/usage")
  assert.equal(appRouteUrl({ tab: "settings", section: "people-and-access", peopleTab: undefined }), "/settings/people-and-access")
  assert.equal(appRouteUrl({ tab: "settings", section: "connections", provider: undefined, workspace: undefined }), "/settings/connections")
  assert.equal(appRouteUrl({ tab: "settings", section: "connections", workspace: true }), "/settings/connections")
  // A people tab or provider in the query of another section is not read.
  assert.deepEqual(parse("/settings/usage?tab=roles&provider=github&view=workspace&q=x"), { tab: "settings", section: "usage" })
  assert.deepEqual(parse("/settings/people-and-access?provider=github"), { tab: "settings", section: "people-and-access" })
  // Without a provider there is no workspace or account view to pick.
  assert.deepEqual(parse("/settings/connections?view=workspace"), { tab: "settings", section: "connections" })
  assert.deepEqual(parse("/settings/connections?view=account"), { tab: "settings", section: "connections" })
  // A provider opens its workspace view unless the link asks for the account view.
  for (const provider of ["github", "gitlab", "slack", "microsoft-teams"] as const) {
    assert.deepEqual(parse("/settings/connections?provider=" + provider), { tab: "settings", section: "connections", provider, workspace: true })
    assert.deepEqual(parse(`/settings/connections?provider=${provider}&view=account`), { tab: "settings", section: "connections", provider })
    // The old per-provider pages were workspace pages and stay so.
    assert.deepEqual(parse(`/settings/${provider}?view=account`), { tab: "settings", section: "connections", provider, workspace: true })
  }
})

test("ids in the path survive any character, and empty or dot ids mean no id", () => {
  const id = "a b/c?d#e&f=g%h+i.j ✨"
  const routes: AppRoute[] = [
    { tab: "sessions", sessionId: id },
    { tab: "automations", automationId: id, q: "" },
    { tab: "artifacts", artifactId: id, q: "" },
    { tab: "bots", outcomeId: id },
    { tab: "customizations", section: "skills", skillName: id, q: "" },
    { tab: "board", scope: { kind: "project", folderId: id }, q: id, harnessId: id },
  ]
  for (const route of routes) {
    const url = appRouteUrl(route)
    assert.deepEqual(parse(url), route, url)
    // The browser keeps the URL as written.
    const { pathname, search, hash } = new URL(url, base)
    assert.equal(pathname + search + hash, url)
  }
  for (const empty of [".", "..", "%2E", "%2E%2E", "%20", "%09%20", "%E0%A4%A"]) {
    assert.deepEqual(parseAppRoute("/sessions/" + empty), { tab: "sessions", sessionId: null }, empty)
    assert.deepEqual(parseAppRoute("/automations/" + empty), { tab: "automations", automationId: null, q: "" }, empty)
    assert.deepEqual(parseAppRoute("/artifacts/" + empty), { tab: "artifacts", artifactId: null, q: "" }, empty)
    assert.deepEqual(parseAppRoute("/outcomes/" + empty), { tab: "bots", outcomeId: null }, empty)
    assert.deepEqual(parseAppRoute("/customizations/skills/" + empty), { tab: "customizations", section: "skills", skillName: null, q: "" }, empty)
    assert.deepEqual(parseAppRoute("/skills/" + empty), { tab: "customizations", section: "skills", skillName: null, q: "" }, empty)
  }
  assert.deepEqual(parseAppRoute("/bots", "?outcome="), { tab: "bots", outcomeId: null })
  // Spaces around an id are kept as written, except around a session id, which is trimmed.
  assert.deepEqual(parseAppRoute("/automations/%20a%20"), { tab: "automations", automationId: " a ", q: "" })
  assert.deepEqual(parseAppRoute("/artifacts/%20a%20"), { tab: "artifacts", artifactId: " a ", q: "" })
  assert.deepEqual(parseAppRoute("/customizations/skills/%20a%20"), { tab: "customizations", section: "skills", skillName: " a ", q: "" })
  assert.deepEqual(parseAppRoute("/sessions/%20a%20"), { tab: "sessions", sessionId: "a" })
})

test("paths that are not a page, or go deeper than one, open a new session", () => {
  for (const path of [
    "", "/sessions/a/b", "/board/project-1", "/bots/out_1", "/automations/a/b", "/artifacts/a/b", "/settings/usage/extra",
    "/customizations/knowledge/extra", "/customizations/mcp/extra", "/customizations/agents/extra", "/customizations/skills/a/b",
    "/customizations/unknown", "/skills/a/b", "/outcomes/a/b", "/knowledge/extra", "/connections/github", "/connectors/extra",
    "/integrations/extra", "/Board", "/SETTINGS", "/Sessions/sess-1", "/board.html", "/api/sessions", "/index.html",
  ]) {
    assert.deepEqual(parseAppRoute(path, "?q=kept-nowhere"), { tab: "sessions", sessionId: null }, path)
  }
  // Only the pathname decides: a query or fragment never selects a page.
  assert.deepEqual(parseAppRoute("/", "?tab=settings&page=board", "#/board"), { tab: "sessions", sessionId: null })
})

test("each tab reads only its own query parameters and writes them in a fixed order", () => {
  for (const [path, url] of [
    ["/?q=x&outcome=o&project=p&harness=h", "/"],
    ["/sessions/s1?q=x&outcome=o", "/sessions/s1"],
    ["/bots?q=x&project=p&harness=h", "/bots"],
    ["/bots?outcome=o&q=x", "/bots?outcome=o"],
    ["/settings/usage?q=x&outcome=o", "/settings/usage"],
    ["/automations?q=x&outcome=o&project=p", "/automations?q=x"],
    ["/automations/a1?q=x", "/automations/a1?q=x"],
    ["/artifacts?q=x&harness=h", "/artifacts?q=x"],
    ["/artifacts/a1?q=x", "/artifacts/a1?q=x"],
    ["/artifacts?owner=ana", "/artifacts?q=from%3Aana"],
    ["/artifacts?owner=ana&q=from%3Aana", "/artifacts?q=from%3Aana+from%3Aana"],
    ["/customizations/knowledge?q=x&outcome=o", "/customizations/knowledge?q=x"],
    ["/customizations/agents?q=x&tab=connectors", "/customizations/agents?q=x"],
    ["/customizations/skills/helper?q=x", "/customizations/skills/helper"],
    ["/board?harness=h&q=x&view=unassigned", "/board?view=unassigned&q=x&harness=h"],
    ["/board?harness=h&q=x&project=p&view=unassigned", "/board?project=p&q=x&harness=h"],
    ["/board?q=a&q=b", "/board?q=a"],
    ["/board?Q=x&Harness=h", "/board"],
  ]) {
    assert.equal(canonical(path), url, path)
    // A canonical URL is stable.
    assert.equal(canonical(url), url, url)
  }
})

test("changing page keeps the fragment and unhandled sign-in returns, and drops everything else", () => {
  const current = { search: "?signin=failed&foo=1&q=old&bot_slack=a&bot_slack=b&github=connected&local", hash: "#top" }
  const carried = "github=connected&bot_slack=a&bot_slack=b&local=&signin=failed"
  const expected: Record<NavTab, string> = {
    sessions: "/?" + carried + "#top",
    board: "/board?" + carried + "#top",
    bots: "/bots?" + carried + "#top",
    automations: "/automations?" + carried + "#top",
    notifications: "/notifications?" + carried + "#top",
    artifacts: "/artifacts?" + carried + "#top",
    customizations: "/customizations/knowledge?" + carried + "#top",
    settings: "/settings?" + carried + "#top",
  }
  for (const [tab, url] of Object.entries(expected) as Array<[NavTab, string]>) {
    assert.equal(appRouteUrl(defaultRoute(tab), current), url, tab)
  }
  // The route's own parameters come first, then the returns in a fixed order whatever order they arrived in.
  assert.equal(
    appRouteUrl({ tab: "board", scope: { kind: "unassigned" }, q: "bug", harnessId: "codex" },
      { search: "?signin=a&local=b&bot_slack_error=c&bot_slack=d&slack_error=e&slack=f&gitlab_error=g&gitlab=h&github_error=i&github=j", hash: "" }),
    "/board?view=unassigned&q=bug&harness=codex&github=j&github_error=i&gitlab=h&gitlab_error=g&slack=f&slack_error=e&bot_slack=d&bot_slack_error=c&local=b&signin=a",
  )
  // A handled return is dropped, the others stay.
  assert.equal(appRouteUrl(defaultRoute("bots"), current, ["github", "signin"]), "/bots?bot_slack=a&bot_slack=b&local=#top")
  assert.equal(appRouteUrl(defaultRoute("bots"), current, ["github", "signin", "bot_slack", "local"]), "/bots#top")
  // With no current location there is nothing to carry.
  assert.equal(appRouteUrl(defaultRoute("bots")), "/bots")
  assert.equal(appRouteUrl(defaultRoute("bots"), { search: "", hash: "" }), "/bots")
})

test("1Password links are recognised by name in any spelling, and only where 1Password used to live", () => {
  const onePassword = { tab: "settings", section: "connections", provider: "onepassword", workspace: true }
  for (const name of [
    "onepassword", "1password", "OnePassword", "one-password", "one_password", "one%20password", "1-password",
    "shared-1password-vaults", "shared_onepassword_vaults", "1password-connection", "onepassword-vaults",
  ]) {
    assert.deepEqual(parse("/settings/" + name), onePassword, name)
    assert.deepEqual(parse("/settings/security-privacy#" + name), onePassword, name)
    assert.deepEqual(parse("/settings/telemetry?section=" + name), onePassword, name)
    assert.deepEqual(parse("/settings/cloud-access?" + name), onePassword, name)
  }
  for (const [path, section] of [
    ["/settings/usage#onepassword", "usage"], ["/settings/gateway?provider=onepassword", "gateway"],
    ["/settings/harnesses?onepassword", "harnesses"], ["/settings/security-privacy#targets", "security-privacy"],
    ["/settings/security-privacy?tab=passwords", "security-privacy"], ["/settings/security-privacy#onepasswords", "security-privacy"],
    ["/settings/personal-credentials#1password-keys", "personal-credentials"], ["/settings/password", "profile"],
  ]) {
    assert.deepEqual(parse(path), { tab: "settings", section }, path)
  }
  // The fragment that named 1Password is spent once Connections opens on it; any other fragment or page keeps it.
  const at = (hash: string) => ({ search: "", hash })
  const connections = "/settings/connections"
  assert.equal(appRouteUrl({ tab: "settings", section: "connections", provider: "onepassword", workspace: true }, at("#onepassword")),
    connections + "?provider=onepassword&view=workspace")
  assert.equal(appRouteUrl({ tab: "settings", section: "connections" }, at("#onepassword")), connections)
  assert.equal(appRouteUrl({ tab: "settings", section: "connections" }, at("#targets")), connections + "#targets")
  assert.equal(appRouteUrl({ tab: "settings", section: "connections", provider: "github" }, at("#onepassword")),
    connections + "?provider=github&view=account#onepassword")
  assert.equal(appRouteUrl({ tab: "settings", section: "security-privacy" }, at("#onepassword")), "/settings/security-privacy#onepassword")
  assert.equal(appRouteUrl(defaultRoute("board"), at("#onepassword")), "/board#onepassword")
})

test("a workspace grant is all apps, no apps, or exactly the apps it names", () => {
  const providers = ["github", "gitlab", "slack", "microsoft-teams", "onepassword"] as const
  for (const provider of providers) {
    assert.equal(canManageWorkspaceApp(true, provider), true)
    assert.equal(canManageWorkspaceApp(false, provider), false)
    assert.equal(canManageWorkspaceApp(new Set(), provider), false)
    assert.equal(canManageWorkspaceApp(new Set(["github", "slack"] as const), provider), provider === "github" || provider === "slack")
  }
  // With no app named, the question is whether any workspace app is open to the caller.
  assert.equal(canManageWorkspaceApp(true), true)
  assert.equal(canManageWorkspaceApp(false), false)
  assert.equal(canManageWorkspaceApp(new Set()), false)
  assert.equal(canManageWorkspaceApp(new Set(["slack"] as const)), true)
})

test("a workspace connection link opens the workspace view only for someone who may manage that app", () => {
  const grants: Array<[string, WorkspaceApps]> = [
    ["admin", true], ["member", false], ["no grants", new Set()],
    ["github manager", new Set(["github"] as const)], ["slack manager", new Set(["slack"] as const)],
  ]
  const read = (path: string, apps: WorkspaceApps) => readAppRoute(new URL(path, base), apps).route
  for (const [who, apps] of grants) {
    for (const provider of ["github", "gitlab", "slack", "microsoft-teams"] as const) {
      const allowed = canManageWorkspaceApp(apps, provider)
      const expected = { tab: "settings", section: "connections", provider, ...(allowed && { workspace: true }) }
      for (const path of [`/settings/connections?provider=${provider}&view=workspace`, `/settings/connections?provider=${provider}`,
        `/settings/${provider}`, `/connections?provider=${provider}&view=workspace`]) {
        assert.deepEqual(read(path, apps), expected, `${who}: ${path}`)
      }
      // The account view is open to everyone.
      assert.deepEqual(read(`/settings/connections?provider=${provider}&view=account`, apps),
        { tab: "settings", section: "connections", provider }, `${who}: ${provider} account`)
    }
    // 1Password has no account view, so without the grant the link lands on the Connections overview.
    assert.deepEqual(read("/settings/connections?provider=onepassword&view=workspace", apps),
      apps === true ? { tab: "settings", section: "connections", provider: "onepassword", workspace: true } : { tab: "settings", section: "connections" }, who)
    assert.deepEqual(read("/settings/security-privacy#onepassword", apps),
      apps === true ? { tab: "settings", section: "connections", provider: "onepassword", workspace: true } : { tab: "settings", section: "connections" }, who)
    // Nothing else is gated by the route: every other page and section parses the same for everyone.
    for (const path of ["/", "/board?view=unassigned", "/bots?outcome=o", "/automations/a", "/artifacts/a", "/customizations/mcp",
      "/settings/gateway", "/settings/session-execution", "/settings/people-and-access?tab=sso", "/settings/connections"]) {
      assert.deepEqual(read(path, apps), parse(path), `${who}: ${path}`)
    }
  }
})

test("an ordinary URL reports no sign-in return, and still marks the GitHub and GitLab ones as handled", () => {
  for (const apps of [true, false, new Set(["slack"] as const)]) {
    assert.deepEqual(readAppRoute(new URL("/board?q=bug", base), apps), {
      route: { tab: "board", scope: { kind: "all" }, q: "bug", harnessId: null },
      github: { result: null, error: null }, gitlab: { result: null, error: null }, slackError: null,
      consumed: ["github", "github_error", "gitlab", "gitlab_error"],
    })
  }
  // The fragment is optional, as React Router locations always have one but callers may not.
  assert.deepEqual(readAppRoute({ pathname: "/settings/security-privacy", search: "", hash: "#onepassword" }, true).route,
    { tab: "settings", section: "connections", provider: "onepassword", workspace: true })
  assert.deepEqual(readAppRoute({ pathname: "/settings/security-privacy", search: "" }, true).route,
    { tab: "settings", section: "security-privacy" })
})

test("a sign-in return overrides the page in the URL: GitHub first, then GitLab, then Slack for its managers", () => {
  const read = (path: string, apps: WorkspaceApps) => readAppRoute(new URL(path, base), apps)
  const connection = (provider: string, workspace = false) => ({ tab: "settings", section: "connections", provider, ...(workspace && { workspace: true }) })
  const both = read("/board?github=connected&gitlab=connected&slack=connected", true)
  assert.deepEqual(both.route, connection("github"))
  assert.deepEqual(both.github, { result: "connected", error: null })
  assert.deepEqual(both.gitlab, { result: "connected", error: null })
  assert.deepEqual(both.consumed, ["github", "github_error", "gitlab", "gitlab_error", "slack", "slack_error"])
  assert.deepEqual(read("/board?gitlab_error=denied&slack_error=denied", true).route, connection("gitlab"))
  assert.equal(read("/board?gitlab_error=denied&slack_error=denied", true).slackError, null)
  // GitLab has no workspace view to return to, whoever asks.
  assert.deepEqual(read("/?gitlab=connected&view=workspace", true).route, connection("gitlab"))
  // A GitHub App install returns to the workspace view only for someone who may manage GitHub.
  assert.deepEqual(read("/?github=installed", true).route, connection("github", true))
  assert.deepEqual(read("/?github=installed", new Set(["github"] as const)).route, connection("github", true))
  assert.deepEqual(read("/?github=installed", new Set(["slack"] as const)).route, connection("github"))
  assert.deepEqual(read("/?github=installed", false).route, connection("github"))
  // A Slack return is the workspace app's, so it is left alone, unconsumed, for anyone who cannot manage Slack.
  for (const apps of [false, new Set<never>(), new Set(["github"] as const)]) {
    const ignored = read("/bots?slack=connected&slack_error=denied", apps)
    assert.deepEqual(ignored.route, { tab: "bots", outcomeId: null })
    assert.equal(ignored.slackError, null)
    assert.deepEqual(ignored.consumed, ["github", "github_error", "gitlab", "gitlab_error"])
    assert.equal(appRouteUrl(ignored.route, new URL("/bots?slack=connected&slack_error=denied", base), ignored.consumed),
      "/bots?slack=connected&slack_error=denied")
  }
  for (const apps of [true, new Set(["slack"] as const)]) {
    const handled = read("/bots?slack=connected", apps)
    assert.deepEqual(handled.route, connection("slack", true))
    assert.deepEqual(handled.consumed, ["github", "github_error", "gitlab", "gitlab_error", "slack", "slack_error"])
    // An error stays in the URL until Settings has shown it.
    assert.deepEqual(read("/bots?slack_error=denied", apps).consumed, ["github", "github_error", "gitlab", "gitlab_error", "slack"])
  }
})

test("a route saved across sign-in is stored in canonical form, and one that is only the home page is not stored", () => {
  let saved: string | null = null
  const storage = {
    getItem: () => saved, setItem: (_key: string, value: string) => { saved = value }, removeItem: () => { saved = null },
  }
  for (const [path, stored] of [
    ["/settings/members", "/settings/people-and-access?tab=users"],
    ["/outcomes/out_1", "/bots?outcome=out_1"],
    ["/skills/helper?q=x", "/customizations/skills/helper"],
    ["/artifacts?owner=ana", "/artifacts?q=from%3Aana"],
    ["/board?q=bug&github=connected&signin=failed&local=1&bot_slack=ok#top", "/board?q=bug&github=connected&bot_slack=ok#top"],
    ["/#top", "/#top"],
  ]) {
    savePendingRoute(path, storage)
    assert.equal(saved, stored, path)
    assert.equal(consumePendingRoute("/", storage), stored, path)
    assert.equal(saved, null)
  }
  for (const home of ["/", "/sessions", "/made-up", "/board/extra", "/?signin=failed", "/?local"]) {
    savePendingRoute("/bots", storage)
    savePendingRoute(home, storage)
    assert.equal(saved, null, home)
  }
})

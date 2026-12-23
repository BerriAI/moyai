import assert from "node:assert/strict"
import test from "node:test"
import { appRouteUrl, consumePendingRoute, defaultRoute, parseAppRoute, readAppRoute, resolveSettingsSection, savePendingRoute, type AppRoute } from "../src/appRoute"
import { resolveBoardRoute } from "../src/components/kanbanState"

const base = "https://moyai.example.com"

test("all canonical pages and page filters round-trip through the URL", () => {
  const routes: Array<[string, AppRoute]> = [
    ["/", { tab: "sessions", sessionId: null }],
    ["/sessions/sess.1%2Fwith%20space", { tab: "sessions", sessionId: "sess.1/with space" }],
    ["/board", { tab: "board", scope: { kind: "all" }, layout: "board", q: "", harnessId: null }],
    ["/board?layout=list", { tab: "board", scope: { kind: "all" }, layout: "list", q: "", harnessId: null }],
    ["/board?layout=list&q=fix+%26+ship&harness=claude-code", {
      tab: "board", scope: { kind: "all" }, layout: "list", q: "fix & ship", harnessId: "claude-code",
    }],
    ["/board?view=unassigned", { tab: "board", scope: { kind: "unassigned" }, layout: "board", q: "", harnessId: null }],
    ["/board?project=folder%2F1&layout=list", { tab: "board", scope: { kind: "project", folderId: "folder/1" }, layout: "list", q: "", harnessId: null }],
    ["/customizations/knowledge", { tab: "customizations", section: "knowledge", q: "" }],
    ["/customizations/knowledge?q=helm", { tab: "customizations", section: "knowledge", q: "helm" }],
    ["/settings/connections?provider=microsoft-teams&view=workspace", { tab: "settings", section: "connections", provider: "microsoft-teams", workspace: true }],
    ["/settings/connections?provider=onepassword&view=workspace", { tab: "settings", section: "connections", provider: "onepassword", workspace: true }],
    ["/artifacts", { tab: "artifacts", artifactId: null, q: "", view: "mine" }],
    ["/artifacts/page%201?view=shared-by-me&q=plan", { tab: "artifacts", artifactId: "page 1", q: "plan", view: "shared-by-me" }],
    ["/bots", { tab: "bots", q: "", outcomeId: null, archived: false }],
    ["/bots?q=review", { tab: "bots", q: "review", outcomeId: null, archived: false }],
    ["/bots?view=archived&outcome=out_1", { tab: "bots", q: "", outcomeId: "out_1", archived: true }],
    ["/bots?outcome=out_1", { tab: "bots", q: "", outcomeId: "out_1", archived: false }],
    ["/customizations/skills", { tab: "customizations", section: "skills", skillName: null, q: "" }],
    ["/customizations/skills?q=helper", { tab: "customizations", section: "skills", skillName: null, q: "helper" }],
    ["/customizations/skills/v1.0-helper%2F%E2%9C%A8", { tab: "customizations", section: "skills", skillName: "v1.0-helper/✨", q: "" }],
    ["/settings/connections", { tab: "settings", section: "connections" }],
    ["/settings/connections?provider=github&view=account", { tab: "settings", section: "connections", provider: "github" }],
    ["/customizations/mcp", { tab: "customizations", section: "mcp", q: "" }],
    ["/customizations/mcp?q=tickets", { tab: "customizations", section: "mcp", q: "tickets" }],
    ["/settings", { tab: "settings", section: "profile" }],
  ]
  for (const [path, state] of routes) {
    const { pathname, search } = new URL(path, base)
    assert.deepEqual(parseAppRoute(pathname, search), state, path)
    assert.equal(appRouteUrl(state), path)
  }
  // Old person links become the search box's from: filter.
  assert.deepEqual(parseAppRoute("/artifacts", "?view=shared-with-me&owner=ana%40example.com&q=plan"),
    { tab: "artifacts", artifactId: null, q: "from:ana@example.com plan", view: "shared-with-me" })
  assert.deepEqual(parseAppRoute("/artifacts", "?view=manage&owner=ana"),
    { tab: "artifacts", artifactId: null, q: "from:ana", view: "manage" })
  assert.deepEqual(parseAppRoute("/outcomes/out_1"), { tab: "bots", q: "", outcomeId: "out_1", archived: false })
  assert.deepEqual(parseAppRoute("/outcomes"), { tab: "bots", q: "", outcomeId: null, archived: false })
  for (const section of [
    "personal-credentials", "usage", "people-and-access",
    "security-privacy", "gateway", "harnesses", "session-execution", "session-preferences",
  ]) {
    const path = "/settings/" + section
    assert.deepEqual(parseAppRoute(path), { tab: "settings", section })
    assert.equal(appRouteUrl(parseAppRoute(path)), path)
  }
})

test("former people settings links open the matching tab on People & access", () => {
  for (const [old, peopleTab] of [
    ["members", "users"], ["team", "team-members"], ["teams", "teams"], ["roles", "roles"], ["sso", "sso"],
  ]) {
    const route = parseAppRoute("/settings/" + old)
    const canonical = "/settings/people-and-access?tab=" + peopleTab
    assert.deepEqual(route, { tab: "settings", section: "people-and-access", peopleTab })
    assert.equal(appRouteUrl(route), canonical)
    const { pathname, search } = new URL(canonical, base)
    assert.deepEqual(parseAppRoute(pathname, search), route)
  }
  assert.equal(appRouteUrl(parseAppRoute("/settings/people-and-access", "?tab=unknown")), "/settings/people-and-access")
})

test("1Password deep links always select its workspace view and leave the old settings pages intact", () => {
  const canonical = "/settings/connections?provider=onepassword&view=workspace"
  for (const path of [
    "/settings/connections?provider=onepassword&view=account",
    "/connections?provider=onepassword",
    "/settings/onepassword",
    "/settings/security-privacy#onepassword",
    "/settings/security-privacy#onepassword-connection",
    "/settings/security-privacy?tab=1password",
    "/settings/security-privacy?section=shared-1password-vaults",
    "/settings/security-privacy?onepassword",
    "/settings/secrets#shared-1password-vaults",
    "/settings/personal-credentials?provider=onepassword",
  ]) {
    const url = new URL(path, base)
    const route = parseAppRoute(url.pathname, url.search, url.hash)
    assert.deepEqual(route, { tab: "settings", section: "connections", provider: "onepassword", workspace: true }, path)
    assert.equal(appRouteUrl(route, url), canonical, path)
  }
  const url = new URL("/settings/security-privacy?tab=telemetry#targets", base)
  assert.equal(appRouteUrl(parseAppRoute(url.pathname, url.search, url.hash), url), "/settings/security-privacy#targets")
})

test("canonicalization handles aliases, invalid values and conflicting parameters", () => {
  for (const [path, canonical] of [
    ["/sessions", "/"], ["/sessions/", "/"], ["/sessions/sess-1/", "/sessions/sess-1"],
    ["/sessions/%E0%A4%A", "/"], ["/sessions/%20%20", "/"], ["/sessions/a/extra", "/"],
    ["/unknown?q=ignore", "/"], ["/bots/unknown", "/"], ["/settings/feedback", "/settings"],
    ["/board/?view=all&q=&agent=", "/board"], ["/board?view=unknown&project=", "/board"],
    ["/board?layout=list&q=bug&agent=codex", "/board?layout=list&q=bug&harness=codex"],
    ["/board?agent=codex&harness=claude-code", "/board?harness=claude-code"],
    ["/board?harness=&agent=codex", "/board"],
    ["/board?view=attention&project=42", "/board?project=42"],
    ["/board?view=active&layout=unknown&q=triage", "/board?q=triage"],
    ["/automations?filter=paused&q=ping", "/bots"],
    ["/customizations", "/customizations/knowledge"],
    ["/integrations", "/settings/connections"], ["/integrations?q=tickets", "/customizations/mcp?q=tickets"],
    ["/integrations?tab=triggers&q=webhook", "/bots"], ["/settings/automation-triggers", "/bots"],
    ["/integrations?tab=connectors", "/customizations/mcp"], ["/integrations?tab=unknown", "/settings/connections"],
    ["/connectors", "/customizations/mcp"], ["/connectors?q=tickets", "/customizations/mcp?q=tickets"],
    ["/skills", "/customizations/skills"], ["/skills?q=check", "/customizations/skills?q=check"],
    ["/skills/%E0%A4%A?q=check", "/customizations/skills?q=check"], ["/skills/name/?q=list-only", "/customizations/skills/name"],
    ["/settings/profile", "/settings"], ["/settings/not-a-section", "/settings"], ["/settings/memory", "/settings"],
    ["/settings/knowledge", "/customizations/knowledge"], ["/settings/knowledge?q=helm", "/customizations/knowledge?q=helm"],
    ["/knowledge?q=helm", "/customizations/knowledge?q=helm"],
    ["/settings/session-defaults", "/settings/harnesses"],
    ["/settings/profiles", "/settings/session-preferences"],
    ["/settings/connections?provider=unknown", "/settings/connections"],
    ["/settings/connections?provider=microsoft-teams", "/settings/connections?provider=microsoft-teams&view=workspace"],
    ["/connections", "/settings/connections"],
    ["/connections?provider=github", "/settings/connections?provider=github&view=account"],
    ["/connections?provider=slack&view=workspace", "/settings/connections?provider=slack&view=workspace"],
    ["/settings/secrets", "/settings/personal-credentials"],
    ["/settings/cloud-access", "/settings/security-privacy"],
    ["/settings/telemetry", "/settings/security-privacy"],
    ["/settings/runtime", "/settings/session-execution"],
    ["/settings/sandboxes", "/settings/session-execution"],
    ["/bots/?q=one&q=two&unused=1", "/bots?q=one"],
  ]) {
    const { pathname, search } = new URL(path, base)
    assert.equal(appRouteUrl(parseAppRoute(pathname, search)), canonical, path)
  }
  assert.deepEqual(parseAppRoute("/made-up"), defaultRoute("sessions"))
  for (const legacy of ["github", "gitlab", "git", "slack", "microsoft-teams"]) {
    assert.deepEqual(parseAppRoute(`/settings/${legacy}`), { tab: "settings", section: "connections", provider: legacy === "git" ? "github" : legacy, workspace: true }, legacy)
  }
  for (const legacy of ["/settings/runtime", "/settings/sandboxes"]) {
    assert.deepEqual(parseAppRoute(legacy), { tab: "settings", section: "session-execution" }, legacy)
  }
})

test("OAuth returns choose the relevant connection and strip only consumed parameters", () => {
  for (const [path, isAdmin, canonical] of [
    ["/?github=connected", true, "/settings/connections?provider=github&view=account"],
    ["/?github=installed", true, "/settings/connections?provider=github&view=workspace"],
    ["/?github_error=denied", true, "/settings/connections?provider=github&view=account"],
    ["/?github_error=denied&view=workspace", true, "/settings/connections?provider=github&view=workspace"],
    ["/?github_error=denied&view=workspace", false, "/settings/connections?provider=github&view=account"],
    ["/?github_error=denied", false, "/settings/connections?provider=github&view=account"],
    ["/?github=connected&slack_error=denied", true, "/settings/connections?provider=github&view=account"],
    ["/settings/git?gitlab=connected", true, "/settings/connections?provider=gitlab&view=account"],
    ["/settings/git?gitlab_error=denied", false, "/settings/connections?provider=gitlab&view=account"],
    ["/?slack=connected", true, "/settings/connections?provider=slack&view=workspace"],
    ["/?slack_error=", true, "/settings/connections?provider=slack&view=workspace"],
    ["/?slack_error=denied", true, "/settings/connections?provider=slack&view=workspace&slack_error=denied"],
    ["/?slack_error=denied", false, "/?slack_error=denied"],
    ["/sessions/bot.1/?bot_slack_error=cancelled#top", false, "/sessions/bot.1?bot_slack_error=cancelled#top"],
    ["/sessions/bot.1/?bot_slack=connected", false, "/sessions/bot.1?bot_slack=connected"],
    ["/?local", true, "/?local="],
    ["/?signin=failed", false, "/?signin=failed"],
  ] as const) {
    const location = new URL(path, base)
    const { route, consumed } = readAppRoute(location, isAdmin)
    assert.equal(appRouteUrl(route, location, consumed), canonical, path)
  }
  assert.deepEqual(readAppRoute(new URL("/?github_error=denied", base), false).github, { result: null, error: "denied" })
  assert.deepEqual(readAppRoute(new URL("/settings/git?gitlab_error=denied", base), false).gitlab, { result: null, error: "denied" })
  assert.equal(readAppRoute(new URL("/?slack_error=denied", base), true).slackError, "denied")
  assert.equal(readAppRoute(new URL("/?slack_error=denied", base), false).slackError, null)
})

test("a scoped workspace grant opens only its own workspace apps", () => {
  const slackOnly = new Set(["slack"] as const)
  assert.equal(readAppRoute(new URL("/?slack_error=denied", base), slackOnly).slackError, "denied")
  assert.deepEqual(readAppRoute(new URL("/settings/connections?provider=slack&view=workspace", base), slackOnly).route,
    { tab: "settings", section: "connections", provider: "slack", workspace: true })
  assert.deepEqual(readAppRoute(new URL("/settings/connections?provider=github&view=workspace", base), slackOnly).route,
    { tab: "settings", section: "connections", provider: "github" })
  assert.deepEqual(readAppRoute(new URL("/settings/connections?provider=onepassword&view=workspace", base), slackOnly).route,
    { tab: "settings", section: "connections" })
})

test("Slack OAuth errors survive a reload until settings handles them", () => {
  const initial = new URL("/?slack_error=denied", base)
  const { route, consumed } = readAppRoute(initial, true)
  const reloaded = new URL(appRouteUrl(route, initial, consumed), base)
  const restored = readAppRoute(reloaded, true)
  assert.deepEqual(restored.route, { tab: "settings", section: "connections", provider: "slack", workspace: true })
  assert.equal(restored.slackError, "denied")
  assert.equal(appRouteUrl(restored.route, reloaded, ["slack_error"]), "/settings/connections?provider=slack&view=workspace")
})

test("a missing board project canonicalizes only after folders load and keeps filters", () => {
  const route = parseAppRoute("/board", "?project=42&q=triage&agent=codex")
  assert.equal(resolveBoardRoute(route, undefined), route)
  assert.equal(resolveBoardRoute(route, [{ id: "42" }]), route)
  assert.equal(appRouteUrl(resolveBoardRoute(route, [])), "/board?q=triage&harness=codex")
  assert.equal(appRouteUrl(resolveBoardRoute(route, [{ id: "other" }])), "/board?q=triage&harness=codex")
})

test("known settings sections fall back to profile when hidden for this account", () => {
  assert.equal(resolveSettingsSection("harnesses", ["profile", "harnesses"]), "harnesses")
  assert.equal(resolveSettingsSection("harnesses", ["profile", "usage"]), "profile")
  assert.equal(resolveSettingsSection("harnesses", []), "profile")
  assert.equal(resolveSettingsSection("security-privacy", ["profile", "personal-credentials"]), "profile")
  assert.equal(resolveSettingsSection("security-privacy", ["profile", "personal-credentials", "security-privacy"]), "security-privacy")
})

test("SSO round-trips the whole app route and consumes it only once", () => {
  const { storage } = memoryStorage()
  for (const path of [
    "/board?layout=list&q=triage&harness=codex", "/bots?q=triage",
    "/settings/harnesses", "/settings/people-and-access?tab=team-members", "/sessions/sess-123", "/customizations/skills/helper",
    "/customizations/knowledge?q=helm", "/customizations/mcp?q=tickets", "/settings/connections?provider=github&view=workspace",
  ]) {
    savePendingRoute(path, storage)
    assert.equal(consumePendingRoute("/", storage), path)
    assert.equal(consumePendingRoute("/", storage), null)
  }
  savePendingRoute("/board?layout=list&q=triage&agent=codex", storage)
  assert.equal(consumePendingRoute("/", storage), "/board?layout=list&q=triage&harness=codex")
  savePendingRoute("/integrations?tab=triggers", storage)
  assert.equal(consumePendingRoute("/", storage), "/bots")
  savePendingRoute("/settings/cloud-access#targets", storage)
  assert.equal(consumePendingRoute("/", storage), "/settings/security-privacy#targets")
  savePendingRoute("/settings/security-privacy#onepassword", storage)
  assert.equal(consumePendingRoute("/", storage), "/settings/connections?provider=onepassword&view=workspace")
  savePendingRoute("/board/?view=active&signin=failed&local", storage)
  assert.equal(consumePendingRoute("/", storage), "/board")
  savePendingRoute("/bots", storage)
  assert.equal(consumePendingRoute("/sessions/sess-123", storage), null)
  assert.equal(consumePendingRoute("/", storage), null)
})

function memoryStorage() {
  let value: string | null = null
  return {
    storage: {
      getItem: () => value,
      setItem: (_key: string, next: string) => { value = next },
      removeItem: () => { value = null },
    },
    setRaw: (next: string) => { value = next },
  }
}

test("SSO pending routes reject non-local targets both on save and on restore", () => {
  const { storage, setRaw } = memoryStorage()
  for (const path of ["https://other.example/bots", "//other.example/bots", "/\\other.example/bots", "/\t/other.example", "bots", " /bots"]) {
    savePendingRoute("/bots", storage)
    savePendingRoute(path, storage)
    assert.equal(consumePendingRoute("/", storage), null, path)
    setRaw(path)
    assert.equal(consumePendingRoute("/", storage), null, path)
  }
  const blocked = () => { throw new Error("Storage is blocked") }
  for (const unavailable of [null, { getItem: blocked, setItem: blocked, removeItem: blocked }]) {
    savePendingRoute("/bots", unavailable)
    assert.equal(consumePendingRoute("/", unavailable), null)
  }
})

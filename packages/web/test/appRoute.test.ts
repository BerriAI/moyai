import assert from "node:assert/strict"
import test from "node:test"
import { appRouteUrl, consumePendingRoute, defaultRoute, parseAppRoute, readAppRoute, resolveSettingsSection, savePendingRoute, type AppRoute } from "../src/appRoute"
import { resolveBoardRoute } from "../src/components/kanbanState"

const base = "https://moyai.example.com"

test("all canonical pages and page filters round-trip through the URL", () => {
  const routes: Array<[string, AppRoute]> = [
    ["/", { tab: "sessions", sessionId: null }],
    ["/sessions/sess.1%2Fwith%20space", { tab: "sessions", sessionId: "sess.1/with space" }],
    ["/board", { tab: "board", scope: { kind: "all" }, layout: "board", q: "", agent: null }],
    ["/board?layout=list", { tab: "board", scope: { kind: "all" }, layout: "list", q: "", agent: null }],
    ["/board?layout=list&q=fix+%26+ship&agent=claude-code", {
      tab: "board", scope: { kind: "all" }, layout: "list", q: "fix & ship", agent: "claude-code",
    }],
    ["/board?view=unassigned", { tab: "board", scope: { kind: "unassigned" }, layout: "board", q: "", agent: null }],
    ["/board?project=folder%2F1&layout=list", { tab: "board", scope: { kind: "project", folderId: "folder/1" }, layout: "list", q: "", agent: null }],
    ["/customizations/knowledge", { tab: "customizations", section: "knowledge", q: "" }],
    ["/customizations/knowledge?q=release", { tab: "customizations", section: "knowledge", q: "release" }],
    ["/bots", { tab: "bots", q: "", outcomeId: null, archived: false }],
    ["/bots?q=review", { tab: "bots", q: "review", outcomeId: null, archived: false }],
    ["/bots?view=archived&outcome=out_1", { tab: "bots", q: "", outcomeId: "out_1", archived: true }],
    ["/bots?outcome=out_1", { tab: "bots", q: "", outcomeId: "out_1", archived: false }],
    ["/customizations/skills", { tab: "customizations", section: "skills", skillName: null, q: "" }],
    ["/customizations/skills?q=helper", { tab: "customizations", section: "skills", skillName: null, q: "helper" }],
    ["/customizations/skills/v1.0-helper%2F%E2%9C%A8", { tab: "customizations", section: "skills", skillName: "v1.0-helper/✨", q: "" }],
    ["/customizations/mcp", { tab: "customizations", section: "mcp", q: "" }],
    ["/customizations/mcp?q=tickets", { tab: "customizations", section: "mcp", q: "tickets" }],
    ["/connections", { tab: "connections", category: "connections", q: "" }],
    ["/connections?tab=triggers&q=webhook", { tab: "connections", category: "triggers", q: "webhook" }],
    ["/settings", { tab: "settings", section: "profile" }],
  ]
  for (const [path, state] of routes) {
    const { pathname, search } = new URL(path, base)
    assert.deepEqual(parseAppRoute(pathname, search), state, path)
    assert.equal(appRouteUrl(state), path)
  }
  assert.deepEqual(parseAppRoute("/outcomes/out_1"), { tab: "bots", q: "", outcomeId: "out_1", archived: false })
  assert.deepEqual(parseAppRoute("/outcomes"), { tab: "bots", q: "", outcomeId: null, archived: false })
  for (const section of [
    "secrets", "usage", "team", "roles", "members", "teams", "sso", "slack", "microsoft-teams", "git",
    "cloud-access", "gateway", "harnesses", "profiles", "feedback",
  ]) {
    const path = "/settings/" + section
    assert.deepEqual(parseAppRoute(path), { tab: "settings", section })
    assert.equal(appRouteUrl(parseAppRoute(path)), path)
  }
})

test("canonicalization handles aliases, invalid values and conflicting parameters", () => {
  for (const [path, canonical] of [
    ["/sessions", "/"], ["/sessions/", "/"], ["/sessions/sess-1/", "/sessions/sess-1"],
    ["/sessions/%E0%A4%A", "/"], ["/sessions/%20%20", "/"], ["/sessions/a/extra", "/"],
    ["/unknown?q=ignore", "/"], ["/bots/unknown", "/"],
    ["/board/?view=all&q=&agent=", "/board"], ["/board?view=unknown&project=", "/board"],
    ["/board?view=attention&project=42", "/board?project=42"],
    ["/board?view=active&layout=unknown&q=triage", "/board?q=triage"],
    ["/automations?filter=paused&q=ping", "/bots"],
    ["/customizations", "/customizations/knowledge"], ["/customizations/mcp/extra", "/"],
    ["/settings/knowledge", "/customizations/knowledge"], ["/knowledge?q=release", "/customizations/knowledge?q=release"],
    ["/integrations?tab=connectors", "/customizations/mcp"], ["/integrations?tab=unknown", "/customizations/mcp"],
    ["/integrations", "/customizations/mcp"], ["/integrations?q=tickets", "/customizations/mcp?q=tickets"],
    ["/connectors", "/customizations/mcp"], ["/connectors?q=search+%26+ship", "/customizations/mcp?q=search+%26+ship"],
    ["/integrations?tab=triggers&q=webhook", "/connections?tab=triggers&q=webhook"],
    ["/skills", "/customizations/skills"], ["/skills?q=check", "/customizations/skills?q=check"],
    ["/skills/%E0%A4%A?q=check", "/customizations/skills?q=check"], ["/skills/name/?q=list-only", "/customizations/skills/name"],
    ["/settings/profile", "/settings"], ["/settings/not-a-section", "/settings"],
    ["/settings/session-defaults", "/settings/harnesses"],
    ["/bots/?q=one&q=two&unused=1", "/bots?q=one"],
  ]) {
    const { pathname, search } = new URL(path, base)
    assert.equal(appRouteUrl(parseAppRoute(pathname, search)), canonical, path)
  }
  assert.deepEqual(parseAppRoute("/made-up"), defaultRoute("sessions"))
  for (const legacy of ["/settings/github", "/settings/gitlab"]) {
    assert.deepEqual(parseAppRoute(legacy), { tab: "settings", section: "git" }, legacy)
  }
})

test("OAuth returns choose settings and strip only consumed parameters", () => {
  for (const [path, isAdmin, canonical] of [
    ["/?github=connected", true, "/settings/git"],
    ["/?github_error=denied", false, "/settings/git"],
    ["/?github=connected&slack_error=denied", true, "/settings/git"],
    ["/?slack=connected", true, "/settings/slack"],
    ["/?slack_error=", true, "/settings/slack"],
    ["/?slack_error=denied", true, "/settings/slack?slack_error=denied"],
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
  assert.equal(readAppRoute(new URL("/?slack_error=denied", base), true).slackError, "denied")
  assert.equal(readAppRoute(new URL("/?slack_error=denied", base), false).slackError, null)
})

test("Slack OAuth errors survive a reload until settings handles them", () => {
  const initial = new URL("/?slack_error=denied", base)
  const { route, consumed } = readAppRoute(initial, true)
  const reloaded = new URL(appRouteUrl(route, initial, consumed), base)
  const restored = readAppRoute(reloaded, true)
  assert.deepEqual(restored.route, { tab: "settings", section: "slack" })
  assert.equal(restored.slackError, "denied")
  assert.equal(appRouteUrl(restored.route, reloaded, ["slack_error"]), "/settings/slack")
})

test("a missing board project canonicalizes only after folders load and keeps filters", () => {
  const route = parseAppRoute("/board", "?project=42&q=triage&agent=codex")
  assert.equal(resolveBoardRoute(route, undefined), route)
  assert.equal(resolveBoardRoute(route, [{ id: "42" }]), route)
  assert.equal(appRouteUrl(resolveBoardRoute(route, [])), "/board?q=triage&agent=codex")
  assert.equal(appRouteUrl(resolveBoardRoute(route, [{ id: "other" }])), "/board?q=triage&agent=codex")
})

test("known settings sections fall back to profile when hidden for this account", () => {
  assert.equal(resolveSettingsSection("harnesses", ["profile", "harnesses"]), "harnesses")
  assert.equal(resolveSettingsSection("harnesses", ["profile", "usage"]), "profile")
  assert.equal(resolveSettingsSection("harnesses", []), "profile")
})

test("SSO round-trips the whole app route and consumes it only once", () => {
  const { storage } = memoryStorage()
  for (const path of [
    "/board?layout=list&q=triage&agent=codex", "/bots?q=triage",
    "/settings/harnesses", "/sessions/sess-123", "/customizations/skills/helper", "/connections?tab=triggers",
    "/customizations/mcp?q=tickets", "/customizations/knowledge",
  ]) {
    savePendingRoute(path, storage)
    assert.equal(consumePendingRoute("/", storage), path)
    assert.equal(consumePendingRoute("/", storage), null)
  }
  savePendingRoute("/connectors?q=tickets", storage)
  assert.equal(consumePendingRoute("/", storage), "/customizations/mcp?q=tickets")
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

import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { SessionSchema, type Session } from "@moyai/shared"
import { MemoryStore } from "../db/store.js"
import type { GatewaySpendFetcher } from "../gateway/spend.js"
import { hyphenatedPrefixes, mcpServerOfTool, rankToolUse } from "./tools.js"
import { MCP_PREFIXES_KEY, UsageAnalyticsService } from "./usage.js"

// Events are stamped when they are appended, so the fixture is laid out around the real clock.
const NOW = new Date()
const DAY = 86_400_000
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString()
const dayKey = (days: number) => daysAgo(days).slice(0, 10)
const utc = { timeZone: "UTC" }
const noSpend: GatewaySpendFetcher = { fetchSpend: async () => ({ source: "unavailable", entries: [] }) }
const admin = { id: "user-admin", email: "admin@example.com", name: "Alice Admin", role: "admin" as const, teamId: "team-core" }
const member = { id: "user-dev", email: "dev@example.com", name: "Bob Developer", role: "member" as const, teamId: "team-infra" }

function makeSession(overrides: Partial<Session> & { id: string; userId: string; createdAt: string }) {
  return SessionSchema.parse({
    title: `Session ${overrides.id}`,
    harnessId: "claude-code",
    blueprintId: "portable-default",
    modelId: "anthropic/claude-sonnet-4-6",
    lastActiveAt: overrides.createdAt,
    updatedAt: overrides.createdAt,
    ...overrides,
  })
}

async function seed() {
  const store = new MemoryStore()
  await store.createSession(makeSession({ id: "s-admin", userId: "user-admin", teamId: "team-core", createdAt: daysAgo(1) }))
  await store.createSession(makeSession({ id: "s-dev", userId: "user-dev", teamId: "team-infra", harnessId: "codex", createdAt: daysAgo(2) }))
  await store.createSession(makeSession({ id: "s-old", userId: "user-dev", teamId: "team-infra", createdAt: daysAgo(45) }))
  let call = 0
  const tool = (sessionId: string, name: string, payload: Record<string, unknown> = {}) =>
    store.appendEvent(sessionId, null, "tool_call", { callId: `call-${++call}`, name, input: {}, ...payload })
  // The memory store keeps the event it returns, so its time can be moved.
  const on = async (days: number, event: Promise<{ createdAt: string }>) => { (await event).createdAt = daysAgo(days) }

  await tool("s-admin", "mcp__litellm__linear-list_issues")
  await tool("s-admin", "mcp__litellm__linear-get_issue")
  // The same call is stored again when its details update.
  await tool("s-admin", "mcp__litellm__linear-get_issue", { callId: "call-2" })
  await tool("s-admin", "mcp__litellm__google_drive-search")
  await tool("s-admin", "Computer · browser")
  await tool("s-admin", "mcp__moyai__open_pull_request")
  await tool("s-admin", "Bash")
  // A transcript copied from another session is not this session's usage.
  await tool("s-admin", "mcp__litellm__linear-list_issues", { sourceRunId: "run-elsewhere" })
  await store.appendEvent("s-admin", null, "skill_loaded", { name: "ydrive" })
  await store.appendEvent("s-admin", null, "skill_loaded", { name: "ydrive" })

  await on(2, tool("s-dev", "litellm: linear-list_issues"))
  await tool("s-dev", "litellm: litellm_publish_files")
  await tool("s-dev", "moyai: github_view_pr")
  await tool("s-dev", "Run command: ls")
  await store.appendEvent("s-dev", null, "skill_loaded", { name: "ydrive" })
  await on(2, store.appendEvent("s-dev", null, "skill_loaded", { name: "botloop" }))

  // An old session that is still in use: one call long ago, one today.
  await on(40, tool("s-old", "mcp__litellm__notion-search"))
  await on(40, store.appendEvent("s-old", null, "skill_loaded", { name: "release-notes" }))
  await tool("s-old", "mcp__litellm__linear-list_issues")
  return store
}

const servers = async () => [
  { id: "srv-1", name: "Linear", logoUrl: "https://gateway.example/linear.svg" },
  { id: "srv-2", name: "Google Drive" },
]

describe("mcpServerOfTool", () => {
  it("reads the server from both harness spellings and ignores harness tools", () => {
    assert.deepEqual(mcpServerOfTool("mcp__litellm__granola-get_meetings"), { id: "granola", name: "granola", source: "gateway" })
    assert.deepEqual(mcpServerOfTool("litellm: grafana-query_prometheus"), { id: "grafana", name: "grafana", source: "gateway" })
    assert.deepEqual(mcpServerOfTool("mcp__litellm__litellm_publish_files"), { id: "litellm", name: "LiteLLM", source: "gateway" })
    assert.deepEqual(mcpServerOfTool("mcp__slack_files__upload"), { id: "slack_files", name: "Slack files", source: "builtin" })
    assert.deepEqual(mcpServerOfTool("mcp__custom__do_thing"), { id: "custom", name: "custom", source: "builtin" })
    for (const name of ["Bash", "Read", "Run command: ls", "notes: todo.md", "mcp__litellm__", ""]) {
      assert.equal(mcpServerOfTool(name), undefined, name)
    }
  })

  it("reads the names the runner saves for computer calls and the dot spelling", () => {
    const computer = { id: "computer", name: "Computer", source: "builtin" }
    for (const name of ["Computer · browser", "Computer · request_handoff", "Computer", "mcp__computer__capture"]) {
      assert.deepEqual(mcpServerOfTool(name), computer, name)
    }
    assert.deepEqual(mcpServerOfTool("skills · load_skill"), { id: "skills", name: "Skills", source: "builtin" })
    assert.equal(mcpServerOfTool("Notes · draft"), undefined)
  })

  it("groups by the tool name alone, and takes only the name and logo from the viewer's gateway list", async () => {
    const known = await servers()
    assert.deepEqual(mcpServerOfTool("mcp__litellm__linear-get_issue", known), {
      id: "linear", name: "Linear", source: "gateway", logoUrl: "https://gateway.example/linear.svg",
    })
    assert.deepEqual(mcpServerOfTool("mcp__litellm__google_drive-search-all", known), { id: "google_drive", name: "Google Drive", source: "gateway" })
    assert.equal(mcpServerOfTool("mcp__litellm__google_drive-search-all")?.id, "google_drive")
  })

  it("keeps a hyphenated server name whole once the workspace knows it", () => {
    const hyphenated = hyphenatedPrefixes([{ name: "Google-Drive" }, { name: "google-calendar" }, { name: "google" }, { name: "Linear" }])
    assert.deepEqual(hyphenated, ["google-drive", "google-calendar"])
    const id = (tool: string) => mcpServerOfTool("mcp__litellm__" + tool, [], hyphenated)?.id
    assert.equal(id("google-drive-search"), "google-drive")
    assert.equal(id("google-calendar-list_events"), "google-calendar")
    assert.equal(id("google-search"), "google")
    assert.equal(id("notion-notion-search"), "notion")
    // Without the list the name ends at the first hyphen.
    assert.equal(mcpServerOfTool("mcp__litellm__google-drive-search")?.id, "google")
  })
})

describe("rankToolUse", () => {
  it("skips sessions outside the view and empty counts", () => {
    const ranked = rankToolUse([
      { sessionId: "in", kind: "tool_call", name: "mcp__litellm__linear-a", day: "2026-04-02", count: 2 },
      { sessionId: "out", kind: "tool_call", name: "mcp__litellm__linear-a", day: "2026-04-02", count: 9 },
      { sessionId: "in", kind: "tool_call", name: "mcp__litellm__linear-a", day: "2026-03-31", count: 5 },
      { sessionId: "in", kind: "skill_loaded", name: "ydrive", day: "2026-04-02", count: 0 },
    ], new Map([["in", "user-1"]]), ["2026-04-01", "2026-04-02"])
    assert.deepEqual(ranked.mcps.map(row => [row.id, row.callsCount, row.shareOfCalls]), [["linear", 2, 1]])
    assert.deepEqual(ranked.skills, [])
    assert.deepEqual(ranked.daily, [
      { date: "2026-04-01", mcpCalls: {}, skillLoads: {}, mcpsToDate: 0, skillsToDate: 0 },
      { date: "2026-04-02", mcpCalls: { linear: 2 }, skillLoads: {}, mcpsToDate: 1, skillsToDate: 0 },
    ])
  })

  it("counts skills and servers whose names are inherited object properties", () => {
    const ranked = rankToolUse([
      { sessionId: "s", kind: "skill_loaded", name: "constructor", day: "2026-04-01", count: 2 },
      { sessionId: "s", kind: "skill_loaded", name: "constructor", day: "2026-04-01", count: 1 },
      { sessionId: "s", kind: "tool_call", name: "mcp__litellm__toString-run", day: "2026-04-01", count: 4 },
    ], new Map([["s", "user-1"]]), ["2026-04-01"])
    assert.deepEqual(ranked.daily[0].skillLoads, { constructor: 3 })
    assert.deepEqual(ranked.daily[0].mcpCalls, { tostring: 4 })
    assert.equal(ranked.skills[0].callsCount, 3)
  })

  it("keeps a connector apart from a built-in server of the same name", () => {
    const ranked = rankToolUse([
      { sessionId: "s", kind: "tool_call", name: "mcp__litellm__slack-post_message", day: "2026-04-01", count: 3 },
      { sessionId: "s", kind: "tool_call", name: "mcp__slack__reply", day: "2026-04-01", count: 1 },
    ], new Map([["s", "user-1"]]), ["2026-04-01"])
    assert.deepEqual(ranked.mcps.map(row => [row.key, row.id, row.source, row.callsCount]), [
      ["slack", "slack", "gateway", 3], ["builtin:slack", "slack", "builtin", 1],
    ])
    assert.deepEqual(ranked.daily[0].mcpCalls, { slack: 3, "builtin:slack": 1 })
  })
})

describe("UsageAnalyticsService MCP and skill rankings", () => {
  it("ranks MCP servers and skills with calls, sessions, users and share", async () => {
    const service = new UsageAnalyticsService(await seed(), noSpend, () => NOW, undefined, servers)
    const report = await service.getUsage(admin, { days: 7, scope: "all", refresh: false, ...utc })

    assert.deepEqual(report.mcps.map(row => [row.name, row.source, row.callsCount, row.sessionsCount, row.usersCount]), [
      ["Linear", "gateway", 4, 3, 2],
      ["Moyai GitHub tools", "builtin", 2, 2, 2],
      ["Computer", "builtin", 1, 1, 1],
      ["Google Drive", "gateway", 1, 1, 1],
      ["LiteLLM", "gateway", 1, 1, 1],
    ])
    assert.equal(report.mcps[0].logoUrl, "https://gateway.example/linear.svg")
    assert.equal(report.mcps[0].shareOfCalls, 4 / 9)

    // One point per day of the range. The older session's call today counts, its call 40 days ago does not.
    assert.equal(report.toolsDaily.length, 7)
    const byDate = new Map(report.toolsDaily.map(point => [point.date, point]))
    assert.deepEqual(byDate.get(dayKey(2)), {
      date: dayKey(2), mcpCalls: { linear: 1 }, skillLoads: { botloop: 1 }, mcpsToDate: 1, skillsToDate: 1,
    })
    assert.deepEqual(byDate.get(dayKey(1)), { date: dayKey(1), mcpCalls: {}, skillLoads: {}, mcpsToDate: 1, skillsToDate: 1 })
    assert.deepEqual(byDate.get(dayKey(0)), {
      date: dayKey(0),
      mcpCalls: { linear: 3, google_drive: 1, "builtin:computer": 1, "builtin:moyai": 2, litellm: 1 },
      skillLoads: { ydrive: 3 },
      mcpsToDate: 5, skillsToDate: 2,
    })
    assert.equal(report.toolsDaily[0].mcpsToDate, 0)
    assert.ok(Math.abs(report.mcps.reduce((sum, row) => sum + row.shareOfCalls, 0) - 1) < 1e-9)

    assert.deepEqual(report.skills.map(row => [row.name, row.callsCount, row.sessionsCount, row.usersCount, row.shareOfCalls]), [
      ["ydrive", 3, 2, 2, 0.75],
      ["botloop", 1, 1, 1, 0.25],
    ])
  })

  it("follows the date range and the team and harness filters", async () => {
    const service = new UsageAnalyticsService(await seed(), noSpend, () => NOW, undefined, servers)
    const wide = await service.getUsage(admin, { days: 90, scope: "all", refresh: false, ...utc })
    assert.ok(wide.mcps.some(row => row.id === "notion"))
    assert.ok(wide.skills.some(row => row.id === "release-notes"))

    const team = await service.getUsage(admin, { days: 7, scope: "all", teamId: "team-infra", refresh: false, ...utc })
    assert.deepEqual(team.mcps.map(row => [row.id, row.callsCount]), [["linear", 2], ["litellm", 1], ["moyai", 1]])
    assert.deepEqual(team.skills.map(row => row.id), ["botloop", "ydrive"])

    const harness = await service.getUsage(admin, { days: 7, scope: "all", harnessId: "claude-code", refresh: false, ...utc })
    assert.deepEqual(harness.skills.map(row => [row.id, row.callsCount]), [["ydrive", 2]])
  })

  it("shows people without usage.view-all only their own sessions' tools", async () => {
    const service = new UsageAnalyticsService(await seed(), noSpend, () => NOW, undefined, servers)
    const report = await service.getUsage(member, { days: 7, scope: "all", refresh: false, ...utc })
    assert.equal(report.scope.effective, "mine")
    assert.deepEqual(report.mcps.map(row => [row.id, row.callsCount, row.usersCount]), [["linear", 2, 1], ["litellm", 1, 1], ["moyai", 1, 1]])
    assert.deepEqual(report.skills.map(row => [row.id, row.callsCount]), [["botloop", 1], ["ydrive", 1]])
  })

  it("leaves incognito sessions out for everyone but their owner, and for an agent acting as the owner", async () => {
    const store = await seed()
    await store.createSession(makeSession({ id: "s-private", userId: "user-dev", teamId: "team-infra", incognito: true, createdAt: daysAgo(1) }))
    await store.appendEvent("s-private", null, "tool_call", { callId: "private-1", name: "mcp__litellm__stripe-list_invoices", input: {} })
    await store.appendEvent("s-private", null, "skill_loaded", { name: "private-skill" })
    const service = new UsageAnalyticsService(store, noSpend, () => NOW, undefined, servers)
    const query = { days: 7 as const, scope: "all" as const, refresh: false, ...utc }
    const ids = (report: Awaited<ReturnType<typeof service.getUsage>>) =>
      [report.mcps.some(row => row.id === "stripe"), report.skills.some(row => row.id === "private-skill")]

    const others = await service.getUsage(admin, query)
    assert.deepEqual(ids(others), [false, false])
    assert.deepEqual(others.mcps.find(row => row.id === "linear")?.callsCount, 4)
    assert.deepEqual(ids(await service.getUsage(member, query)), [true, true])
    assert.deepEqual(ids(await service.getUsage(member, query, true)), [false, false])
  })

  it("still ranks when the gateway's connector list is unavailable", async () => {
    const service = new UsageAnalyticsService(await seed(), noSpend, () => NOW, undefined, async () => { throw new Error("gateway down") })
    const report = await service.getUsage(admin, { days: 7, scope: "all", refresh: false, ...utc })
    const listed = await new UsageAnalyticsService(await seed(), noSpend, () => NOW, undefined, servers)
      .getUsage(admin, { days: 7, scope: "all", refresh: false, ...utc })
    const counts = (rows: typeof report.mcps) => rows.map(row => [row.id, row.callsCount, row.sessionsCount, row.shareOfCalls])
    assert.deepEqual(counts(report.mcps), counts(listed.mcps), "every viewer gets the same groups and counts")
    assert.deepEqual(report.mcps.map(row => [row.id, row.name]), [
      ["linear", "linear"], ["moyai", "Moyai GitHub tools"], ["computer", "Computer"], ["google_drive", "google_drive"], ["litellm", "LiteLLM"],
    ])
  })

  it("groups a hyphenated server the same for a viewer whose gateway list lacks it", async () => {
    const store = await seed()
    await store.appendEvent("s-dev", null, "tool_call", { callId: "hy-1", name: "litellm: google-drive-search", input: {} })
    await store.appendEvent("s-dev", null, "tool_call", { callId: "hy-2", name: "litellm: google-calendar-list", input: {} })
    const query = { days: 7 as const, scope: "all" as const, refresh: false, ...utc }
    const ids = (report: { mcps: { id: string }[] }) => report.mcps.map(row => row.id).filter(id => id.startsWith("google")).sort()

    const blind = new UsageAnalyticsService(store, noSpend, () => NOW, undefined, async () => [])
    assert.deepEqual(ids(await blind.getUsage(member, query)), ["google"], "nobody has listed them yet")
    const sighted = new UsageAnalyticsService(store, noSpend, () => NOW, undefined, async () => [
      { id: "a", name: "google-drive" }, { id: "b", name: "google-calendar" },
    ])
    assert.deepEqual(ids(await sighted.getUsage(admin, query)), ["google-calendar", "google-drive", "google_drive"])
    assert.deepEqual(ids(await blind.getUsage(member, query)), ["google-calendar", "google-drive"])
    assert.deepEqual(ids(await blind.getUsage(admin, query)), ["google-calendar", "google-drive", "google_drive"])
  })

  it("keeps the hyphenated names two viewers learn at the same time, and the shared list when a save fails", async () => {
    const store = await seed()
    const query = { days: 7 as const, scope: "all" as const, refresh: false, ...utc }
    const seeing = (name: string) => new UsageAnalyticsService(store, noSpend, () => NOW, undefined, async () => [{ id: name, name }])
    await Promise.all([seeing("google-drive").getUsage(admin, query), seeing("google-calendar").getUsage(member, query)])
    const saved = async () => [...(await store.getSetting(MCP_PREFIXES_KEY))!.value.prefixes as string[]].sort()
    assert.deepEqual(await saved(), ["google-calendar", "google-drive"])

    await store.appendEvent("s-admin", null, "tool_call", { callId: "hy-3", name: "mcp__litellm__google-drive-search", input: {} })
    await store.appendEvent("s-admin", null, "tool_call", { callId: "hy-4", name: "mcp__litellm__my-tool-run", input: {} })
    store.withSettingLock = async () => { throw new Error("database down") }
    const report = await seeing("my-tool").getUsage(admin, query)
    assert.deepEqual(report.mcps.map(row => row.id).filter(id => /^(google-|my)/.test(id)).sort(), ["google-drive", "my-tool"])
    assert.deepEqual(await saved(), ["google-calendar", "google-drive"])

    // Without the shared list the groups would differ, so a failed read is an error, not an empty list.
    store.getSetting = async key => { if (key === MCP_PREFIXES_KEY) throw new Error("database down"); return null }
    await assert.rejects(seeing("my-tool").getUsage(admin, query), /database down/)
  })

  it("counts one person once across their sign-in IDs", async () => {
    const store = await seed()
    await store.ensureUser({
      id: "user-admin", email: "admin@example.com", name: "Alice Admin", role: "admin", teamId: "team-core",
      passwordHash: null, disabled: false, sessionEpoch: 1, grantIds: ["user-dev"],
      createdAt: "2026-01-01T00:00:00.000Z", lastSignInAt: null,
    })
    const service = new UsageAnalyticsService(store, noSpend, () => NOW, undefined, servers)
    const report = await service.getUsage(admin, { days: 7, scope: "all", refresh: false, ...utc })
    assert.deepEqual(report.mcps.find(row => row.id === "linear"), {
      key: "linear", id: "linear", name: "Linear", source: "gateway", logoUrl: "https://gateway.example/linear.svg",
      callsCount: 4, sessionsCount: 3, usersCount: 1, shareOfCalls: 4 / 9,
    })
  })
})

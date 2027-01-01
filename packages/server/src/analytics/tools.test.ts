import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { SessionSchema, type Session } from "@moyai/shared"
import { MemoryStore } from "../db/store.js"
import type { GatewaySpendFetcher } from "../gateway/spend.js"
import { mcpServerOfTool, rankToolUse } from "./tools.js"
import { UsageAnalyticsService } from "./usage.js"

const NOW = new Date("2026-04-15T12:00:00.000Z")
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
  await store.createSession(makeSession({ id: "s-admin", userId: "user-admin", teamId: "team-core", createdAt: "2026-04-14T10:00:00.000Z" }))
  await store.createSession(makeSession({ id: "s-dev", userId: "user-dev", teamId: "team-infra", harnessId: "codex", createdAt: "2026-04-13T10:00:00.000Z" }))
  await store.createSession(makeSession({ id: "s-old", userId: "user-dev", teamId: "team-infra", createdAt: "2026-03-01T10:00:00.000Z" }))
  let call = 0
  const tool = (sessionId: string, name: string, payload: Record<string, unknown> = {}) =>
    store.appendEvent(sessionId, null, "tool_call", { callId: `call-${++call}`, name, input: {}, ...payload })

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

  await tool("s-dev", "litellm: linear-list_issues")
  await tool("s-dev", "litellm: litellm_publish_files")
  await tool("s-dev", "moyai: github_view_pr")
  await tool("s-dev", "Run command: ls")
  await store.appendEvent("s-dev", null, "skill_loaded", { name: "ydrive" })
  await store.appendEvent("s-dev", null, "skill_loaded", { name: "botloop" })

  await tool("s-old", "mcp__litellm__notion-search")
  await store.appendEvent("s-old", null, "skill_loaded", { name: "release-notes" })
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
})

describe("rankToolUse", () => {
  it("skips sessions outside the view and empty counts", () => {
    const ranked = rankToolUse([
      { sessionId: "in", kind: "tool_call", name: "mcp__litellm__linear-a", count: 2 },
      { sessionId: "out", kind: "tool_call", name: "mcp__litellm__linear-a", count: 9 },
      { sessionId: "in", kind: "skill_loaded", name: "ydrive", count: 0 },
    ], new Map([["in", "user-1"]]))
    assert.deepEqual(ranked.mcps.map(row => [row.id, row.callsCount, row.shareOfCalls]), [["linear", 2, 1]])
    assert.deepEqual(ranked.skills, [])
  })
})

describe("UsageAnalyticsService MCP and skill rankings", () => {
  it("ranks MCP servers and skills with calls, sessions, users and share", async () => {
    const service = new UsageAnalyticsService(await seed(), noSpend, () => NOW, undefined, servers)
    const report = await service.getUsage(admin, { days: 7, scope: "all", refresh: false })

    assert.deepEqual(report.mcps.map(row => [row.name, row.source, row.callsCount, row.sessionsCount, row.usersCount]), [
      ["Linear", "gateway", 3, 2, 2],
      ["Moyai GitHub tools", "builtin", 2, 2, 2],
      ["Computer", "builtin", 1, 1, 1],
      ["Google Drive", "gateway", 1, 1, 1],
      ["LiteLLM", "gateway", 1, 1, 1],
    ])
    assert.equal(report.mcps[0].logoUrl, "https://gateway.example/linear.svg")
    assert.equal(report.mcps[0].shareOfCalls, 3 / 8)
    assert.ok(Math.abs(report.mcps.reduce((sum, row) => sum + row.shareOfCalls, 0) - 1) < 1e-9)

    assert.deepEqual(report.skills.map(row => [row.name, row.callsCount, row.sessionsCount, row.usersCount, row.shareOfCalls]), [
      ["ydrive", 3, 2, 2, 0.75],
      ["botloop", 1, 1, 1, 0.25],
    ])
  })

  it("follows the date range and the team and harness filters", async () => {
    const service = new UsageAnalyticsService(await seed(), noSpend, () => NOW, undefined, servers)
    const wide = await service.getUsage(admin, { days: 90, scope: "all", refresh: false })
    assert.ok(wide.mcps.some(row => row.id === "notion"))
    assert.ok(wide.skills.some(row => row.id === "release-notes"))

    const team = await service.getUsage(admin, { days: 7, scope: "all", teamId: "team-infra", refresh: false })
    assert.deepEqual(team.mcps.map(row => [row.id, row.callsCount]), [["linear", 1], ["litellm", 1], ["moyai", 1]])
    assert.deepEqual(team.skills.map(row => row.id), ["botloop", "ydrive"])

    const harness = await service.getUsage(admin, { days: 7, scope: "all", harnessId: "claude-code", refresh: false })
    assert.deepEqual(harness.skills.map(row => [row.id, row.callsCount]), [["ydrive", 2]])
  })

  it("shows people without usage.view-all only their own sessions' tools", async () => {
    const service = new UsageAnalyticsService(await seed(), noSpend, () => NOW, undefined, servers)
    const report = await service.getUsage(member, { days: 7, scope: "all", refresh: false })
    assert.equal(report.scope.effective, "mine")
    assert.deepEqual(report.mcps.map(row => [row.id, row.callsCount, row.usersCount]), [["linear", 1, 1], ["litellm", 1, 1], ["moyai", 1, 1]])
    assert.deepEqual(report.skills.map(row => [row.id, row.callsCount]), [["botloop", 1], ["ydrive", 1]])
  })

  it("leaves incognito sessions out for everyone but their owner, and for an agent acting as the owner", async () => {
    const store = await seed()
    await store.createSession(makeSession({ id: "s-private", userId: "user-dev", teamId: "team-infra", incognito: true, createdAt: "2026-04-14T09:00:00.000Z" }))
    await store.appendEvent("s-private", null, "tool_call", { callId: "private-1", name: "mcp__litellm__stripe-list_invoices", input: {} })
    await store.appendEvent("s-private", null, "skill_loaded", { name: "private-skill" })
    const service = new UsageAnalyticsService(store, noSpend, () => NOW, undefined, servers)
    const query = { days: 7 as const, scope: "all" as const, refresh: false }
    const ids = (report: Awaited<ReturnType<typeof service.getUsage>>) =>
      [report.mcps.some(row => row.id === "stripe"), report.skills.some(row => row.id === "private-skill")]

    const others = await service.getUsage(admin, query)
    assert.deepEqual(ids(others), [false, false])
    assert.deepEqual(others.mcps.find(row => row.id === "linear")?.callsCount, 3)
    assert.deepEqual(ids(await service.getUsage(member, query)), [true, true])
    assert.deepEqual(ids(await service.getUsage(member, query, true)), [false, false])
  })

  it("still ranks when the gateway's connector list is unavailable", async () => {
    const service = new UsageAnalyticsService(await seed(), noSpend, () => NOW, undefined, async () => { throw new Error("gateway down") })
    const report = await service.getUsage(admin, { days: 7, scope: "all", refresh: false })
    const listed = await new UsageAnalyticsService(await seed(), noSpend, () => NOW, undefined, servers)
      .getUsage(admin, { days: 7, scope: "all", refresh: false })
    const counts = (rows: typeof report.mcps) => rows.map(row => [row.id, row.callsCount, row.sessionsCount, row.shareOfCalls])
    assert.deepEqual(counts(report.mcps), counts(listed.mcps), "every viewer gets the same groups and counts")
    assert.deepEqual(report.mcps.map(row => [row.id, row.name]), [
      ["linear", "linear"], ["moyai", "Moyai GitHub tools"], ["computer", "Computer"], ["google_drive", "google_drive"], ["litellm", "LiteLLM"],
    ])
  })

  it("counts one person once across their sign-in IDs", async () => {
    const store = await seed()
    await store.ensureUser({
      id: "user-admin", email: "admin@example.com", name: "Alice Admin", role: "admin", teamId: "team-core",
      passwordHash: null, disabled: false, sessionEpoch: 1, grantIds: ["user-dev"],
      createdAt: "2026-01-01T00:00:00.000Z", lastSignInAt: null,
    })
    const service = new UsageAnalyticsService(store, noSpend, () => NOW, undefined, servers)
    const report = await service.getUsage(admin, { days: 7, scope: "all", refresh: false })
    assert.deepEqual(report.mcps.find(row => row.id === "linear"), {
      id: "linear", name: "Linear", source: "gateway", logoUrl: "https://gateway.example/linear.svg",
      callsCount: 3, sessionsCount: 2, usersCount: 1, shareOfCalls: 3 / 8,
    })
  })
})

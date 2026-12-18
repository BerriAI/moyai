import assert from "node:assert/strict"
import { createServer as createHttpServer } from "node:http"
import type { AddressInfo } from "node:net"
import { describe, it } from "node:test"
import Fastify from "fastify"
import { RunSchema, SessionSchema, type Session } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { GatewaySpendClient, type GatewaySpendFetcher } from "../gateway/spend.js"
import { UsageAnalyticsService } from "./usage.js"
import { registerAnalyticsRoutes } from "../routes/analytics.js"
import { PullRequestReviewLoop } from "../runtime/pr-review-loop.js"

const NOW = new Date("2026-04-15T12:00:00.000Z")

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

async function seedAnalyticsFixture() {
  const store = new MemoryStore()
  await store.ensureUser({
    id: "user-admin",
    email: "admin@example.com",
    name: "Alice Admin",
    role: "admin",
    teamId: "team-core",
    passwordHash: null,
    disabled: false,
    sessionEpoch: 1,
    grantIds: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    lastSignInAt: null,
  })
  await store.ensureUser({
    id: "user-dev",
    email: "dev@example.com",
    name: "Bob Developer",
    role: "member",
    teamId: "team-infra",
    passwordHash: null,
    disabled: false,
    sessionEpoch: 1,
    grantIds: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    lastSignInAt: null,
  })

  // Current 7-day window: 2026-04-09 .. 2026-04-15
  await store.createSession(makeSession({
    id: "sess-1",
    title: "Add billing webhook",
    userId: "user-admin",
    teamId: "team-core",
    harnessId: "claude-code",
    modelId: "anthropic/claude-sonnet-4-6",
    createdAt: "2026-04-14T10:00:00.000Z",
  }))
  await store.createSession(makeSession({
    id: "sess-2",
    title: "Nightly dependency bump",
    userId: "user-dev",
    teamId: "team-infra",
    harnessId: "codex",
    modelId: "openai/gpt-5.4",
    automationId: "auto-deps",
    createdAt: "2026-04-13T08:00:00.000Z",
  }))
  await store.createSession(makeSession({
    id: "sess-3",
    title: "Triage flaky test",
    userId: "user-dev",
    teamId: "team-infra",
    harnessId: "claude-code",
    modelId: "anthropic/claude-sonnet-4-6",
    botId: "bot-triage",
    createdAt: "2026-04-12T15:00:00.000Z",
  }))

  // Previous 7-day window: 2026-04-02 .. 2026-04-08
  await store.createSession(makeSession({
    id: "sess-prev",
    title: "Earlier refactor",
    userId: "user-admin",
    teamId: "team-core",
    harnessId: "claude-code",
    modelId: "anthropic/claude-sonnet-4-6",
    createdAt: "2026-04-05T09:00:00.000Z",
  }))

  await store.createRun(RunSchema.parse({
    id: "run-1", sessionId: "sess-1", operationKey: "op-1", prompt: "Implement webhook",
    harnessId: "claude-code", modelId: "anthropic/claude-sonnet-4-6", writerEpoch: 1, status: "completed",
    startedAt: "2026-04-14T10:01:00.000Z", finishedAt: "2026-04-14T10:05:00.000Z",
  }))
  await store.createRun(RunSchema.parse({
    id: "run-2", sessionId: "sess-1", operationKey: "op-2", prompt: "Address review",
    harnessId: "claude-code", modelId: "anthropic/claude-sonnet-4-6", writerEpoch: 1, status: "completed",
    startedAt: "2026-04-14T10:10:00.000Z", finishedAt: "2026-04-14T10:12:00.000Z",
  }))
  await store.createRun(RunSchema.parse({
    id: "run-3", sessionId: "sess-2", operationKey: "op-3", prompt: "Bump deps",
    harnessId: "codex", modelId: "openai/gpt-5.4", writerEpoch: 1, status: "completed",
    startedAt: "2026-04-13T08:01:00.000Z", finishedAt: "2026-04-13T08:04:00.000Z",
  }))

  const sha = "a".repeat(40)
  await store.upsertSessionPullRequest({
    repository: "BerriAI/moyai", prNumber: 101, sessionId: "sess-1", branch: "feat/webhook", headSha: sha,
    greptileCleanSha: sha, bugbotCleanSha: sha, greptileTriggeredSha: sha, bugbotTriggeredSha: sha,
    pendingPrompt: null, pendingOperationKey: null, status: "merged",
  })
  await store.upsertSessionPullRequest({
    repository: "BerriAI/moyai", prNumber: 102, sessionId: "sess-1", branch: "feat/webhook-tests", headSha: sha,
    greptileCleanSha: null, bugbotCleanSha: null, greptileTriggeredSha: sha, bugbotTriggeredSha: sha,
    pendingPrompt: null, pendingOperationKey: null, status: "open",
  })
  await store.upsertSessionPullRequest({
    repository: "BerriAI/moyai", prNumber: 103, sessionId: "sess-2", branch: "chore/deps", headSha: sha,
    greptileCleanSha: sha, bugbotCleanSha: sha, greptileTriggeredSha: sha, bugbotTriggeredSha: sha,
    pendingPrompt: null, pendingOperationKey: null, status: "merged",
  })

  return store
}

describe("UsageAnalyticsService", () => {
  it("computes Gateway spend, cost per PR, merge rate, and breakdowns accurately", async () => {
    const store = await seedAnalyticsFixture()
    const spendClient: GatewaySpendFetcher = {
      async fetchUsage() {
        return {
          source: "litellm" as const,
          truncated: false,
          daily: [
            { date: "2026-04-14", spendUsd: 6.0, totalTokens: 160_000, promptTokens: 130_000, completionTokens: 30_000 },
            { date: "2026-04-13", spendUsd: 3.0, totalTokens: 90_000, promptTokens: 70_000, completionTokens: 20_000 },
            { date: "2026-04-05", spendUsd: 5.0, totalTokens: 150_000, promptTokens: 120_000, completionTokens: 30_000 },
          ],
          sessions: [
            { sessionId: "sess-1", date: "2026-04-14", spendUsd: 6.0, totalTokens: 160_000, promptTokens: 130_000, completionTokens: 30_000 },
            { sessionId: "sess-2", date: "2026-04-13", spendUsd: 3.0, totalTokens: 90_000, promptTokens: 70_000, completionTokens: 20_000 },
            { sessionId: "sess-prev", date: "2026-04-05", spendUsd: 5.0, totalTokens: 150_000, promptTokens: 120_000, completionTokens: 30_000 },
          ],
          models: [
            { date: "2026-04-14", model: "anthropic/claude-sonnet-4-6", provider: "anthropic", spendUsd: 6.0, totalTokens: 160_000 },
            { date: "2026-04-13", model: "openai/gpt-5.4", provider: "openai", spendUsd: 3.0, totalTokens: 90_000 },
            { date: "2026-04-05", model: "anthropic/claude-sonnet-4-6", provider: "anthropic", spendUsd: 5.0, totalTokens: 150_000 },
          ],
        }
      },
    }

    const service = new UsageAnalyticsService(store, spendClient, () => NOW)
    const report = await service.getUsage(
      { id: "user-admin", email: "admin@example.com", name: "Alice Admin", role: "admin", teamId: "team-core" },
      { days: 7, scope: "all", refresh: false },
    )

    assert.equal(report.scope.effective, "all")
    assert.equal(report.scope.canViewAll, true)
    assert.equal(report.gateway.source, "litellm")
    assert.equal(report.summary.totalSpendUsd, 9.0)
    assert.equal(report.summary.previousSpendUsd, 5.0)
    assert.equal(report.summary.totalTokens, 250_000)
    assert.equal(report.summary.sessionsCount, 3)
    assert.equal(report.summary.previousSessionsCount, 1)
    assert.equal(report.summary.manualSessionsCount, 1)
    assert.equal(report.summary.automatedSessionsCount, 1)
    assert.equal(report.summary.botSessionsCount, 1)
    assert.equal(report.summary.prsCreatedCount, 3)
    assert.equal(report.summary.prsMergedCount, 2)
    assert.equal(report.summary.prsOpenCount, 1)
    assert.equal(report.summary.costPerPrUsd, 3.0)
    assert.equal(report.summary.costPerMergedPrUsd, 4.5)
    assert.equal(report.summary.costPerSessionUsd, 3.0)
    assert.equal(report.summary.sessionsWithPrCount, 2)

    const sess1 = report.sessions.find(s => s.id === "sess-1")!
    assert.equal(sess1.spendUsd, 6.0)
    assert.equal(sess1.runsCount, 2)
    assert.equal(sess1.prs.length, 2)
    assert.equal(sess1.costPerPrUsd, 3.0)
    assert.equal(sess1.costPerMergedPrUsd, 6.0)
    assert.equal(sess1.feature, "sessions")
    assert.equal(sess1.sizeBucket, "m")

    const sess3 = report.sessions.find(s => s.id === "sess-3")!
    assert.equal(sess3.origin, "bot")
    assert.equal(sess3.feature, "bots")
    assert.equal(sess3.costPerPrUsd, null)
    assert.equal(sess3.costPerMergedPrUsd, null)

    const sessionsFeature = report.features.find(f => f.feature === "sessions")!
    const automationsFeature = report.features.find(f => f.feature === "automations")!
    assert.equal(sessionsFeature.spendUsd, 6.0)
    assert.equal(sessionsFeature.prsMergedCount, 1)
    assert.equal(sessionsFeature.costPerMergedPrUsd, 6.0)
    assert.equal(automationsFeature.spendUsd, 3.0)
    assert.equal(automationsFeature.prsMergedCount, 1)
    assert.equal(automationsFeature.costPerMergedPrUsd, 3.0)

    const adminUser = report.users.find(u => u.userId === "user-admin")!
    assert.equal(adminUser.costPerMergedPrUsd, 6.0)
    assert.equal(adminUser.sessionsBySize.m, 1)
    assert.equal(adminUser.mergedPrSessionsBySize.m, 1)

    assert.equal(report.users.length, 2)
    assert.equal(report.models.length, 2)
    assert.equal(report.harnesses.length, 2)
    assert.equal(report.daily.length, 7)
    assert.equal(report.daily[report.daily.length - 1].cumulativeSpendUsd, 9.0)

    const automationsOnly = await service.getUsage(
      { id: "user-admin", email: "admin@example.com", name: "Alice Admin", role: "admin", teamId: "team-core" },
      { days: 7, scope: "all", feature: "automations", refresh: false },
    )
    assert.equal(automationsOnly.summary.sessionsCount, 1)
    assert.equal(automationsOnly.summary.totalSpendUsd, 3.0)
    assert.equal(automationsOnly.summary.costPerMergedPrUsd, 3.0)
  })

  it("restricts non-admin users to their own sessions even when requesting scope=all", async () => {
    const store = await seedAnalyticsFixture()
    const spendClient: GatewaySpendFetcher = {
      async fetchUsage() {
        return {
          source: "litellm" as const,
          truncated: false,
          daily: [
            { date: "2026-04-14", spendUsd: 10, totalTokens: 100_000, promptTokens: 80_000, completionTokens: 20_000 },
            { date: "2026-04-13", spendUsd: 2.5, totalTokens: 50_000, promptTokens: 40_000, completionTokens: 10_000 },
          ],
          sessions: [
            { sessionId: "sess-1", date: "2026-04-14", spendUsd: 10, totalTokens: 100_000, promptTokens: 80_000, completionTokens: 20_000 },
            { sessionId: "sess-2", date: "2026-04-13", spendUsd: 2.5, totalTokens: 50_000, promptTokens: 40_000, completionTokens: 10_000 },
          ],
          models: [
            { date: "2026-04-14", model: "anthropic/claude-sonnet-4-6", provider: "anthropic", spendUsd: 10, totalTokens: 100_000 },
            { date: "2026-04-13", model: "openai/gpt-5.4", provider: "openai", spendUsd: 2.5, totalTokens: 50_000 },
          ],
        }
      },
    }

    const service = new UsageAnalyticsService(store, spendClient, () => NOW)
    const report = await service.getUsage(
      { id: "user-dev", email: "dev@example.com", name: "Bob Developer", role: "member", teamId: "team-infra" },
      { days: 7, scope: "all", refresh: false },
    )

    assert.equal(report.scope.effective, "mine")
    assert.equal(report.scope.canViewAll, false)
    assert.equal(report.summary.sessionsCount, 2)
    assert.equal(report.summary.totalSpendUsd, 2.5)
    assert.ok(report.sessions.every(row => row.userId === "user-dev"))
  })

  it("preserves session and PR metrics when Gateway spend logs are unavailable", async () => {
    const store = await seedAnalyticsFixture()
    const spendClient: GatewaySpendFetcher = {
      async fetchUsage() {
        return { source: "unavailable" as const, message: "Direct provider configured", truncated: false, daily: [], sessions: [], models: [] }
      },
    }
    const service = new UsageAnalyticsService(store, spendClient, () => NOW)
    const report = await service.getUsage(
      { id: "user-admin", email: "admin@example.com", name: "Alice Admin", role: "admin", teamId: "team-core" },
      { days: 7, scope: "all", refresh: false },
    )

    assert.equal(report.gateway.source, "unavailable")
    assert.equal(report.summary.previousSpendUsd, null)
    assert.equal(report.summary.sessionsCount, 3)
    assert.equal(report.summary.prsCreatedCount, 3)
    assert.equal(report.summary.prsMergedCount, 2)
  })

  it("includes current-window spend from older sessions and classifies bot subagents under subagents", async () => {
    const store = await seedAnalyticsFixture()
    await store.createSession(makeSession({
      id: "sess-bot-subagent",
      userId: "user-admin",
      teamId: "team-core",
      title: "Delegated bot subagent",
      botId: "bot-1",
      parentSessionId: "sess-1",
      createdAt: "2026-04-01T12:00:00.000Z",
    }))

    const spendClient: GatewaySpendFetcher = {
      async fetchUsage() {
        return {
          source: "litellm" as const,
          truncated: false,
          daily: [
            { date: "2026-04-14", spendUsd: 4.5, totalTokens: 45_000, promptTokens: 35_000, completionTokens: 10_000 },
          ],
          sessions: [
            { sessionId: "sess-bot-subagent", date: "2026-04-14", spendUsd: 4.5, totalTokens: 45_000, promptTokens: 35_000, completionTokens: 10_000 },
          ],
          models: [
            { date: "2026-04-14", model: "anthropic/claude-sonnet-4-6", provider: "anthropic", spendUsd: 4.5, totalTokens: 45_000 },
          ],
        }
      },
    }

    const service = new UsageAnalyticsService(store, spendClient, () => NOW)
    const report = await service.getUsage(
      { id: "user-admin", email: "admin@example.com", name: "Alice Admin", role: "admin", teamId: "team-core" },
      { days: 7, scope: "all", refresh: false },
    )

    assert.equal(report.summary.totalSpendUsd, 4.5)
    const subagents = report.features.find(f => f.feature === "subagents")
    const bots = report.features.find(f => f.feature === "bots")
    assert.equal(subagents?.spendUsd, 4.5)
    assert.equal(bots?.spendUsd, 0)
  })
})

describe("GatewaySpendClient", () => {
  it("aggregates /tag/daily/activity into daily, session, and model usage", async () => {
    let spendLogCalls = 0
    const server = createHttpServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1")
      if (url.pathname === "/tag/daily/activity") {
        res.writeHead(200, { "content-type": "application/json" })
        if (url.searchParams.get("tags") === "moyai") {
          res.end(JSON.stringify({
            results: [{
              date: "2026-04-14",
              metrics: { spend: 4.0, prompt_tokens: 30000, completion_tokens: 10000, total_tokens: 40000 },
              breakdown: {
                model_groups: {
                  "anthropic/claude-sonnet-4-6": { metrics: { spend: 2.5, total_tokens: 25000 } },
                  "openai/gpt-5.4": { metrics: { spend: 1.5, total_tokens: 15000 } },
                },
                entities: { moyai: { metrics: { spend: 4.0 } } },
              },
            }],
            metadata: { page: 1, total_pages: 1 },
          }))
          return
        }
        res.end(JSON.stringify({
          results: [{
            date: "2026-04-14",
            metrics: { spend: 9.0 },
            breakdown: {
              entities: {
                "moyai-session:sess-a": { metrics: { spend: 2.5, prompt_tokens: 20000, completion_tokens: 5000, total_tokens: 25000 } },
                "moyai-session:sess-b": { metrics: { spend: 1.5, total_tokens: 15000 } },
                "other-app": { metrics: { spend: 5.0 } },
              },
            },
          }],
          metadata: { page: 1, total_pages: 1 },
        }))
        return
      }
      if (url.pathname.startsWith("/spend/logs")) spendLogCalls++
      res.writeHead(404).end()
    })

    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    try {
      const { port } = server.address() as AddressInfo
      const config = loadConfig({
        LITELLM_API_BASE: `http://127.0.0.1:${port}/v1`,
        LITELLM_API_KEY: "test-gateway-credential",
      })
      const client = new GatewaySpendClient(config)
      const result = await client.fetchUsage({ startDate: "2026-04-09", endDate: "2026-04-15" })

      assert.equal(result.source, "litellm")
      assert.equal(result.truncated, false)
      assert.equal(spendLogCalls, 0)
      assert.equal(result.daily.length, 1)
      assert.equal(result.daily[0].spendUsd, 4.0)
      assert.equal(result.daily[0].totalTokens, 40000)
      assert.equal(result.sessions.length, 2)
      const sessA = result.sessions.find(row => row.sessionId === "sess-a")!
      assert.equal(sessA.spendUsd, 2.5)
      assert.equal(sessA.totalTokens, 25000)
      assert.equal(result.models.length, 2)
      const claude = result.models.find(row => row.model === "anthropic/claude-sonnet-4-6")!
      assert.equal(claude.spendUsd, 2.5)
      assert.equal(claude.provider, "anthropic")
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })

  it("falls back to spend logs when daily activity has spend but no session tags yet", async () => {
    const server = createHttpServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1")
      if (url.pathname === "/tag/daily/activity") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({
          results: [{
            date: "2026-04-14",
            metrics: { spend: 4.0, total_tokens: 40000 },
            breakdown: { entities: { moyai: { metrics: { spend: 4.0 } } } },
          }],
          metadata: { page: 1, total_pages: 1 },
        }))
        return
      }
      if (url.pathname === "/spend/logs/v2") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({
          page: 1, page_size: 100, total: 1, total_pages: 1,
          data: [{
            spend: 4.0,
            total_tokens: 40000,
            startTime: "2026-04-14T11:00:00Z",
            model: "claude-sonnet-4-6",
            session_id: "sess-untagged",
            request_tags: ["moyai"],
          }],
        }))
        return
      }
      res.writeHead(404).end()
    })

    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    try {
      const { port } = server.address() as AddressInfo
      const config = loadConfig({ LITELLM_API_BASE: `http://127.0.0.1:${port}/v1` })
      const client = new GatewaySpendClient(config)
      const result = await client.fetchUsage({ startDate: "2026-04-09", endDate: "2026-04-15" })

      assert.equal(result.source, "litellm")
      assert.equal(result.sessions.length, 1)
      assert.equal(result.sessions[0].sessionId, "sess-untagged")
      assert.equal(result.sessions[0].spendUsd, 4.0)
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })

  it("paginates /spend/logs/v2 and extracts Moyai session IDs from headers and session_id", async () => {
    const server = createHttpServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1")
      if (url.pathname === "/spend/logs/v2") {
        const page = Number(url.searchParams.get("page") ?? "1")
        res.writeHead(200, { "content-type": "application/json" })
        if (page === 1) {
          res.end(JSON.stringify({
            page: 1,
            page_size: 100,
            total: 2,
            total_pages: 2,
            data: [{
              spend: 1.25,
              total_tokens: 15000,
              prompt_tokens: 10000,
              completion_tokens: 5000,
              startTime: "2026-04-14T11:00:00Z",
              model: "claude-sonnet-4-6",
              custom_llm_provider: "anthropic",
              session_id: "sess-direct",
              request_tags: ["moyai"],
            }],
          }))
          return
        }
        res.end(JSON.stringify({
          page: 2,
          page_size: 100,
          total: 2,
          total_pages: 2,
          data: [{
            spend: 2.75,
            total_tokens: 25000,
            startTime: "2026-04-14T12:00:00Z",
            model_group: "openai/gpt-5.4",
            metadata: { headers: { "x-moyai-session-id": "sess-header" } },
          }],
        }))
        return
      }
      res.writeHead(404).end()
    })

    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    try {
      const { port } = server.address() as AddressInfo
      const config = loadConfig({
        LITELLM_API_BASE: `http://127.0.0.1:${port}/v1`,
        LITELLM_API_KEY: "test-gateway-credential",
      })
      const client = new GatewaySpendClient(config)
      const result = await client.fetchUsage({ startDate: "2026-04-09", endDate: "2026-04-15" })

      assert.equal(result.source, "litellm")
      assert.equal(result.truncated, false)
      assert.equal(result.sessions.length, 2)
      const direct = result.sessions.find(row => row.sessionId === "sess-direct")!
      assert.equal(direct.spendUsd, 1.25)
      const header = result.sessions.find(row => row.sessionId === "sess-header")!
      assert.equal(header.spendUsd, 2.75)
      assert.equal(result.daily.length, 1)
      assert.equal(result.daily[0].date, "2026-04-14")
      assert.equal(result.daily[0].spendUsd, 4.0)
      assert.equal(result.models.length, 2)
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })

  it("falls back to /spend/logs when /spend/logs/v2 is not supported", async () => {
    const server = createHttpServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1")
      if (url.pathname === "/spend/logs/v2") {
        res.writeHead(404).end()
        return
      }
      if (url.pathname === "/spend/logs") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify([{
          spend: 0.8,
          total_tokens: 8000,
          startTime: "2026-04-14T10:00:00Z",
          model: "gpt-5.4",
          session_id: "sess-legacy",
        }]))
        return
      }
      res.writeHead(404).end()
    })

    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    try {
      const { port } = server.address() as AddressInfo
      const config = loadConfig({ LITELLM_API_BASE: `http://127.0.0.1:${port}/v1` })
      const client = new GatewaySpendClient(config)
      const result = await client.fetchUsage({ startDate: "2026-04-09", endDate: "2026-04-15" })

      assert.equal(result.source, "litellm")
      assert.equal(result.sessions.length, 1)
      assert.equal(result.sessions[0].sessionId, "sess-legacy")
      assert.equal(result.sessions[0].spendUsd, 0.8)
      assert.equal(result.daily.length, 1)
      assert.equal(result.daily[0].spendUsd, 0.8)
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })

  it("reports unavailable cleanly for direct provider endpoints", async () => {
    const config = loadConfig({ LITELLM_API_BASE: "https://api.openai.com/v1" })
    const client = new GatewaySpendClient(config)
    const result = await client.fetchUsage({ startDate: "2026-04-09", endDate: "2026-04-15" })

    assert.equal(result.source, "unavailable")
    assert.equal(result.daily.length, 0)
    assert.equal(result.sessions.length, 0)
  })
})

describe("GET /api/analytics/usage route", () => {
  it("returns 200 with usage analytics for authenticated requests", async () => {
    const store = await seedAnalyticsFixture()
    const config = loadConfig({ MOYAI_AUTH_MODE: "dev" })
    const spendClient: GatewaySpendFetcher = {
      async fetchUsage() {
        return { source: "litellm" as const, truncated: false, daily: [], sessions: [], models: [] }
      },
    }
    const app = Fastify()
    registerAnalyticsRoutes(app, config, new UsageAnalyticsService(store, spendClient, () => NOW))
    const response = await app.inject({ method: "GET", url: "/api/analytics/usage?days=7&scope=all" })

    assert.equal(response.statusCode, 200)
    const body = response.json()
    assert.equal(body.range.days, 7)
    assert.equal(body.summary.sessionsCount, 3)
    assert.equal(body.summary.prsMergedCount, 2)
    await app.close()
  })
})

describe("PullRequestReviewLoop merged PR status", () => {
  it("records merged status when a pull_request closed webhook has merged=true", async () => {
    const store = new MemoryStore()
    const sha = "a".repeat(40)
    await store.createSession(makeSession({
      id: "sess-merge", userId: "user-1", createdAt: "2026-04-14T00:00:00.000Z",
    }))
    await store.upsertSessionPullRequest({
      repository: "Example/project", prNumber: 42, sessionId: "sess-merge", branch: "feat/x", headSha: sha,
      greptileCleanSha: null, bugbotCleanSha: null, greptileTriggeredSha: sha, bugbotTriggeredSha: sha,
      pendingPrompt: null, pendingOperationKey: null, status: "open",
    })
    const loop = new PullRequestReviewLoop(
      store,
      {
        appSlug: async () => "moyai",
        sessionPullRequestDetails: async () => ({ state: "closed", mergeable: null, mergeableState: "clean", headSha: sha }),
        commentOnSessionPullRequest: async () => {},
        latestSessionPullRequestTrigger: async () => 0,
      },
      { startTurn: async () => {} },
    )

    const mergedResult = await loop.handleWebhook("pull_request", {
      action: "closed",
      repository: { full_name: "Example/project" },
      pull_request: { number: 42, head: { sha }, merged: true },
    }, "deliv-merge")
    assert.equal(mergedResult.handled, true)
    assert.equal((await store.getSessionPullRequest("Example/project", 42))?.status, "merged")
  })
})

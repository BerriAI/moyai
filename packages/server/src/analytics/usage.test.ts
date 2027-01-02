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
import { PullRequestEvents } from "../runtime/pr-review-loop.js"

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
    status: "merged",
  })
  await store.upsertSessionPullRequest({
    repository: "BerriAI/moyai", prNumber: 102, sessionId: "sess-1", branch: "feat/webhook-tests", headSha: sha,
    status: "open",
  })
  await store.upsertSessionPullRequest({
    repository: "BerriAI/moyai", prNumber: 103, sessionId: "sess-2", branch: "chore/deps", headSha: sha,
    status: "merged",
  })

  return store
}

describe("UsageAnalyticsService", () => {
  it("computes Gateway spend, cost per PR, merge rate, and breakdowns accurately", async () => {
    const store = await seedAnalyticsFixture()
    const spendClient: GatewaySpendFetcher = {
      async fetchSpend() {
        return {
          source: "litellm",
          entries: [
            {
              sessionId: "sess-1", userId: "user-admin", teamId: "team-core",
              model: "anthropic/claude-sonnet-4-6", provider: "anthropic",
              spendUsd: 4.5, totalTokens: 120_000, promptTokens: 100_000, completionTokens: 20_000,
              date: "2026-04-14", tags: ["moyai"],
            },
            {
              sessionId: "sess-1", userId: "user-admin", teamId: "team-core",
              model: "anthropic/claude-sonnet-4-6", provider: "anthropic",
              spendUsd: 1.5, totalTokens: 40_000, promptTokens: 30_000, completionTokens: 10_000,
              date: "2026-04-14", tags: ["moyai"],
            },
            {
              sessionId: "sess-2", userId: "user-dev", teamId: "team-infra",
              model: "openai/gpt-5.4", provider: "openai",
              spendUsd: 3.0, totalTokens: 90_000, promptTokens: 70_000, completionTokens: 20_000,
              date: "2026-04-13", tags: ["moyai"],
            },
            {
              sessionId: "sess-prev", userId: "user-admin", teamId: "team-core",
              model: "anthropic/claude-sonnet-4-6", provider: "anthropic",
              spendUsd: 5.0, totalTokens: 150_000, promptTokens: 120_000, completionTokens: 30_000,
              date: "2026-04-05", tags: ["moyai"],
            },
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

  it("names users whose sessions are owned by a team-scoped sign-in ID", async () => {
    const store = await seedAnalyticsFixture()
    await store.updateUser("user-dev", { addGrantId: "oidc-dev-team-infra" })
    await store.createSession(makeSession({
      id: "sess-sso",
      userId: "oidc-dev-team-infra",
      teamId: "team-infra",
      createdAt: "2026-04-14T12:00:00.000Z",
    }))
    const service = new UsageAnalyticsService(store, { async fetchSpend() { return { source: "litellm", entries: [] } } }, () => NOW)

    const report = await service.getUsage(
      { id: "user-admin", email: "admin@example.com", name: "Alice Admin", role: "admin", teamId: "team-core" },
      { days: 7, scope: "all", refresh: false },
    )

    const session = report.sessions.find(row => row.id === "sess-sso")
    assert.equal(session?.userName, "Bob Developer")
    assert.equal(session?.userEmail, "dev@example.com")
    const userRow = report.users.find(row => row.userId === "oidc-dev-team-infra")
    assert.equal(userRow?.name, "Bob Developer")
    assert.equal(userRow?.email, "dev@example.com")
  })

  it("keeps incognito sessions private, links every publisher to a pull request, and rows older sessions that spent", async () => {
    const store = await seedAnalyticsFixture()
    const admin = { id: "user-admin", email: "admin@example.com", name: "Alice Admin", role: "admin" as const, teamId: "team-core" }
    await store.createSession(makeSession({
      id: "sess-private", title: "Secret plan", userId: "user-dev", teamId: "team-infra", incognito: true,
      createdAt: "2026-04-14T09:00:00.000Z",
    }))
    await store.createSession(makeSession({
      id: "sess-own-private", title: "My secret", userId: "user-admin", teamId: "team-core", incognito: true,
      createdAt: "2026-04-14T09:30:00.000Z",
    }))
    const sha = "b".repeat(40)
    // sess-3 takes over the pull request sess-1 opened, and a GitLab merge request is tracked by its host.
    await store.upsertSessionPullRequest({
      repository: "BerriAI/moyai", prNumber: 102, sessionId: "sess-3", branch: "feat/webhook-tests", headSha: sha, status: "open",
    })
    await store.upsertSessionPullRequest({
      repository: "gitlab.example.com/payments/core/api", prNumber: 12, sessionId: "sess-3", branch: "fix/flaky", headSha: sha, status: "open",
    })
    const service = new UsageAnalyticsService(store, {
      async fetchSpend() {
        return {
          source: "litellm",
          entries: [{
            sessionId: "sess-prev", userId: null, teamId: null, model: "", provider: "", spendUsd: 4, totalTokens: 100,
            promptTokens: 60, completionTokens: 40, date: "2026-04-14", tags: ["moyai", "moyai-session:sess-prev"],
          }],
        }
      },
    }, () => NOW, async (_viewer, sessions) => new Set(sessions.filter(session => session.id === "sess-2").map(session => session.id)))

    const report = await service.getUsage(admin, { days: 7, scope: "all", refresh: false })
    const ids = report.sessions.map(row => row.id)
    // A teammate's session is linked only when the viewer can open it, as a Slack participant can.
    assert.equal(report.sessions.find(row => row.id === "sess-2")?.canOpen, true)
    assert.ok(!ids.includes("sess-private"))
    assert.ok(ids.includes("sess-own-private"))
    assert.equal(report.sessions.find(row => row.id === "sess-1")?.canOpen, true)
    assert.equal(report.sessions.find(row => row.id === "sess-3")?.canOpen, false)

    // Both publishers keep the shared pull request, and the total counts it once.
    assert.deepEqual(report.sessions.find(row => row.id === "sess-1")?.prs.map(pr => pr.prNumber).sort(), [101, 102])
    const third = report.sessions.find(row => row.id === "sess-3")
    assert.deepEqual(third?.prs.map(pr => pr.url).sort(), [
      "https://github.com/berriai/moyai/pull/102",
      "https://gitlab.example.com/payments/core/api/-/merge_requests/12",
    ])
    assert.equal(report.summary.prsCreatedCount, 4)
    // Both publishers run on claude-code, so that harness counts the shared pull request once.
    assert.equal(report.harnesses.find(row => row.harnessId === "claude-code")?.prsCreatedCount, 3)
    // The shared pull request is dated by the session that published it first, not by spend order.
    assert.equal(report.daily.find(point => point.date === "2026-04-12")?.prsCreatedCount, 2)
    assert.equal(report.daily.find(point => point.date === "2026-04-14")?.prsCreatedCount, 1)

    // The older session shows its spend without counting as a session created in the range.
    const older = report.sessions.find(row => row.id === "sess-prev")
    assert.equal(older?.createdInRange, false)
    assert.equal(older?.spendUsd, 4)
    assert.equal(report.summary.sessionsCount, 4)
    const alice = report.users.find(row => row.userId === "user-admin")
    assert.equal(alice?.spendUsd, 4)
    assert.equal(alice?.sessionsCount, 2)

    const asAgent = await service.getUsage(admin, { days: 7, scope: "all", refresh: false }, true)
    assert.ok(!asAgent.sessions.some(row => row.id === "sess-own-private" || row.id === "sess-private"))
  })

  it("restricts non-admin users to their own sessions even when requesting scope=all", async () => {
    const store = await seedAnalyticsFixture()
    const spendClient: GatewaySpendFetcher = {
      async fetchSpend() {
        return {
          source: "litellm",
          entries: [
            {
              sessionId: "sess-1", userId: "user-admin", teamId: "team-core",
              model: "anthropic/claude-sonnet-4-6", provider: "anthropic",
              spendUsd: 10, totalTokens: 100_000, promptTokens: 80_000, completionTokens: 20_000,
              date: "2026-04-14", tags: ["moyai"],
            },
            {
              sessionId: "sess-2", userId: "user-dev", teamId: "team-infra",
              model: "openai/gpt-5.4", provider: "openai",
              spendUsd: 2.5, totalTokens: 50_000, promptTokens: 40_000, completionTokens: 10_000,
              date: "2026-04-13", tags: ["moyai"],
            },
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

  it("preserves session and PR metrics when Gateway spend is unavailable", async () => {
    const store = await seedAnalyticsFixture()
    const spendClient: GatewaySpendFetcher = {
      async fetchSpend() {
        return { source: "unavailable", message: "Direct provider configured", entries: [] }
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

  it("counts subagents started by an automation, at any depth, under automations", async () => {
    const store = await seedAnalyticsFixture()
    const spend: Record<string, number> = { "sess-2": 3, "auto-child": 2, "auto-grandchild": 1, "manual-child": 4 }
    const parents = { "auto-child": "sess-2", "auto-grandchild": "auto-child", "manual-child": "sess-1" }
    for (const [id, parentSessionId] of Object.entries(parents)) {
      await store.createSession(makeSession({
        id, parentSessionId, userId: "user-dev", teamId: "team-infra", createdAt: "2026-04-13T09:00:00.000Z",
      }))
    }
    const spendClient: GatewaySpendFetcher = {
      async fetchSpend({ sessionIds = [] }) {
        return {
          source: "litellm",
          entries: sessionIds.filter(id => spend[id]).map(sessionId => ({
            sessionId, userId: null, teamId: null, model: "", provider: "",
            spendUsd: spend[sessionId], totalTokens: 10, promptTokens: 5, completionTokens: 5,
            date: "2026-04-13", tags: ["moyai"],
          })),
        }
      },
    }
    const service = new UsageAnalyticsService(store, spendClient, () => NOW)
    const user = { id: "user-admin", email: "admin@example.com", name: "Alice Admin", role: "admin" as const, teamId: "team-core" }

    const report = await service.getUsage(user, { days: 7, scope: "all", refresh: false })
    const spendByFeature = Object.fromEntries(report.features.map(row => [row.feature, row.spendUsd]))
    assert.deepEqual(spendByFeature, { bots: 0, sessions: 0, automations: 6, subagents: 4 })
    assert.equal(report.summary.totalSpendUsd, 10)

    const filtered = await service.getUsage(user, { days: 7, scope: "all", feature: "automations", refresh: false })
    assert.equal(filtered.summary.totalSpendUsd, 6)
    assert.deepEqual(filtered.sessions.map(row => row.id).sort(), ["auto-child", "auto-grandchild", "sess-2"])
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
      async fetchSpend() {
        return {
          source: "litellm",
          entries: [
            {
              sessionId: "sess-bot-subagent",
              userId: "user-admin",
              teamId: "team-core",
              model: "anthropic/claude-sonnet-4-6",
              provider: "anthropic",
              spendUsd: 4.5,
              totalTokens: 45_000,
              promptTokens: 35_000,
              completionTokens: 10_000,
              date: "2026-04-14",
              tags: ["moyai"],
            },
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

  it("buckets days in the viewer's time zone and folds the in-progress UTC day into local today", async () => {
    const store = new MemoryStore()
    // 2026-04-16T01:30Z is still 2026-04-15 18:30 in Los Angeles.
    const now = new Date("2026-04-16T01:30:00.000Z")
    await store.createSession(makeSession({ id: "sess-la-evening", userId: "user-admin", createdAt: "2026-04-16T00:30:00.000Z" }))
    let requested: { startDate: string; endDate: string } | null = null
    const spendClient: GatewaySpendFetcher = {
      async fetchSpend(params) {
        requested = { startDate: params.startDate, endDate: params.endDate }
        return {
          source: "litellm",
          entries: [
            { sessionId: "sess-la-evening", userId: null, teamId: null, model: "", provider: "", spendUsd: 2, totalTokens: 10, promptTokens: 5, completionTokens: 5, date: "2026-04-16", tags: ["moyai"] },
            { sessionId: "sess-la-evening", userId: null, teamId: null, model: "", provider: "", spendUsd: 1, totalTokens: 10, promptTokens: 5, completionTokens: 5, date: "2026-04-15", tags: ["moyai"] },
          ],
        }
      },
    }
    const service = new UsageAnalyticsService(store, spendClient, () => now)
    const user = { id: "user-admin", email: "admin@example.com", name: "Alice Admin", role: "admin" as const, teamId: null }

    const la = await service.getUsage(user, { days: 7, scope: "all", timeZone: "America/Los_Angeles", refresh: false })
    assert.equal(la.range.timeZone, "America/Los_Angeles")
    assert.equal(la.range.endDate, "2026-04-15")
    assert.deepEqual(requested, { startDate: "2026-04-02", endDate: "2026-04-16" })
    const laToday = la.daily.at(-1)!
    assert.equal(laToday.date, "2026-04-15")
    assert.equal(laToday.spendUsd, 3)
    assert.equal(laToday.sessionsCount, 1)

    const utc = await service.getUsage(user, { days: 7, scope: "all", timeZone: "Not/AZone", refresh: false })
    assert.equal(utc.range.timeZone, "UTC")
    assert.equal(utc.range.endDate, "2026-04-16")
    assert.equal(utc.daily.at(-1)!.sessionsCount, 1)
  })
})

describe("UsageAnalyticsService gateway reads", () => {
  it("reads every session at once only when no filter narrows the workspace view", async () => {
    const store = await seedAnalyticsFixture()
    const admin = { id: "user-admin", email: "admin@example.com", name: "Alice Admin", role: "admin" as const, teamId: "team-core" }
    const asked: Array<boolean | undefined> = []
    const service = new UsageAnalyticsService(store, {
      async fetchSpend(params) {
        asked.push(params.allSessions)
        return { source: "litellm", entries: [] }
      },
    }, () => NOW)

    await service.getUsage(admin, { days: 7, scope: "all", refresh: false })
    await service.getUsage(admin, { days: 7, scope: "all", feature: "automations", refresh: false })
    await service.getUsage(admin, { days: 7, scope: "mine", refresh: false })

    assert.deepEqual(asked, [true, false, false])
  })
})

describe("GatewaySpendClient", () => {
  it("reads spend from LiteLLM daily tag rollups and attributes it per session", async () => {
    const paths: string[] = []
    const server = createHttpServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1")
      paths.push(url.pathname)
      if (url.pathname !== "/tag/daily/activity/aggregated") {
        res.writeHead(404).end()
        return
      }
      const tags = (url.searchParams.get("tags") ?? "").split(",")
      res.writeHead(200, { "content-type": "application/json" })
      if (tags.includes("moyai")) {
        res.end(JSON.stringify({
          results: [{
            date: "2026-04-14",
            metrics: { spend: 10 },
            breakdown: {
              entities: { moyai: { metrics: { spend: 10 } } },
              model_groups: {
                "anthropic/claude-opus-5-5": { metrics: { spend: 8, prompt_tokens: 800, completion_tokens: 200 } },
                "openai/gpt-5.4": { metrics: { spend: 2, prompt_tokens: 150, completion_tokens: 50 } },
              },
            },
          }],
        }))
        return
      }
      res.end(JSON.stringify({
        results: [{
          date: "2026-04-14",
          metrics: { spend: 6 },
          breakdown: {
            entities: {
              "moyai-session:sess-a": { metrics: { spend: 4, prompt_tokens: 300, completion_tokens: 100 } },
              "moyai-session:sess-b": { metrics: { spend: 2, prompt_tokens: 100, completion_tokens: 50 } },
            },
            model_groups: {
              "anthropic/claude-opus-5-5": { metrics: { spend: 6, prompt_tokens: 400, completion_tokens: 150 } },
            },
          },
        }],
      }))
    })

    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    try {
      const { port } = server.address() as AddressInfo
      const client = new GatewaySpendClient(loadConfig({ LITELLM_API_BASE: `http://127.0.0.1:${port}/v1` }))
      const result = await client.fetchSpend({ startDate: "2026-04-09", endDate: "2026-04-15", sessionIds: ["sess-a", "sess-b"] })

      assert.equal(result.source, "litellm")
      assert.ok(paths.every(path => path === "/tag/daily/activity/aggregated"))
      const bySession = new Map(result.entries.filter(entry => entry.sessionId).map(entry => [entry.sessionId, entry]))
      assert.equal(bySession.get("sess-a")?.spendUsd, 4)
      assert.equal(bySession.get("sess-a")?.totalTokens, 400)
      assert.equal(bySession.get("sess-b")?.spendUsd, 2)
      const unattributed = result.entries.filter(entry => !entry.sessionId)
      assert.ok(Math.abs(unattributed.reduce((sum, entry) => sum + entry.spendUsd, 0) - 4) < 1e-9)
      assert.ok(Math.abs(result.entries.reduce((sum, entry) => sum + entry.spendUsd, 0) - 10) < 1e-9)
      // Tokens reconcile with the `moyai` tag independently of spend (sessions use more tokens per dollar here).
      assert.equal(result.entries.reduce((sum, entry) => sum + entry.totalTokens, 0), 1200)
      assert.equal(result.entries.reduce((sum, entry) => sum + entry.promptTokens, 0), 950)
      // Remaining spend per model is the gateway's model total minus session spend on that model.
      const residualByModel = new Map(unattributed.map(entry => [entry.model, entry]))
      assert.equal(residualByModel.get("anthropic/claude-opus-5-5")?.spendUsd, 2)
      assert.equal(residualByModel.get("anthropic/claude-opus-5-5")?.totalTokens, 450)
      assert.equal(residualByModel.get("openai/gpt-5.4")?.spendUsd, 2)
      assert.deepEqual(result.sessionModels?.map(row => [row.model, row.spendUsd]), [["anthropic/claude-opus-5-5", 6]])
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })

  it("splits session tags into concurrent rollup requests and caches the result", async () => {
    const requestedTags: string[][] = []
    let active = 0
    let peak = 0
    const server = createHttpServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1")
      requestedTags.push((url.searchParams.get("tags") ?? "").split(","))
      active++
      peak = Math.max(peak, active)
      await new Promise(resolve => setTimeout(resolve, 30))
      active--
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ results: [] }))
    })

    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    try {
      const { port } = server.address() as AddressInfo
      const client = new GatewaySpendClient(loadConfig({ LITELLM_API_BASE: `http://127.0.0.1:${port}/v1` }))
      const sessionIds = Array.from({ length: 250 }, (_, i) => `sess-${i}`)
      const result = await client.fetchSpend({ startDate: "2026-04-09", endDate: "2026-04-15", sessionIds })

      assert.equal(result.source, "litellm")
      assert.deepEqual(requestedTags.map(tags => tags.length).sort((a, b) => a - b), [1, 50, 100, 100])
      assert.ok(peak > 1, "rollup chunks should be fetched in parallel")

      requestedTags.length = 0
      await client.fetchSpend({ startDate: "2026-04-09", endDate: "2026-04-15", sessionIds })
      assert.equal(requestedTags.length, 0, "a repeat load should be served from cache")
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })

  it("keeps serving cached spend when a background refresh fails", async () => {
    let fail = false
    let calls = 0
    const server = createHttpServer((_req, res) => {
      calls++
      if (fail) return void res.writeHead(500).end()
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ results: [] }))
    })

    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    const realNow = Date.now
    try {
      const { port } = server.address() as AddressInfo
      const client = new GatewaySpendClient(loadConfig({ LITELLM_API_BASE: `http://127.0.0.1:${port}/v1` }))
      const params = { startDate: "2026-04-09", endDate: "2026-04-15" }
      assert.equal((await client.fetchSpend(params)).source, "litellm")

      fail = true
      const start = realNow()
      Date.now = () => start + 2 * 60_000
      assert.equal((await client.fetchSpend(params)).source, "litellm", "stale entry is served while refreshing")
      while (calls < 2) await new Promise(resolve => setTimeout(resolve, 5))
      await new Promise(resolve => setTimeout(resolve, 20))

      assert.equal((await client.fetchSpend(params)).source, "litellm", "a failed refresh must not drop the cached entry")
    } finally {
      Date.now = realNow
      server.closeAllConnections()
      server.close()
    }
  })

  it("reports unavailable when the gateway has no daily activity rollup API", async () => {
    const paths: string[] = []
    const server = createHttpServer((req, res) => {
      paths.push(new URL(req.url ?? "/", "http://127.0.0.1").pathname)
      res.writeHead(404).end()
    })

    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    try {
      const { port } = server.address() as AddressInfo
      const client = new GatewaySpendClient(loadConfig({ LITELLM_API_BASE: `http://127.0.0.1:${port}/v1` }))
      const result = await client.fetchSpend({ startDate: "2026-04-09", endDate: "2026-04-15" })

      assert.equal(result.source, "unavailable")
      assert.match(result.message ?? "", /daily tag activity/)
      assert.deepEqual(paths, ["/tag/daily/activity/aggregated"])
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })

  it("reports unavailable without calling the gateway when request tags are disabled", async () => {
    let calls = 0
    const server = createHttpServer((_req, res) => {
      calls++
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ results: [] }))
    })
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    try {
      const { port } = server.address() as AddressInfo
      const client = new GatewaySpendClient({
        ...loadConfig({ LITELLM_API_BASE: `http://127.0.0.1:${port}/v1` }),
        gatewayRequestTagsEnabled: false,
      })
      const result = await client.fetchSpend({ startDate: "2026-04-09", endDate: "2026-04-15" })
      assert.equal(result.source, "unavailable")
      assert.match(result.message ?? "", /request tags/)
      assert.equal(calls, 0)
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })

  it("stops serving cached spend once request tags are turned off", async () => {
    let calls = 0
    const server = createHttpServer((_req, res) => {
      calls++
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ results: [] }))
    })
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    try {
      const { port } = server.address() as AddressInfo
      const config = loadConfig({ LITELLM_API_BASE: `http://127.0.0.1:${port}/v1` })
      let tagsEnabled = true
      const options = {
        current: async () => ({ ...config, gatewayRequestTagsEnabled: tagsEnabled }),
        snapshot: () => ({ ...config, gatewayRequestTagsEnabled: tagsEnabled }),
      } as unknown as ConstructorParameters<typeof GatewaySpendClient>[3]
      const client = new GatewaySpendClient(config, undefined, undefined, options)
      const params = { startDate: "2026-04-09", endDate: "2026-04-15" }

      assert.equal((await client.fetchSpend(params)).source, "litellm")
      tagsEnabled = false
      const afterDisable = await client.fetchSpend(params)
      assert.equal(afterDisable.source, "unavailable")
      assert.match(afterDisable.message ?? "", /request tags/)
      const callsWhileDisabled = calls
      tagsEnabled = true
      assert.equal((await client.fetchSpend(params)).source, "litellm")
      assert.ok(calls > callsWhileDisabled, "re-enabling tags reloads instead of reusing the stale cache entry")
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })

  it("keeps token totals exact when sessions use part of a model's usage", async () => {
    const server = createHttpServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1")
      const tags = (url.searchParams.get("tags") ?? "").split(",")
      res.writeHead(200, { "content-type": "application/json" })
      if (tags.includes("moyai")) {
        res.end(JSON.stringify({
          results: [{
            date: "2026-04-14",
            breakdown: {
              model_groups: {
                "model-a": { metrics: { spend: 1, prompt_tokens: 1, completion_tokens: 0, total_tokens: 1 } },
                "model-b": { metrics: { spend: 1, prompt_tokens: 1, completion_tokens: 0, total_tokens: 1 } },
              },
            },
          }],
        }))
        return
      }
      res.end(JSON.stringify({
        results: [{
          date: "2026-04-14",
          breakdown: {
            entities: { "moyai-session:sess-a": { metrics: { spend: 1, prompt_tokens: 1, completion_tokens: 0, total_tokens: 1 } } },
            model_groups: { "model-a": { metrics: { spend: 1, prompt_tokens: 1, completion_tokens: 0, total_tokens: 1 } } },
          },
        }],
      }))
    })

    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    try {
      const { port } = server.address() as AddressInfo
      const client = new GatewaySpendClient(loadConfig({ LITELLM_API_BASE: `http://127.0.0.1:${port}/v1` }))
      const result = await client.fetchSpend({ startDate: "2026-04-09", endDate: "2026-04-15", sessionIds: ["sess-a"] })

      assert.equal(result.source, "litellm")
      // One of the two tokens is attributed to the session; the remainder must not create a third.
      assert.equal(result.entries.reduce((sum, entry) => sum + entry.totalTokens, 0), 2)
      assert.equal(result.entries.reduce((sum, entry) => sum + entry.promptTokens, 0), 2)
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })


  it("reports unavailable cleanly for direct provider endpoints", async () => {
    const config = loadConfig({ LITELLM_API_BASE: "https://api.openai.com/v1" })
    const client = new GatewaySpendClient(config)
    const result = await client.fetchSpend({ startDate: "2026-04-09", endDate: "2026-04-15" })

    assert.equal(result.source, "unavailable")
    assert.equal(result.entries.length, 0)
  })
})

describe("GatewaySpendClient all-session rollups", () => {
  // Stands in for LiteLLM: the `moyai` tag's model totals, every tag's daily spend when no tag is named, and
  // a named session's spend otherwise.
  async function withGateway(
    run: (client: GatewaySpendClient, requests: URLSearchParams[]) => Promise<void>,
    options: { failUnfiltered?: () => boolean } = {},
  ) {
    const requests: URLSearchParams[] = []
    const sessionSpend: Record<string, number> = { "sess-a": 4, "sess-b": 2, "sess-gone": 1 }
    const server = createHttpServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1")
      requests.push(url.searchParams)
      const tags = url.searchParams.get("tags")?.split(",")
      if (!tags && options.failUnfiltered?.()) {
        res.writeHead(500).end()
        return
      }
      res.writeHead(200, { "content-type": "application/json" })
      const inRange = url.searchParams.get("start_date")! <= "2026-04-14" && "2026-04-14" <= url.searchParams.get("end_date")!
      if (!inRange) {
        res.end(JSON.stringify({ results: [] }))
        return
      }
      if (tags?.includes("moyai")) {
        res.end(JSON.stringify({ results: [{ date: "2026-04-14", breakdown: { model_groups: {
          "anthropic/claude-opus-5-5": { metrics: { spend: 8, prompt_tokens: 800, completion_tokens: 200 } },
          "openai/gpt-5.4": { metrics: { spend: 2, prompt_tokens: 150, completion_tokens: 50 } },
        } } }] }))
        return
      }
      const named = tags?.map(tag => tag.slice("moyai-session:".length)) ?? Object.keys(sessionSpend)
      const entities = Object.fromEntries(named.filter(id => id in sessionSpend).map(id => [
        `moyai-session:${id}`, { metrics: { spend: sessionSpend[id], prompt_tokens: sessionSpend[id] * 75, completion_tokens: sessionSpend[id] * 25 } },
      ]))
      const spend = named.reduce((sum, id) => sum + (sessionSpend[id] ?? 0), 0)
      res.end(JSON.stringify({ results: [{ date: "2026-04-14", breakdown: {
        // Without a tag filter the gateway also returns tags that are not sessions.
        entities: tags ? entities : { ...entities, moyai: { metrics: { spend: 10 } }, "User-Agent: curl": { metrics: { spend: 99 } } },
        model_groups: { "anthropic/claude-opus-5-5": { metrics: { spend: tags ? spend : 999, prompt_tokens: spend * 75, completion_tokens: spend * 25 } } },
      } }] }))
    })
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    try {
      const { port } = server.address() as AddressInfo
      await run(new GatewaySpendClient(loadConfig({ LITELLM_API_BASE: `http://127.0.0.1:${port}/v1` })), requests)
    } finally {
      server.closeAllConnections()
      server.close()
    }
  }

  const spendOf = (result: { entries: Array<{ sessionId: string | null; spendUsd: number }> }, sessionId: string | null) =>
    result.entries.filter(entry => entry.sessionId === sessionId).reduce((sum, entry) => sum + entry.spendUsd, 0)
  const range = { startDate: "2026-04-09", endDate: "2026-04-15" }

  it("reads every session in one request per week and matches the spend of naming each session", async () => {
    await withGateway(async (client, requests) => {
      const all = await client.fetchSpend({ ...range, sessionIds: ["sess-a", "sess-b"], allSessions: true })

      assert.equal(all.source, "litellm")
      assert.deepEqual(requests.map(query => query.get("tags")).sort(), ["moyai", null])
      assert.equal(spendOf(all, "sess-a"), 4)
      assert.equal(spendOf(all, "sess-b"), 2)
      // A session that was not asked for, such as a deleted one, stays in the workspace total.
      assert.equal(spendOf(all, "sess-gone"), 0)
      assert.equal(spendOf(all, null), 4)
      assert.equal(all.entries.reduce((sum, entry) => sum + entry.totalTokens, 0), 1200)
      assert.deepEqual(all.sessionModels?.map(row => [row.model, row.spendUsd]), [["anthropic/claude-opus-5-5", 8], ["openai/gpt-5.4", 2]])

      const named = await client.fetchSpend({ ...range, sessionIds: ["sess-a", "sess-b"] })
      for (const sessionId of ["sess-a", "sess-b", null]) assert.equal(spendOf(all, sessionId), spendOf(named, sessionId))
      const total = (result: typeof all) => result.entries.reduce((sum, entry) => sum + entry.spendUsd, 0)
      assert.equal(total(all), total(named))
    })
  })

  it("serves a different set of sessions from the same cached rollup", async () => {
    await withGateway(async (client, requests) => {
      await client.fetchSpend({ ...range, sessionIds: ["sess-a"], allSessions: true })
      requests.length = 0
      const result = await client.fetchSpend({ ...range, sessionIds: ["sess-a", "sess-b", "sess-new"], allSessions: true })

      assert.equal(requests.length, 0, "a new session must not cause another gateway read")
      assert.equal(spendOf(result, "sess-b"), 2)
      assert.equal(spendOf(result, null), 4)
    })
  })

  it("asks once per week of the range however many sessions there are", async () => {
    await withGateway(async (client, requests) => {
      const sessionIds = Array.from({ length: 5000 }, (_, i) => `sess-${i}`)
      await client.fetchSpend({ startDate: "2026-02-15", endDate: "2026-04-15", sessionIds, allSessions: true })

      const unfiltered = requests.filter(query => !query.has("tags"))
      assert.equal(requests.length - unfiltered.length, 1)
      assert.equal(unfiltered.length, 9)
      // The weeks are fixed ones, so the first starts before the range.
      const days = unfiltered.map(query => [query.get("start_date")!, query.get("end_date")!]).sort()
      assert.deepEqual(days[0], ["2026-02-12", "2026-02-18"])
      assert.deepEqual(days.at(-1), ["2026-04-09", "2026-04-15"])
      for (let i = 1; i < days.length; i++) assert.ok(days[i][0] > days[i - 1][1], "weeks must not overlap")
    })
  })

  it("names the sessions when the gateway cannot list every tag, and does not retry on each load", async () => {
    let failing = true
    await withGateway(async (client, requests) => {
      const first = await client.fetchSpend({ ...range, sessionIds: ["sess-a", "sess-b"], allSessions: true })
      assert.equal(first.source, "litellm")
      assert.equal(spendOf(first, "sess-a"), 4)
      assert.equal(spendOf(first, null), 4)

      failing = false
      requests.length = 0
      const other = await client.fetchSpend({ ...range, sessionIds: ["sess-b"], allSessions: true })
      assert.ok(requests.every(query => query.has("tags")), "the failed request is not repeated straight away")
      // The first result named two sessions, so it must not be served for a different set.
      assert.equal(spendOf(other, "sess-a"), 0)
      assert.equal(spendOf(other, null), 8)
    }, { failUnfiltered: () => failing })
  })

  it("keeps serving the cached rollup after a refresh of it fails", async t => {
    let failing = false
    await withGateway(async (client, requests) => {
      const params = { ...range, sessionIds: ["sess-a", "sess-b"], allSessions: true }
      // The week is refreshed after a minute only while it is the current one.
      t.mock.timers.enable({ apis: ["Date"], now: NOW })
      await client.fetchSpend(params)

      failing = true
      t.mock.timers.setTime(NOW.getTime() + 2 * 60_000)
      await client.fetchSpend(params)
      // Let the background refresh (two more requests) fail before the next load.
      while (requests.length < 4) await new Promise(resolve => setImmediate(resolve))
      await new Promise(resolve => setTimeout(resolve, 50))
      requests.length = 0
      const result = await client.fetchSpend(params)

      assert.equal(requests.length, 0, "the cached rollup is served without naming the sessions")
      assert.equal(spendOf(result, "sess-a"), 4)
      assert.equal(spendOf(result, null), 4)
    }, { failUnfiltered: () => failing })
  })

  it("gives overlapping loads their own sessions when the gateway cannot list every tag", async () => {
    await withGateway(async client => {
      const [both, one] = await Promise.all([
        client.fetchSpend({ ...range, sessionIds: ["sess-a", "sess-b"], allSessions: true }),
        client.fetchSpend({ ...range, sessionIds: ["sess-b"], allSessions: true }),
      ])

      assert.equal(spendOf(both, "sess-a"), 4)
      assert.equal(spendOf(both, null), 4)
      assert.equal(spendOf(one, "sess-a"), 0)
      assert.equal(spendOf(one, "sess-b"), 2)
      assert.equal(spendOf(one, null), 8)
    }, { failUnfiltered: () => true })
  })
})

describe("GET /api/analytics/usage route", () => {
  it("returns 200 with usage analytics for authenticated requests", async () => {
    const store = await seedAnalyticsFixture()
    const config = loadConfig({ MOYAI_AUTH_MODE: "dev" })
    const spendClient: GatewaySpendFetcher = {
      async fetchSpend() {
        return { source: "litellm", entries: [] }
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

describe("PullRequestEvents merged PR status", () => {
  it("records merged status when a pull_request closed webhook has merged=true", async () => {
    const store = new MemoryStore()
    const sha = "a".repeat(40)
    await store.createSession(makeSession({
      id: "sess-merge", userId: "user-1", createdAt: "2026-04-14T00:00:00.000Z",
    }))
    await store.upsertSessionPullRequest({
      repository: "Example/project", prNumber: 42, sessionId: "sess-merge", branch: "feat/x", headSha: sha,
      status: "open",
    })
    const events = new PullRequestEvents(
      store,
      {
        appSlug: async () => "moyai",
        isRegisteredGitHubLogin: async () => true,
        sessionPullRequestDetails: async () => ({ state: "closed", mergeable: null, mergeableState: "clean", headSha: sha }),
      },
    )

    const mergedResult = await events.handleWebhook("pull_request", {
      action: "closed",
      repository: { full_name: "Example/project" },
      pull_request: { number: 42, head: { sha }, merged: true },
    }, "deliv-merge")
    assert.equal(mergedResult.handled, true)
    assert.equal((await store.getSessionPullRequest("Example/project", 42))?.status, "merged")
  })
})

import assert from "node:assert/strict"
import { createHmac, randomBytes } from "node:crypto"
import { describe, it } from "node:test"
import Fastify from "fastify"
import { AutomationSchema, type Automation } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import type { LiteLLMGateway } from "../gateway/litellm.js"
import type { AutomationScheduler } from "./automations.js"
import { extractCorrelationValue, hookCorrelationKey, matchesAutomationTrigger, registerIntegrationRoutes } from "./integrations.js"
import { AutomationService } from "../runtime/automation-service.js"

const slackSecret = "slack-test-signing-secret"
const webhookSecret = "webhook-test-shared-secret"
const timestamp = "2026-01-01T00:00:00.000Z"

async function fixture(env: NodeJS.ProcessEnv = {}) {
  const config = loadConfig({ MOYAI_AUTH_MODE: "dev", ...env })
  const store = new MemoryStore()
  const triggered: string[] = []
  for (const provider of ["slack", "webhook"] as const) {
    await store.upsertAutomation(AutomationSchema.parse({ id: `auto-${provider}`, name: provider, ownerId: "user-dev", triggerType: "webhook", webhookProvider: provider, prompt: "Handle this event", createdAt: timestamp, updatedAt: timestamp }))
  }
  const scheduler = { trigger: async (auto: Automation) => { triggered.push(auto.id); return `session-${auto.id}` } } as unknown as AutomationScheduler
  const app = Fastify()
  registerIntegrationRoutes(app, config, store, scheduler, {} as LiteLLMGateway)
  // A sibling route must retain normal JSON parsing after the hook parser is installed.
  app.post("/api/parser-check", async (request, reply) => {
    const parsed = request.body as { ordinary?: unknown } | null
    return reply.type("application/json").send({ ordinary: parsed?.ordinary === "JSON" ? "JSON" : null })
  })
  return { app, store, triggered }
}

function slackHeaders(body: string, seconds = Math.floor(Date.now() / 1000), secret = slackSecret) {
  return {
    "content-type": "application/json",
    "x-slack-request-timestamp": String(seconds),
    "x-slack-signature": `v0=${createHmac("sha256", secret).update(`v0:${seconds}:${body}`).digest("hex")}`,
  }
}

const mention = '{ "type": "event_callback", "event_id": "Ev-mention", "event": { "type": "app_mention", "text": "Check café ☕" } }\n'

describe("inbound trigger verification", () => {
  it("fails closed without secrets outside dev or with GitHub configuration", async () => {
    for (const env of [{ MOYAI_AUTH_MODE: "local" }, { GITHUB_ORGANIZATION: "example-org" }]) {
      const { app, triggered } = await fixture(env)
      try {
        for (const provider of ["slack", "webhook"]) {
          const response = await app.inject({ method: "POST", url: `/hooks/${provider}`, payload: { type: "url_verification", challenge: "challenge" } })
          assert.equal(response.statusCode, 503)
        }
        assert.deepEqual(triggered, [])
      } finally { await app.close() }
    }
  })

  it("enforces configured webhook bearer credentials, then deduplicates accepted deliveries", async () => {
    const { app, triggered } = await fixture({ MOYAI_WEBHOOK_SECRET: webhookSecret })
    try {
      for (const authorization of [undefined, "Bearer wrong", `Basic ${webhookSecret}`, `Bearer ${webhookSecret}extra`]) {
        const response = await app.inject({ method: "POST", url: "/hooks/webhook", headers: { ...(authorization ? { authorization } : {}), "x-webhook-id": "delivery-1" }, payload: { event: "deploy" } })
        assert.equal(response.statusCode, 401)
      }
      assert.deepEqual(triggered, [])
      const response = await app.inject({ method: "POST", url: "/hooks/webhook", headers: { authorization: `Bearer ${webhookSecret}`, "x-webhook-id": "delivery-1" }, payload: { event: "deploy" } })
      assert.equal(response.statusCode, 200)
      assert.deepEqual(response.json().triggeredSessions, ["session-auto-webhook"])
      const duplicate = await app.inject({ method: "POST", url: "/hooks/webhook", headers: { authorization: `Bearer ${webhookSecret}`, "x-webhook-id": "delivery-1" }, payload: { event: "deploy" } })
      assert.equal(duplicate.json().deduplicated, true)
      assert.deepEqual(triggered, ["auto-webhook"])
    } finally { await app.close() }
  })

  it("verifies the exact Slack bytes and rejects missing, tampered, wrong, stale, and future signatures", async (t) => {
    const { app, triggered } = await fixture({ SLACK_SIGNING_SECRET: slackSecret })
    try {
      const now = Math.floor(Date.now() / 1000)
      // Keep the future timestamp outside the five-minute window even in a slow suite.
      t.mock.method(Date, "now", () => now * 1000)
      const invalid = [
        { headers: { "content-type": "application/json" }, payload: mention },
        { headers: { "content-type": "application/json", "x-slack-signature": slackHeaders(mention)["x-slack-signature"] }, payload: mention },
        { headers: slackHeaders(mention, now, "wrong-secret"), payload: mention },
        { headers: slackHeaders(mention, now - 301), payload: mention },
        { headers: slackHeaders(mention, now + 301), payload: mention },
        { headers: slackHeaders(mention), payload: mention.trim() },
        { headers: slackHeaders(mention), payload: mention.replace("café", "different") },
      ]
      for (const request of invalid) {
        const response = await app.inject({ method: "POST", url: "/hooks/slack", ...request })
        assert.equal(response.statusCode, 401)
        assert.doesNotMatch(response.body, /slack-test-signing-secret|Check café/)
      }
      assert.deepEqual(triggered, [])
      const response = await app.inject({ method: "POST", url: "/hooks/slack", headers: slackHeaders(mention), payload: mention })
      assert.equal(response.statusCode, 200)
      assert.deepEqual(response.json().triggeredSessions, ["session-auto-slack"])
      const duplicate = await app.inject({ method: "POST", url: "/hooks/slack", headers: { ...slackHeaders(mention), "x-webhook-id": "different-unsigned-id" }, payload: mention })
      assert.equal(duplicate.json().deduplicated, true)
      assert.deepEqual(triggered, ["auto-slack"])
      const parser = await app.inject({ method: "POST", url: "/api/parser-check", payload: { ordinary: "JSON" } })
      assert.deepEqual(parser.json(), { ordinary: "JSON" })
    } finally { await app.close() }
  })

  it("authenticates URL challenges and ignores everything except app_mention event envelopes", async () => {
    const { app, triggered } = await fixture({ SLACK_SIGNING_SECRET: slackSecret })
    try {
      const payload = JSON.stringify({ type: "url_verification", challenge: "verify-me" })
      assert.equal((await app.inject({ method: "POST", url: "/hooks/slack", headers: { "content-type": "application/json" }, payload })).statusCode, 401)
      const challenge = await app.inject({ method: "POST", url: "/hooks/slack", headers: slackHeaders(payload), payload })
      assert.deepEqual(challenge.json(), { challenge: "verify-me" })
      for (const body of [
        {},
        { type: "app_mention" },
        { event: { type: "app_mention" }, event_id: "bare-event" },
        { type: "event_callback", event: { type: "app_mention" } },
        { type: "event_callback", event_id: "message", event: { type: "message" } },
      ]) {
        const payload = JSON.stringify(body)
        const response = await app.inject({ method: "POST", url: "/hooks/slack", headers: slackHeaders(payload), payload })
        assert.equal(response.statusCode, 200)
        assert.equal(response.json().ignored, true)
      }
      assert.deepEqual(triggered, [])
    } finally { await app.close() }
  })

  it("preserves unsigned hooks only in isolated dev mode", async () => {
    const { app, triggered } = await fixture()
    try {
      const challenge = await app.inject({ method: "POST", url: "/hooks/slack", payload: { type: "url_verification", challenge: "dev-challenge" } })
      assert.deepEqual(challenge.json(), { challenge: "dev-challenge" })
      const response = await app.inject({ method: "POST", url: "/hooks/webhook", payload: { event: "dev-test" } })
      assert.equal(response.statusCode, 200)
      assert.deepEqual(triggered, ["auto-webhook"])
    } finally { await app.close() }
  })

  it("reports nonsecret trigger configuration and public endpoints only to authenticated users", async () => {
    const { app } = await fixture({ SLACK_SIGNING_SECRET: slackSecret, MOYAI_PUBLIC_URL: "https://moyai.example.com/app/", GITHUB_ORGANIZATION: "example-org" })
    try {
      const response = await app.inject("/api/integrations/triggers/status")
      assert.equal(response.statusCode, 200)
      assert.deepEqual(response.json(), {
        verificationRequired: true,
        triggers: [
          { provider: "slack", configured: true, verification: "slack-signature", endpoint: "https://moyai.example.com/app/hooks/slack", accepting: true },
          { provider: "webhook", configured: false, verification: "bearer-token", endpoint: "https://moyai.example.com/app/hooks/webhook", accepting: false },
        ],
      })
      assert.doesNotMatch(response.body, /slack-test-signing-secret/)
    } finally { await app.close() }
    const unauthorized = await fixture({ MOYAI_AUTH_MODE: "local" })
    try { assert.equal((await unauthorized.app.inject("/api/integrations/triggers/status")).statusCode, 401) }
    finally { await unauthorized.app.close() }
  })

  it("scopes Slack automations by triggerFilter and authenticates per-automation webhook endpoints", async () => {
    const { app, store, triggered } = await fixture()
    const tokenA = randomBytes(16).toString("hex")
    const tokenB = randomBytes(16).toString("hex")
    await store.upsertAutomation(AutomationSchema.parse({
      id: "auto-slack-eng",
      name: "Eng Slack",
      ownerId: "alice",
      triggerType: "webhook",
      webhookProvider: "slack",
      triggerFilter: { channelId: "C_ENG", textContains: "deploy" },
      prompt: "Handle eng deploy",
      createdAt: timestamp,
      updatedAt: timestamp,
    }))
    await store.upsertAutomation(AutomationSchema.parse({
      id: "auto-hook-a",
      name: "Scoped Hook A",
      ownerId: "alice",
      triggerType: "webhook",
      webhookProvider: "webhook",
      triggerFilter: { eventType: "release" },
      webhookToken: tokenA,
      prompt: "Handle release A",
      createdAt: timestamp,
      updatedAt: timestamp,
    }))
    await store.upsertAutomation(AutomationSchema.parse({
      id: "auto-hook-b",
      name: "Scoped Hook B",
      ownerId: "bob",
      triggerType: "webhook",
      webhookProvider: "webhook",
      webhookToken: tokenB,
      prompt: "Handle hook B",
      createdAt: timestamp,
      updatedAt: timestamp,
    }))
    try {
      await store.recordWebhookDelivery("pre-upgrade")
      const replay = await app.inject({
        method: "POST", url: "/hooks/webhook", headers: { "x-webhook-id": "pre-upgrade" }, payload: {},
      })
      assert.equal(replay.json().deduplicated, true)
      assert.deepEqual(triggered, [])
      // Slack filter: wrong channel does not trigger auto-slack-eng (only legacy unfiltered auto-slack)
      await app.inject({
        method: "POST",
        url: "/hooks/slack",
        payload: { type: "event_callback", event_id: "ev-other", event: { type: "app_mention", channel: "C_OTHER", text: "deploy now" } },
      })
      assert.deepEqual(triggered, ["auto-slack"])
      triggered.length = 0

      // Matching channel + text triggers auto-slack-eng too
      await app.inject({
        method: "POST",
        url: "/hooks/slack",
        payload: { type: "event_callback", event_id: "ev-eng", event: { type: "app_mention", channel: "C_ENG", text: "please deploy" } },
      })
      assert.deepEqual(triggered.sort(), ["auto-slack", "auto-slack-eng"])
      triggered.length = 0

      // Shared /hooks/webhook does NOT fan out to token-scoped automations
      await app.inject({ method: "POST", url: "/hooks/webhook", headers: { "x-webhook-id": "shared-1" }, payload: { event: "release" } })
      assert.deepEqual(triggered, ["auto-webhook"])
      triggered.length = 0

      // Per-automation webhook rejects wrong token
      const badAuth = await app.inject({
        method: "POST",
        url: "/hooks/automations/auto-hook-a",
        headers: { authorization: `Bearer ${tokenB}`, "x-webhook-id": "scoped-1" },
        payload: { event: "release" },
      })
      assert.equal(badAuth.statusCode, 401)

      // Per-automation webhook respects triggerFilter
      const ignored = await app.inject({
        method: "POST",
        url: "/hooks/automations/auto-hook-a",
        headers: { authorization: `Bearer ${tokenA}`, "x-webhook-id": "scoped-ignored" },
        payload: { event: "ping" },
      })
      assert.equal(ignored.statusCode, 200)
      assert.equal(ignored.json().ignored, true)
      assert.deepEqual(triggered, [])

      // Per-automation webhook triggers ONLY auto-hook-a and deduplicates retries
      const ok = await app.inject({
        method: "POST",
        url: "/hooks/automations/auto-hook-a",
        headers: { authorization: `Bearer ${tokenA}`, "x-webhook-id": "scoped-2" },
        payload: { event: "release" },
      })
      assert.equal(ok.statusCode, 200)
      assert.deepEqual(triggered, ["auto-hook-a"])

      const dup = await app.inject({
        method: "POST",
        url: "/hooks/automations/auto-hook-a",
        headers: { authorization: `Bearer ${tokenA}`, "x-webhook-id": "scoped-2" },
        payload: { event: "release" },
      })
      assert.equal(dup.json().deduplicated, true)
      assert.deepEqual(triggered, ["auto-hook-a"])

      // Shared /hooks/webhook delivery IDs cannot suppress scoped /hooks/automations/:id deliveries
      triggered.length = 0
      await app.inject({
        method: "POST",
        url: "/hooks/webhook",
        headers: { "x-webhook-id": "hook:automation:auto-hook-a:scoped-3" },
        payload: { event: "release" },
      })
      const scopedAfterShared = await app.inject({
        method: "POST",
        url: "/hooks/automations/auto-hook-a",
        headers: { authorization: `Bearer ${tokenA}`, "x-webhook-id": "scoped-3" },
        payload: { event: "release" },
      })
      assert.equal(scopedAfterShared.statusCode, 200)
      assert.equal(scopedAfterShared.json().deduplicated, false)
      assert.deepEqual(triggered, ["auto-webhook", "auto-hook-a"])
    } finally { await app.close() }
  })

  it("derives webhook correlation keys from the header or the triggerFilter path", async () => {
    const config = loadConfig({ MOYAI_AUTH_MODE: "dev" })
    const store = new MemoryStore()
    const token = randomBytes(16).toString("hex")
    const calls: Array<{ id: string; operationKey: string | undefined }> = []
    const scheduler = {
      trigger: async (auto: Automation, _context?: string, operationKey?: string) => {
        calls.push({ id: auto.id, operationKey })
        return `session-${auto.id}`
      },
    } as unknown as AutomationScheduler
    const app = Fastify()
    registerIntegrationRoutes(app, config, store, scheduler, {} as LiteLLMGateway)
    await store.upsertAutomation(AutomationSchema.parse({
      id: "auto-plain", name: "Plain", ownerId: "user-dev", triggerType: "webhook",
      webhookProvider: "webhook", prompt: "Handle event", createdAt: timestamp, updatedAt: timestamp,
    }))
    await store.upsertAutomation(AutomationSchema.parse({
      id: "auto-field", name: "Field", ownerId: "user-dev", triggerType: "webhook", webhookProvider: "webhook",
      triggerFilter: { correlationField: "issue.key" }, prompt: "Handle issue", createdAt: timestamp, updatedAt: timestamp,
    }))
    await store.upsertAutomation(AutomationSchema.parse({
      id: "auto-scoped", name: "Scoped", ownerId: "user-dev", triggerType: "webhook", webhookProvider: "webhook",
      webhookToken: token, triggerFilter: { correlationField: "issue.key" },
      prompt: "Handle scoped issue", createdAt: timestamp, updatedAt: timestamp,
    }))
    try {
      // No header and no matching path: both automations keep today's fresh-session behavior.
      await app.inject({ method: "POST", url: "/hooks/webhook", headers: { "x-webhook-id": "corr-0" }, payload: { event: "ping" } })
      assert.deepEqual(calls.map(call => call.operationKey), [undefined, undefined])
      calls.length = 0

      // The triggerFilter path correlates only the automation that configured it.
      await app.inject({
        method: "POST", url: "/hooks/webhook", headers: { "x-webhook-id": "corr-1" },
        payload: { issue: { key: "LIT-12173" }, action: "created" },
      })
      assert.deepEqual(calls, [
        { id: "auto-plain", operationKey: undefined },
        { id: "auto-field", operationKey: "hook-correlation:auto-field:LIT-12173" },
      ])
      calls.length = 0

      // An explicit header wins over the extracted field and applies to every matched automation.
      await app.inject({
        method: "POST", url: "/hooks/webhook",
        headers: { "x-webhook-id": "corr-2", "x-moyai-correlation-key": "ticket-42" },
        payload: { issue: { key: "LIT-12173" } },
      })
      assert.deepEqual(calls, [
        { id: "auto-plain", operationKey: "hook-correlation:auto-plain:ticket-42" },
        { id: "auto-field", operationKey: "hook-correlation:auto-field:ticket-42" },
      ])
      calls.length = 0

      // The per-automation scoped endpoint correlates the same way.
      await app.inject({
        method: "POST", url: "/hooks/automations/auto-scoped",
        headers: { authorization: `Bearer ${token}`, "x-webhook-id": "corr-3" },
        payload: { issue: { key: "LIT-12173" } },
      })
      assert.deepEqual(calls, [{ id: "auto-scoped", operationKey: "hook-correlation:auto-scoped:LIT-12173" }])
    } finally { await app.close() }
  })

  it("extracts correlation values only from primitive leaves and ignores blank headers", () => {
    const auto = AutomationSchema.parse({
      id: "auto-x", name: "X", ownerId: "alice", triggerType: "webhook", webhookProvider: "webhook",
      triggerFilter: { correlationField: "issue.key" }, prompt: "Handle", createdAt: timestamp, updatedAt: timestamp,
    })
    assert.equal(extractCorrelationValue({ issue: { key: "ABC-1" } }, "issue.key"), "ABC-1")
    assert.equal(extractCorrelationValue({ issue: { key: 17 } }, "issue.key"), "17")
    assert.equal(extractCorrelationValue({ issue: { key: " " } }, "issue.key"), undefined)
    assert.equal(extractCorrelationValue({ issue: { key: { nested: true } } }, "issue.key"), undefined)
    assert.equal(extractCorrelationValue({ issue: ["key"] }, "issue.key"), undefined)
    assert.equal(extractCorrelationValue({}, "issue.key"), undefined)
    assert.equal(hookCorrelationKey(auto, { issue: { key: "ABC-1" } }, undefined), "hook-correlation:auto-x:ABC-1")
    assert.equal(hookCorrelationKey(auto, {}, "  "), undefined)
    assert.equal(hookCorrelationKey(auto, {}, ["first", "second"]), "hook-correlation:auto-x:first")
    assert.equal(hookCorrelationKey({ ...auto, triggerFilter: null }, { issue: { key: "ABC-1" } }, undefined), undefined)
  })

  it("matches textContains only against string values, not JSON keys", () => {
    const auto = AutomationSchema.parse({
      id: "auto-text-filter",
      name: "Text filter",
      ownerId: "alice",
      triggerType: "webhook",
      webhookProvider: "webhook",
      triggerFilter: { textContains: "deploy" },
      prompt: "Handle deploy",
      createdAt: timestamp,
      updatedAt: timestamp,
    })
    assert.equal(matchesAutomationTrigger(auto, "webhook", { deploy: "noop", status: "ok" }), false)
    assert.equal(matchesAutomationTrigger(auto, "webhook", { action: "deploy-prod" }), true)
  })

  it("releases scoped webhook deduplication when trigger fails so retries succeed", async () => {
    const config = loadConfig({ MOYAI_AUTH_MODE: "dev" })
    const store = new MemoryStore()
    const token = randomBytes(24).toString("hex")
    await store.upsertAutomation(AutomationSchema.parse({
      id: "auto-retry",
      name: "Retry hook",
      ownerId: "alice",
      triggerType: "webhook",
      webhookProvider: "webhook",
      webhookToken: token,
      prompt: "Handle retry",
      createdAt: timestamp,
      updatedAt: timestamp,
    }))
    let attempts = 0
    const scheduler = {
      trigger: async () => {
        attempts += 1
        if (attempts === 1) throw new Error("transient failure")
        return "session-retry-ok"
      },
    } as unknown as AutomationScheduler
    const app = Fastify()
    registerIntegrationRoutes(app, config, store, scheduler, {} as LiteLLMGateway)
    await app.ready()
    try {
      const first = await app.inject({
        method: "POST",
        url: "/hooks/automations/auto-retry",
        headers: { authorization: `Bearer ${token}`, "x-webhook-id": "retry-1" },
        payload: { event: "deploy" },
      })
      assert.equal(first.statusCode, 500)

      const second = await app.inject({
        method: "POST",
        url: "/hooks/automations/auto-retry",
        headers: { authorization: `Bearer ${token}`, "x-webhook-id": "retry-1" },
        payload: { event: "deploy" },
      })
      assert.equal(second.statusCode, 200)
      assert.equal(second.json().deduplicated, false)
      assert.deepEqual(second.json().triggeredSessions, ["session-retry-ok"])
    } finally { await app.close() }
  })

  it("preserves legacy null webhookToken when updating an existing legacy webhook automation", async () => {
    const config = loadConfig({ MOYAI_AUTH_MODE: "dev" })
    const store = new MemoryStore()
    const scheduler = { schedule: async () => {}, unschedule: async () => {}, trigger: async () => null } as unknown as AutomationScheduler
    const legacy = AutomationSchema.parse({
      id: "auto-legacy-webhook",
      name: "Legacy hook",
      ownerId: "alice",
      triggerType: "webhook",
      webhookProvider: "webhook",
      webhookToken: null,
      prompt: "Handle legacy",
      createdAt: timestamp,
      updatedAt: timestamp,
    })
    await store.upsertAutomation(legacy)
    const service = new AutomationService(config, store, scheduler)
    const updated = await service.update("alice", legacy.id, { name: "Legacy hook renamed" })
    assert.equal(updated.webhookToken, null)
  })

  it("releases scoped webhook deduplication and returns 503 when background trigger returns null", async () => {
    const config = loadConfig({ MOYAI_AUTH_MODE: "dev" })
    const store = new MemoryStore()
    const token = ["null", "retry", "token"].join("-")
    let attempts = 0
    const scheduler = {
      schedule: async () => {},
      unschedule: async () => {},
      trigger: async () => {
        attempts += 1
        return attempts === 1 ? null : "session-retry-after-null"
      },
    } as unknown as AutomationScheduler
    await store.upsertAutomation(AutomationSchema.parse({
      id: "auto-null-retry",
      name: "Null retry hook",
      ownerId: "alice",
      triggerType: "webhook",
      webhookProvider: "webhook",
      webhookToken: token,
      prompt: "Handle event",
      createdAt: timestamp,
      updatedAt: timestamp,
    }))
    const app = Fastify()
    registerIntegrationRoutes(app, config, store, scheduler, {} as LiteLLMGateway)
    await app.ready()
    try {
      const first = await app.inject({
        method: "POST",
        url: "/hooks/automations/auto-null-retry",
        headers: { authorization: `Bearer ${token}`, "x-webhook-id": "null-retry-1" },
        payload: { event: "deploy" },
      })
      assert.equal(first.statusCode, 503)
      assert.equal(first.json().ok, false)

      const second = await app.inject({
        method: "POST",
        url: "/hooks/automations/auto-null-retry",
        headers: { authorization: `Bearer ${token}`, "x-webhook-id": "null-retry-1" },
        payload: { event: "deploy" },
      })
      assert.equal(second.statusCode, 200)
      assert.equal(second.json().deduplicated, false)
      assert.deepEqual(second.json().triggeredSessions, ["session-retry-after-null"])
    } finally { await app.close() }
  })

  it("merges partial triggerFilter updates instead of dropping existing constraints", async () => {
    const config = loadConfig({ MOYAI_AUTH_MODE: "dev" })
    const store = new MemoryStore()
    const scheduler = { schedule: async () => {}, unschedule: async () => {}, trigger: async () => null } as unknown as AutomationScheduler
    const auto = AutomationSchema.parse({
      id: "auto-filter-merge",
      name: "Filtered hook",
      ownerId: "alice",
      triggerType: "webhook",
      webhookProvider: "slack",
      triggerFilter: { channelId: "C123", eventType: "app_mention" },
      prompt: "Triage",
      createdAt: timestamp,
      updatedAt: timestamp,
    })
    await store.upsertAutomation(auto)
    const service = new AutomationService(config, store, scheduler)
    const updated = await service.update("alice", auto.id, { triggerFilter: { textContains: "urgent" } })
    assert.deepEqual(updated.triggerFilter, { channelId: "C123", eventType: "app_mention", textContains: "urgent" })
    const cleared = await service.update("alice", auto.id, { triggerFilter: null })
    assert.equal(cleared.triggerFilter, null)
  })
})

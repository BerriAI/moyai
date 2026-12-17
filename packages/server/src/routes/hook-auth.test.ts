import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { describe, it } from "node:test"
import Fastify from "fastify"
import { AutomationSchema, type Automation } from "@commit/shared"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import type { LiteLLMGateway } from "../gateway/litellm.js"
import type { AutomationScheduler } from "./automations.js"
import { registerIntegrationRoutes } from "./integrations.js"

const slackSecret = "slack-test-signing-secret"
const webhookSecret = "webhook-test-shared-secret"
const timestamp = "2026-01-01T00:00:00.000Z"

async function fixture(env: NodeJS.ProcessEnv = {}) {
  const config = loadConfig({ COMMIT_AUTH_MODE: "dev", ...env })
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
  return { app, triggered }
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
    for (const env of [{ COMMIT_AUTH_MODE: "local" }, { GITHUB_ORGANIZATION: "example-org" }]) {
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
    const { app, triggered } = await fixture({ COMMIT_WEBHOOK_SECRET: webhookSecret })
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
    const { app } = await fixture({ SLACK_SIGNING_SECRET: slackSecret, COMMIT_PUBLIC_URL: "https://commit.example.com/app/", GITHUB_ORGANIZATION: "example-org" })
    try {
      const response = await app.inject("/api/integrations/triggers/status")
      assert.equal(response.statusCode, 200)
      assert.deepEqual(response.json(), {
        verificationRequired: true,
        triggers: [
          { provider: "slack", configured: true, verification: "slack-signature", endpoint: "https://commit.example.com/app/hooks/slack", accepting: true },
          { provider: "webhook", configured: false, verification: "bearer-token", endpoint: "https://commit.example.com/app/hooks/webhook", accepting: false },
        ],
      })
      assert.doesNotMatch(response.body, /slack-test-signing-secret/)
    } finally { await app.close() }
    const unauthorized = await fixture({ COMMIT_AUTH_MODE: "local" })
    try { assert.equal((await unauthorized.app.inject("/api/integrations/triggers/status")).statusCode, 401) }
    finally { await unauthorized.app.close() }
  })
})

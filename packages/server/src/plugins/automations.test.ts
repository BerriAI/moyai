import assert from "node:assert/strict"
import { describe, it } from "node:test"
import Fastify from "fastify"
import { AutomationSchema } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import type { AutomationScheduler } from "../routes/automations.js"
import type { Trigger } from "./api.js"
import { automationsPlugin } from "./automations.js"

const timestamp = "2026-01-01T00:00:00.000Z"

describe("automations plugin", () => {
  it("registers the cron and webhook triggers through the plugin API", async () => {
    const config = loadConfig({ MOYAI_AUTH_MODE: "dev", MOYAI_WEBHOOK_SECRET: "shared-secret" })
    const store = new MemoryStore()
    await store.upsertAutomation(AutomationSchema.parse({
      id: "auto-webhook", name: "webhook", ownerId: "user-dev", triggerType: "webhook", webhookProvider: "webhook",
      prompt: "Handle this event", createdAt: timestamp, updatedAt: timestamp,
    }))
    const calls: string[] = []
    const scheduler = {
      syncAll: async () => { calls.push("syncAll") },
      stopAll: () => { calls.push("stopAll") },
      trigger: async (auto: { id: string }) => { calls.push(`trigger:${auto.id}`); return "session-1" },
    } as unknown as AutomationScheduler
    const plugin = automationsPlugin(config, store, { startTask: async () => null }, scheduler)

    const triggers = new Map<string, Trigger>()
    plugin.register({ trigger: trigger => { triggers.set(trigger.id, trigger) } })
    assert.equal(plugin.id, "automations")
    assert.deepEqual([...triggers.keys()], ["cron", "webhook"])
    // Registering only describes the triggers. Nothing is scheduled or mounted yet.
    assert.deepEqual(calls, [])

    const cron = triggers.get("cron")!
    assert.equal(cron.routes, undefined)
    await cron.start!()
    cron.stop!()
    assert.deepEqual(calls, ["syncAll", "stopAll"])

    const webhook = triggers.get("webhook")!
    assert.equal(webhook.start, undefined)
    assert.equal(webhook.stop, undefined)
    const app = Fastify()
    webhook.routes!(app)
    await app.ready()
    try {
      const response = await app.inject({
        method: "POST", url: "/hooks/webhook",
        headers: { authorization: "Bearer shared-secret", "x-webhook-id": "delivery-1" },
        payload: { event: "deploy" },
      })
      assert.equal(response.statusCode, 200)
      assert.deepEqual(response.json().triggeredSessions, ["session-1"])
      assert.deepEqual(calls, ["syncAll", "stopAll", "trigger:auto-webhook"])
    } finally {
      await app.close()
    }
  })

  it("builds the scheduler its triggers and service share", () => {
    const plugin = automationsPlugin(loadConfig({ MOYAI_AUTH_MODE: "dev" }), new MemoryStore(), { startTask: async () => null })
    assert.equal(plugin.scheduler.nextRun("missing"), null)
    assert.ok(plugin.service)
  })
})

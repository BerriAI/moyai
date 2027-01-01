import assert from "node:assert/strict"
import { it } from "node:test"
import { MemoryStore } from "../db/store.js"
import { outcomeStore } from "../plugins/outcomes/store.js"
import { currentBotOutcome } from "./outcomes.js"

const at = "2026-11-20T09:00:00.000Z"
const outcome = { id: "paused", ownerId: "owner", botId: "bot", statement: "Grow downloads", state: "paused" as const,
  automationId: null, cronExpression: null, timezone: "UTC", createdAt: at, updatedAt: at }
const metric = { id: "m1", name: "Downloads", unit: "count", howComputed: "pypistats", kind: "level" as const, target: null,
  isPrimary: true, points: [], updatedAt: at }

it("finds the outcome a bot is working on for its owner, with its primary metric", async () => {
  const store = new MemoryStore()
  const bot = { id: "bot", ownerId: "owner" }
  assert.deepEqual(await currentBotOutcome(store, bot), { any: false, outcome: undefined, metric: undefined })

  await outcomeStore(store).upsertOutcome(outcome)
  await outcomeStore(store).upsertOutcome({ ...outcome, id: "other-bot", botId: "other", state: "active" })
  await outcomeStore(store).upsertOutcome({ ...outcome, id: "other-owner", ownerId: "someone", state: "active" })
  assert.deepEqual(await currentBotOutcome(store, bot), { any: true, outcome: undefined, metric: undefined }, "a paused outcome was still chosen")

  await outcomeStore(store).upsertOutcome({ ...outcome, id: "active", state: "active" })
  assert.equal((await currentBotOutcome(store, bot)).outcome?.id, "active")
  assert.equal((await currentBotOutcome(store, bot)).metric, undefined)
  await outcomeStore(store).updateOutcomeData("active", data => ({ ...data, metrics: [metric] }))
  assert.equal((await currentBotOutcome(store, bot)).metric?.id, "m1")
})

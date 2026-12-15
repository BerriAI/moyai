import { describe, it } from "node:test"
import assert from "node:assert/strict"
import Fastify from "fastify"
import { RunSchema, SessionSchema } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import type { SessionOrchestrator } from "../runtime/lifecycle.js"
import { registerBotRoutes } from "./bots.js"

function fixture() {
  const app = Fastify()
  const store = new MemoryStore()
  const sessions: Parameters<SessionOrchestrator["createSession"]>[0][] = []
  const turns: Parameters<SessionOrchestrator["startTurn"]>[0][] = []
  const now = new Date().toISOString()
  registerBotRoutes(app, loadConfig({ MOYAI_AUTH_MODE: "dev" }), store, {
    async createSession(input) {
      sessions.push(input)
      return SessionSchema.parse({ ...input, id: "session-test", title: input.title, harnessId: input.harnessId, blueprintId: input.blueprintId, modelId: input.modelId, lastActiveAt: now, createdAt: now, updatedAt: now })
    },
    async startTurn(input) {
      turns.push(input)
      return { deduplicated: false, run: RunSchema.parse({ id: "run-test", ...input, operationKey: "op-test", status: "queued", harnessId: "claude-code", modelId: "gpt-6.2-sol", writerEpoch: 0, startedAt: now }) }
    },
  })
  return { app, store, sessions, turns }
}

describe("bot customization and delegation", () => {
  it("defaults existing clients and persists custom avatars through updates", async t => {
    const { app, store } = fixture()
    t.after(() => app.close())
    const created = await app.inject({ method: "POST", url: "/api/bots", payload: { name: "  Reviewer  ", description: "Review code", systemPrompt: "Find concrete bugs." } })
    assert.equal(created.statusCode, 201)
    const original = created.json().bot
    assert.equal(original.name, "Reviewer")
    assert.equal(original.avatarIcon, "bot")
    assert.equal(original.avatarColor, "violet")

    const patched = await app.inject({ method: "PATCH", url: `/api/bots/${original.id}`, payload: { name: "Code reviewer", avatarIcon: "shield", avatarColor: "teal", harnessId: "codex", maxChildSessions: 3 } })
    assert.equal(patched.statusCode, 200)
    const updated = patched.json().bot
    assert.equal(updated.ownerId, original.ownerId)
    assert.equal(updated.id, original.id)
    assert.equal(updated.createdAt, original.createdAt)
    assert.equal(updated.description, original.description)
    assert.equal(updated.systemPrompt, original.systemPrompt)
    assert.equal(updated.avatarIcon, "shield")
    assert.equal(updated.avatarColor, "teal")
    assert.equal(updated.harnessId, "codex")
    assert.equal(updated.maxChildSessions, 3)
    assert.deepEqual(await store.getBot(original.id), updated)
    assert.deepEqual((await app.inject({ method: "GET", url: "/api/bots" })).json().bots, [updated])
  })

  it("rejects invalid settings and immutable field updates without changing the bot", async t => {
    const { app, store } = fixture()
    t.after(() => app.close())
    for (const payload of [{ name: " " }, { name: "Reviewer", avatarIcon: "unknown" }, { name: "Reviewer", avatarColor: "unknown" }, { name: "Reviewer", maxChildSessions: -1 }]) {
      const response = await app.inject({ method: "POST", url: "/api/bots", payload })
      assert.equal(response.statusCode, 400)
      assert.ok(response.json().error)
    }
    assert.equal((await store.listBots()).length, 0)
    const original = (await app.inject({ method: "POST", url: "/api/bots", payload: { name: "Reviewer" } })).json().bot
    for (const payload of [{ id: "different" }, { ownerId: "another-owner" }, { createdAt: "changed" }, { name: " " }, { avatarColor: "unknown" }]) {
      const response = await app.inject({ method: "PATCH", url: `/api/bots/${original.id}`, payload })
      assert.equal(response.statusCode, 400)
      assert.deepEqual(await store.getBot(original.id), original)
    }
    assert.equal((await app.inject({ method: "PATCH", url: "/api/bots/missing", payload: { name: "Reviewer" } })).statusCode, 404)
  })

  it("generates a new identity for repeated template input instead of overwriting an existing bot", async t => {
    const { app, store } = fixture()
    t.after(() => app.close())
    const first = (await app.inject({ method: "POST", url: "/api/bots", payload: { id: "template-reviewer", name: "Reviewer", systemPrompt: "Original instructions." } })).json().bot
    const second = (await app.inject({ method: "POST", url: "/api/bots", payload: { id: first.id, name: "Different reviewer", systemPrompt: "New instructions." } })).json().bot
    assert.notEqual(first.id, "template-reviewer")
    assert.notEqual(second.id, first.id)
    assert.deepEqual(await store.getBot(first.id), first)
    assert.equal((await store.listBots()).length, 2)
  })

  it("requires a meaningful task and refuses disabled bots before creating a session", async t => {
    const { app, sessions, turns } = fixture()
    t.after(() => app.close())
    const bot = (await app.inject({ method: "POST", url: "/api/bots", payload: { name: "Reviewer", systemPrompt: "Find concrete bugs.", harnessId: "codex" } })).json().bot
    for (const payload of [{}, { prompt: "" }, { prompt: "  " }, { prompt: 12 }]) {
      assert.equal((await app.inject({ method: "POST", url: `/api/bots/${bot.id}/delegate`, payload })).statusCode, 400)
    }
    assert.equal(sessions.length, 0)
    const delegated = await app.inject({ method: "POST", url: `/api/bots/${bot.id}/delegate`, payload: { prompt: "  Review PR 941  ", parentSessionId: "parent" } })
    assert.equal(delegated.statusCode, 201)
    assert.equal(sessions[0]?.botId, bot.id)
    assert.equal(sessions[0]?.harnessId, "codex")
    assert.equal(sessions[0]?.parentSessionId, "parent")
    assert.equal(turns[0]?.prompt, "Find concrete bugs.\n\nReview PR 941")
    await app.inject({ method: "PATCH", url: `/api/bots/${bot.id}`, payload: { enabled: false } })
    const disabled = await app.inject({ method: "POST", url: `/api/bots/${bot.id}/delegate`, payload: { prompt: "Review another PR" } })
    assert.equal(disabled.statusCode, 400)
    assert.match(disabled.json().error, /disabled/)
    assert.equal(sessions.length, 1)
  })
})

import assert from "node:assert/strict"
import { test } from "node:test"
import Fastify from "fastify"
import { SessionSchema } from "@moyai/shared"
import { signSessionToken, type AuthUser } from "../auth/auth.js"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import type { SkillsHub } from "../gateway/skills.js"
import type { SessionOrchestrator } from "../runtime/lifecycle.js"
import { readFollowUpMode, writeFollowUpMode } from "../session-defaults.js"
import { registerSessionRoutes } from "./sessions.js"

const config = loadConfig({ MOYAI_AUTH_MODE: "local" })
const sender: AuthUser = {
  id: "sender", subject: "directory-sender", email: "sender@example.test", name: "Sender", role: "member", teamId: null,
}

const session = SessionSchema.parse({
  id: "sess-1", title: "Running task", userId: sender.id, teamId: sender.teamId,
  harnessId: "claude-code", blueprintId: "portable-default", modelId: "model-1",
  lastActiveAt: "2026-12-16T00:00:00.000Z", createdAt: "2026-12-16T00:00:00.000Z", updatedAt: "2026-12-16T00:00:00.000Z",
})

async function fixture(queuesFollowUps: boolean) {
  const app = Fastify()
  const store = new MemoryStore()
  await store.createSession(session)
  const calls: string[] = []
  const orchestrator = {
    queuesFollowUps,
    steerWebTurn: async () => { calls.push("steer"); return { outcome: "injected", activeRun: { id: "run-active" } } },
    startWebTurn: async () => { calls.push("queue"); return { run: { id: "run-queued" } } },
  } as unknown as SessionOrchestrator
  registerSessionRoutes(app, config, store, orchestrator, { select: async () => ({}) } as unknown as SkillsHub, async () => null)
  const send = (steer?: boolean) => app.inject({
    method: "POST", url: "/api/sessions/sess-1/messages", payload: { content: "Also check the tests", steer },
    headers: { authorization: `Bearer ${signSessionToken(sender, config.sessionSecret)}` },
  })
  return { app, store, calls, send }
}

test("a follow-up steers the running turn unless its sender chose to queue", async t => {
  const { app, store, calls, send } = await fixture(true)
  t.after(() => app.close())
  assert.equal(await readFollowUpMode(store, "directory-sender"), "steer")
  assert.deepEqual((await send()).json(), { run: { id: "run-active" }, steered: true })

  await writeFollowUpMode(store, "directory-sender", "queue")
  assert.equal(await readFollowUpMode(store, "directory-sender"), "queue")
  assert.deepEqual((await send()).json(), { run: { id: "run-queued" } })
  // Asking to send one message now overrides the saved choice for that message only.
  assert.equal((await send(true)).json().steered, true)
  assert.deepEqual((await send(false)).json(), { run: { id: "run-queued" } })

  // Another person's choice leaves this sender steering.
  await writeFollowUpMode(store, "directory-sender", "steer")
  await writeFollowUpMode(store, "someone-else", "queue")
  assert.equal((await store.getSetting("follow_up_mode:directory-sender")), null)
  assert.equal((await send()).json().steered, true)
  assert.deepEqual(calls, ["steer", "queue", "steer", "queue", "steer"])
})

test("a server that cannot queue follow-ups keeps steering for someone who chose to queue", async t => {
  const { app, store, calls, send } = await fixture(false)
  t.after(() => app.close())
  await writeFollowUpMode(store, "directory-sender", "queue")
  assert.equal((await send()).json().steered, true)
  assert.deepEqual(calls, ["steer"])
})

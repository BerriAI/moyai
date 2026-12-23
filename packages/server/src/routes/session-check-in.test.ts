import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { it } from "node:test"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { createServer } from "../index.js"
import { WarmEndpointPoolProvider } from "../runtime/opensandbox.js"
import { sessionCheckIn, type SessionWake } from "../runtime/session-wakes.js"

const wake = (patch: Partial<SessionWake>): SessionWake => ({
  id: randomUUID(), sessionId: "s", userId: "user-dev", teamId: null, originRunId: "run", slack: false,
  prompt: "Check the review bots", dueAt: null, ...patch,
})

it("a check-in is the next timer, or the pull request event a session is waiting for", () => {
  assert.equal(sessionCheckIn([]), undefined)
  // The earliest timer wins, and one one-time timer means the session is mid-task.
  assert.deepEqual(sessionCheckIn([
    wake({ dueAt: "2026-12-23T10:00:00.000Z", cron: "0 10 * * *" }), wake({ dueAt: "2026-12-23T09:23:00.000Z" }),
  ]), { at: "2026-12-23T09:23:00.000Z" })
  assert.deepEqual(sessionCheckIn([wake({ dueAt: "2026-12-23T10:00:00.000Z", cron: "0 10 * * *" })]),
    { at: "2026-12-23T10:00:00.000Z", recurring: true })
  const watch = { repository: "o/r", prNumber: 7, event: "ci_completed" as const }
  assert.deepEqual(sessionCheckIn([wake({ watch })]), { at: null, waitingOn: "ci" })
  assert.deepEqual(sessionCheckIn([wake({ watch: { ...watch, event: "pr_comment" } })]), { at: null, waitingOn: "review" })
  // A schedule beside a watch is still a task in progress.
  assert.deepEqual(sessionCheckIn([wake({ watch }), wake({ dueAt: "2026-12-23T10:00:00.000Z", cron: "0 10 * * *" })]),
    { at: "2026-12-23T10:00:00.000Z" })
  // Goal ticks already show as the goal's own state.
  assert.equal(sessionCheckIn([wake({ dueAt: "2026-12-23T09:23:00.000Z", goalId: "goal" })]), undefined)
})

it("the session list tells the owner when a quiet session will check back", async t => {
  const store = new MemoryStore()
  const { app, orchestrator, close } = await createServer({
    config: loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false" }),
    store, sandboxes: new WarmEndpointPoolProvider([]),
  })
  const waiting = await orchestrator.createSession({ userId: "user-dev", title: "Botloop" })
  const settled = await orchestrator.createSession({ userId: "user-dev", title: "Done" })
  t.after(async () => {
    for (const session of [waiting, settled]) await store.deleteSession(session.id).catch(() => {})
    await close()
  })
  const soon = new Date(Date.now() + 10 * 60_000).toISOString()
  await store.saveWake(wake({ sessionId: waiting.id, dueAt: soon }))
  // Someone else's timer on the same session id never reaches this viewer.
  await store.saveWake(wake({ sessionId: settled.id, userId: "someone-else", dueAt: soon }))
  const { sessions } = (await app.inject({ method: "GET", url: "/api/sessions" })).json() as { sessions: { id: string; checkIn?: unknown }[] }
  assert.deepEqual(sessions.find(session => session.id === waiting.id)?.checkIn, { at: soon })
  assert.equal(sessions.find(session => session.id === settled.id)?.checkIn, undefined)
})

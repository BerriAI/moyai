import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { it } from "node:test"
import { RunSchema, type Session } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { createServer } from "../index.js"
import { WarmEndpointPoolProvider } from "../runtime/opensandbox.js"
import { nextCheckIn, type SessionWake } from "../runtime/session-wakes.js"

const wake = (patch: Partial<SessionWake>): SessionWake => ({
  id: randomUUID(), sessionId: "s", userId: "user-dev", teamId: null, originRunId: "run", slack: false,
  prompt: "Check the review bots", dueAt: null, ...patch,
})

it("a check-in is the next timer, not a pull request watch or a goal tick", () => {
  assert.equal(nextCheckIn([]), undefined)
  assert.equal(nextCheckIn([
    wake({ dueAt: "2026-12-23T10:00:00.000Z", cron: "0 10 * * *" }), wake({ dueAt: "2026-12-23T09:23:00.000Z" }),
  ]), "2026-12-23T09:23:00.000Z")
  assert.equal(nextCheckIn([wake({ watch: { repository: "o/r", prNumber: 7, event: "ci_completed" } })]), undefined)
  assert.equal(nextCheckIn([wake({ dueAt: "2026-12-23T09:23:00.000Z", goalId: "goal" })]), undefined)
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
  const { sessions } = (await app.inject({ method: "GET", url: "/api/sessions" })).json() as { sessions: { id: string; checkInAt?: string }[] }
  assert.equal(sessions.find(session => session.id === waiting.id)?.checkInAt, soon)
  assert.equal(sessions.find(session => session.id === settled.id)?.checkInAt, undefined)
})

it("the session list says which working children have a turn that will wake their parent", async t => {
  const store = new MemoryStore()
  const { app, orchestrator, close } = await createServer({
    config: loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false" }),
    store, sandboxes: new WarmEndpointPoolProvider([]),
  })
  const parent = await orchestrator.createSession({ userId: "user-dev", title: "Parent" })
  const made: string[] = [parent.id]
  t.after(async () => {
    for (const id of made) await store.deleteSession(id).catch(() => {})
    await close()
  })
  // Each child is working on one unfinished turn; what differs is who started that turn.
  const child = async (patch: Partial<Session>, operationKey: string, start: Record<string, unknown> = {}) => {
    const created = await orchestrator.createSession({ userId: "user-dev", title: "Child", parentSessionId: parent.id })
    made.push(created.id)
    const session = (await store.updateSession(created.id, { ...patch, status: "running" }))!
    const run = await store.createRun(RunSchema.parse({
      ...session, id: randomUUID(), sessionId: session.id, operationKey, startedAt: session.createdAt, prompt: "work",
    }))
    await store.appendEvent(session.id, run.id, "user_message", { text: "work", ...start })
    return session.id
  }
  const parentRun = async (status: "running" | "interrupted") => (await store.createRun(RunSchema.parse({
    ...parent, id: randomUUID(), sessionId: parent.id, operationKey: randomUUID(), startedAt: parent.createdAt, prompt: "delegate", status,
  }))).id
  const delegated = await child({}, "turn-1", { reportToParent: { parentRunId: await parentRun("running") } })
  const direct = await child({}, "turn-2")
  const task = await child({ botId: "bot", taskKey: "task-key" }, "task-key", { taskOrigin: { parentRunId: null } })
  const continuedTask = await child({ botId: "bot", taskKey: "task-key-2" }, "web-followup")
  // The parent turn that asked was interrupted, so the result is dropped and wakes nobody.
  const orphaned = await child({}, "turn-3", { reportToParent: { parentRunId: await parentRun("interrupted") } })
  const { sessions } = (await app.inject({ method: "GET", url: "/api/sessions" })).json() as { sessions: { id: string; wakesParent?: boolean }[] }
  const reports = (id: string) => sessions.find(session => session.id === id)?.wakesParent
  assert.equal(reports(delegated), true)
  assert.equal(reports(task), true)
  // A turn someone sent the child directly, and a finished task continued by hand, wake no parent.
  assert.equal(reports(direct), undefined)
  assert.equal(reports(continuedTask), undefined)
  assert.equal(reports(orphaned), undefined)
  assert.equal(reports(parent.id), undefined)
})

it("the session list says when a session being saved failed its last run", async t => {
  const store = new MemoryStore()
  const { app, orchestrator, close } = await createServer({
    config: loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false" }),
    store, sandboxes: new WarmEndpointPoolProvider([]),
  })
  const made: string[] = []
  t.after(async () => {
    for (const id of made) await store.deleteSession(id).catch(() => {})
    await close()
  })
  const add = async (status: Session["status"], ...runs: { status: "failed" | "completed" | "queued"; finished?: number }[]) => {
    const session = await orchestrator.createSession({ userId: "user-dev", title: "Saving" })
    made.push(session.id)
    for (const [index, result] of runs.entries()) await store.createRun(RunSchema.parse({
      ...session, id: randomUUID(), sessionId: session.id, operationKey: randomUUID(), prompt: "work", status: result.status,
      startedAt: new Date(Date.UTC(2026, 11, 1, 0, index)).toISOString(),
      finishedAt: result.finished === undefined ? null : new Date(Date.UTC(2026, 11, 1, 1, result.finished)).toISOString(),
    }))
    await store.updateSession(session.id, { status, ...(status === "checkpointing" && { checkpointStartedAt: new Date().toISOString() }) })
    return session.id
  }
  const failed = await add("checkpointing", { status: "completed", finished: 1 }, { status: "failed", finished: 2 })
  const queued = await add("checkpointing", { status: "failed", finished: 1 }, { status: "queued" })
  const lateFailure = await add("checkpointing", { status: "failed", finished: 2 }, { status: "completed", finished: 1 })
  const recovered = await add("checkpointing", { status: "failed", finished: 1 }, { status: "completed", finished: 2 })
  const idle = await add("idle", { status: "failed", finished: 1 })
  const { sessions } = (await app.inject({ method: "GET", url: "/api/sessions" })).json() as { sessions: Session[] }
  const flag = (id: string) => sessions.find(session => session.id === id)?.lastRunFailed
  assert.equal(flag(failed), true)
  assert.equal(flag(queued), true)
  assert.equal(flag(lateFailure), true)
  assert.equal(flag(recovered), undefined)
  assert.equal(flag(idle), undefined)
})

import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { it } from "node:test"
import pg from "pg"
import { RunSchema, type Session } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore, PostgresStore } from "../db/store.js"
import { createServer } from "../index.js"
import { WarmEndpointPoolProvider } from "../runtime/opensandbox.js"
import { nextCheckIn, type SessionWake } from "../runtime/session-wakes.js"

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL

// A database of its own, so the list holds only this test's sessions. Drop it once the server has closed.
async function isolatedPool() {
  const database = `moyai_session_list_${randomUUID().replaceAll("-", "")}`
  const admin = new pg.Pool({ connectionString: databaseUrl, max: 1 })
  await admin.query(`CREATE DATABASE "${database}"`)
  const url = new URL(databaseUrl!)
  url.pathname = `/${database}`
  const drop = async () => {
    try {
      // The pool reports itself ended before its sockets have closed. Forcing the drop then terminates those
      // connections, and a closing client reports that as an uncaught error, so wait for them to go first.
      for (let attempt = 0; attempt < 100; attempt++) {
        const open = await admin.query("SELECT 1 FROM pg_stat_activity WHERE datname = $1 LIMIT 1", [database])
        if (!open.rowCount) break
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`)
    } finally {
      await admin.end()
    }
  }
  return { pool: new pg.Pool({ connectionString: url.toString(), max: 4 }), drop }
}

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

for (const backend of ["memory", "postgres"]) it(`the session list says which working children have a turn that will wake their parent (${backend})`, { skip: backend === "postgres" && !databaseUrl }, async t => {
  const database = backend === "postgres" ? await isolatedPool() : undefined
  const store = database ? new PostgresStore(database.pool) : new MemoryStore()
  const { app, orchestrator, close } = await createServer({
    config: loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false" }),
    store, sandboxes: new WarmEndpointPoolProvider([]),
  })
  const parent = await orchestrator.createSession({ userId: "user-dev", title: "Parent" })
  const made: string[] = [parent.id]
  t.after(async () => {
    try {
      for (const id of made) await store.deleteSession(id).catch(() => {})
      await close()
    } finally {
      await database?.drop()
    }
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
  // A bot's own chat, a turn that has ended, and a turn with no origin worth the name wake nobody either.
  const botChat = await child({ botId: "bot" }, "turn-4", { reportToParent: { parentRunId: await parentRun("running") } })
  const finished = await child({}, "turn-5", { reportToParent: { parentRunId: await parentRun("running") } })
  for (const run of await store.listRuns(finished)) await store.updateRun(run.id, { status: "completed", finishedAt: new Date().toISOString() })
  const unset = await child({}, "turn-6", { reportToParent: false, taskOrigin: null })
  // A task started for an interrupted parent turn is dropped like a plain child's, and a child that is its own parent has nobody to wake.
  const orphanedTask = await child({ botId: "bot", taskKey: "task-key-3" }, "task-key-3", { taskOrigin: { parentRunId: await parentRun("interrupted") } })
  const ownParent = await child({}, "turn-9", { reportToParent: { parentRunId: await parentRun("running") } })
  await store.updateSession(ownParent, { parentSessionId: ownParent })
  // A turn set to report back counts whether or not it names the parent turn that asked, or names one that is gone.
  const nullOrigin = await child({}, "turn-7", { taskOrigin: null, reportToParent: { parentRunId: null } })
  const goneOrigin = await child({}, "turn-10", { reportToParent: { parentRunId: "run-gone" } })
  // A task origin that is set wins over the report, even when it is not an origin at all.
  const falseOrigin = await child({}, "turn-11", { taskOrigin: false, reportToParent: { parentRunId: await parentRun("running") } })
  // One of two unfinished turns is enough.
  const second = await store.createRun(RunSchema.parse({
    ...parent, id: randomUUID(), sessionId: direct, operationKey: "turn-8", startedAt: parent.createdAt, prompt: "more", status: "running",
  }))
  const twoTurns = direct
  // The parent turn that asked was interrupted, so the result is dropped and wakes nobody.
  const orphaned = await child({}, "turn-3", { reportToParent: { parentRunId: await parentRun("interrupted") } })
  const { sessions } = (await app.inject({ method: "GET", url: "/api/sessions" })).json() as { sessions: { id: string; wakesParent?: boolean }[] }
  const reports = (id: string) => sessions.find(session => session.id === id)?.wakesParent
  assert.equal(reports(delegated), true)
  assert.equal(reports(task), true)
  assert.equal(reports(nullOrigin), true)
  assert.equal(reports(goneOrigin), true)
  // A turn someone sent the child directly, and a finished task continued by hand, wake no parent.
  assert.equal(reports(direct), undefined)
  assert.equal(reports(botChat), undefined)
  assert.equal(reports(finished), undefined)
  assert.equal(reports(unset), undefined)
  assert.equal(reports(orphanedTask), undefined)
  assert.equal(reports(ownParent), undefined)
  assert.equal(reports(falseOrigin), undefined)
  assert.equal(reports(continuedTask), undefined)
  assert.equal(reports(orphaned), undefined)
  assert.equal(reports(parent.id), undefined)
  await store.appendEvent(twoTurns, second.id, "user_message", { text: "more", reportToParent: { parentRunId: await parentRun("running") } })
  const again = (await app.inject({ method: "GET", url: "/api/sessions" })).json() as { sessions: { id: string; wakesParent?: boolean }[] }
  assert.equal(again.sessions.find(session => session.id === twoTurns)?.wakesParent, true)
})

it("the session list asks the database about its working children once, however many there are", { skip: !databaseUrl }, async t => {
  const { pool, drop } = await isolatedPool()
  const store = new PostgresStore(pool)
  const { app, orchestrator, close } = await createServer({
    config: loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false" }),
    store, sandboxes: new WarmEndpointPoolProvider([]),
  })
  t.after(async () => {
    try {
      await close()
    } finally {
      await drop()
    }
  })
  const parent = await orchestrator.createSession({ userId: "user-dev", title: "Parent" })
  const asking = await store.createRun(RunSchema.parse({
    ...parent, id: randomUUID(), sessionId: parent.id, operationKey: randomUUID(), startedAt: parent.createdAt, prompt: "delegate", status: "running",
  }))
  const children = async (count: number) => {
    for (let i = 0; i < count; i++) {
      const created = await orchestrator.createSession({ userId: "user-dev", title: "Child", parentSessionId: parent.id })
      const session = (await store.updateSession(created.id, { status: "running" }))!
      const run = await store.createRun(RunSchema.parse({
        ...session, id: randomUUID(), sessionId: session.id, operationKey: "turn", startedAt: session.createdAt, prompt: "work",
      }))
      await store.appendEvent(session.id, run.id, "user_message", { text: "work", reportToParent: { parentRunId: asking.id } })
    }
  }
  // Every statement that reads turns or their first message, which is where a per-child lookup would show.
  const turnReads = async () => {
    const query = pool.query
    let reads = 0
    pool.query = ((...args: Parameters<typeof query>) => {
      const text = typeof args[0] === "string" ? args[0] : (args[0] as { text: string }).text
      if (/\bruns\b|\bsession_events\b/.test(text)) reads++
      return query.apply(pool, args)
    }) as typeof query
    try {
      const { sessions } = (await app.inject({ method: "GET", url: "/api/sessions" })).json() as { sessions: { wakesParent?: boolean }[] }
      return { reads, waking: sessions.filter(session => session.wakesParent).length }
    } finally {
      pool.query = query
    }
  }
  await children(2)
  const few = await turnReads()
  await children(6)
  const many = await turnReads()
  assert.equal(few.waking, 2)
  assert.equal(many.waking, 8)
  assert.equal(many.reads, few.reads)
})

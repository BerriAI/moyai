import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { it } from "node:test"
import pg from "pg"
import { loadConfig } from "../config.js"
import { PostgresStore, type SessionCommand } from "../db/store.js"
import { SessionOrchestrator } from "./lifecycle.js"
import { startOutbox } from "./outbox.js"

// These tests count LISTEN/NOTIFY wakes. Parallel test files share the configured
// database and its notification channels, so every observation must run against an
// isolated database or concurrent commits elsewhere inflate the counters.
async function isolatedDatabase(databaseUrl: string) {
  const database = `moyai_outbox_${randomUUID().replaceAll("-", "")}`
  const admin = new pg.Pool({ connectionString: databaseUrl })
  try {
    await admin.query(`CREATE DATABASE "${database}"`)
  } catch (error) {
    await admin.end()
    throw error
  }
  // Call after every pool into the database is closed. Closed client sockets can
  // take a moment to disappear server-side, so wait for them instead of forcing
  // them off, which would race their teardown with a termination error.
  const drop = async () => {
    try {
      for (let i = 0; i < 100; i++) {
        const { rows } = await admin.query(
          "SELECT count(*)::int AS open FROM pg_stat_activity WHERE datname = $1", [database])
        if (rows[0].open === 0) break
        await delay(50)
      }
      await admin.query(`DROP DATABASE "${database}"`)
    } finally {
      await admin.end()
    }
  }
  const isolatedUrl = new URL(databaseUrl)
  isolatedUrl.pathname = `/${database}`
  return { url: isolatedUrl.toString(), drop }
}

it("falls back to polling after a lost wakeup and drains queued commands in order", async () => {
  const queue: SessionCommand[] = []
  const sent: string[] = []
  const timeout = new AbortController()
  let resolve!: () => void
  const done = new Promise<void>(r => { resolve = r })
  const stop = startOutbox({
    subscribeCommands: () => () => {},
    isEventPushConnected: () => false,
    pendingCommands: async () => queue.slice(0, 1),
    dispatchCommand: async (command, send) => {
      await send(command, true, command.id)
      queue.shift()
      return true
    },
  }, async command => {
    sent.push(command.id)
    if (sent.length === 2) resolve()
  })
  try {
    await delay(20)
    queue.push(...["1", "2"].map(id => ({ id, sessionId: "session", runId: "run", kind: "interrupt" as const })))
    await Promise.race([done, delay(2000, undefined, { signal: timeout.signal }).then(() => assert.fail("outbox did not catch up"))])
    assert.deepEqual(sent, ["1", "2"])
  } finally {
    timeout.abort()
    await stop()
  }
})

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL
it("shares one listener for both channels and reconnects after losing it", { skip: !databaseUrl }, async t => {
  const { url, drop } = await isolatedDatabase(databaseUrl!)
  const pool = new pg.Pool({ connectionString: url, max: 2 })
  const store = new PostgresStore(pool)
  t.after(async () => {
    try {
      await store.close()
    } finally {
      await drop()
    }
  })
  let listenerPid = 0
  let checkouts = 0
  pool.on("acquire", client => {
    if (!listenerPid) listenerPid = (client as pg.PoolClient & { processID: number }).processID
    checkouts++
  })
  let commandWakes = 0
  let eventWakes = 0
  store.subscribeCommands(() => { if (store.isEventPushConnected()) commandWakes++ })
  store.subscribeEvents("example", () => { if (store.isEventPushConnected()) eventWakes++ })
  const until = async (predicate: () => boolean) => {
    for (let i = 0; i < 200 && !predicate(); i++) await delay(10)
    assert.ok(predicate())
  }
  await until(() => commandWakes === 1 && eventWakes === 1 && pool.idleCount === 1)
  assert.equal(checkouts, 2)
  assert.equal(pool.totalCount - pool.idleCount, 1)
  await pool.query("SELECT pg_terminate_backend($1)", [listenerPid])
  await until(() => store.isEventPushConnected() && commandWakes === 2 && eventWakes === 2)
})

it("wakes two replicas on commit, claims once, and never skips an earlier command", { skip: !databaseUrl }, async t => {
  const { url, drop } = await isolatedDatabase(databaseUrl!)
  const writer = new PostgresStore(url)
  const replicaA = new PostgresStore(url)
  const replicaB = new PostgresStore(url)
  t.after(async () => {
    try {
      await Promise.all([writer.close(), replicaA.close(), replicaB.close()])
    } finally {
      await drop()
    }
  })
  await writer.init()
  const config = loadConfig({ DATABASE_URL: url, MOYAI_TEMPORAL_ENABLED: "false" })
  const sessions = new SessionOrchestrator(config, writer, {} as never, {} as never, {} as never)
  const session = await sessions.createSession({ userId: "outbox", title: "outbox" })
  const first = { id: `${session.id}-1`, sessionId: session.id, runId: `${session.id}-run`, kind: "turn" } as const
  const second = { ...first, id: `${session.id}-2`, kind: "interrupt" } as const
  let notified = 0
  for (const replica of [replicaA, replicaB]) replica.subscribeCommands(() => { notified++ })
  for (let i = 0; i < 100 && notified < 2; i++) await delay(10)
  assert.equal(notified, 2, "both listeners connected")
  await writer.withSession(session.id, async tx => {
    await tx.createRun({
      id: first.runId, sessionId: session.id, operationKey: first.id, status: "queued", prompt: "",
      harnessId: session.harnessId, modelId: session.modelId, sandboxId: null, writerEpoch: 0,
      traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
    })
    await tx.enqueue(first, session.userId, null)
    await tx.enqueue(second, session.userId, null)
    await delay(30)
    assert.equal(notified, 2, "nothing wakes before commit")
  })
  for (let i = 0; i < 50 && notified < 4; i++) await delay(5)
  assert.equal(notified, 4, "each replica wakes once for the transaction")
  const send = async () => { await delay(30) }
  assert.equal(await replicaB.dispatchCommand(second, send), false)
  const claimed = await Promise.all([replicaA.dispatchCommand(first, send), replicaB.dispatchCommand(first, send)])
  assert.deepEqual(claimed.sort(), [false, true])
  assert.equal(await replicaB.dispatchCommand(second, send), true)
})

import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { setTimeout as delay } from "node:timers/promises"
import { it, type TestContext } from "node:test"
import pg from "pg"
import { loadConfig } from "../config.js"
import { PostgresStore, type SessionCommand } from "../db/store.js"
import { SessionOrchestrator } from "./lifecycle.js"
import { startOutbox } from "./outbox.js"

function signal() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

it("falls back to polling after a lost wakeup and drains queued commands in order", async () => {
  const queue: SessionCommand[] = []
  const sent: string[] = []
  const timeout = new AbortController()
  const firstScan = signal()
  let resolve!: () => void
  const done = new Promise<void>(r => { resolve = r })
  const stop = startOutbox({
    subscribeCommands: () => () => {},
    isEventPushConnected: () => false,
    pendingCommands: async () => {
      const pending = queue.slice(0, 1)
      firstScan.resolve()
      return pending
    },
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
    await firstScan.promise
    queue.push(...["1", "2"].map(id => ({ id, sessionId: "session", runId: "run", kind: "interrupt" as const })))
    await Promise.race([done, delay(2000, undefined, { signal: timeout.signal }).then(() => assert.fail("outbox did not catch up"))])
    assert.deepEqual(sent, ["1", "2"])
  } finally {
    timeout.abort()
    await stop()
  }
})

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL
async function isolatedDatabase(t: TestContext) {
  const name = `moyai_outbox_${randomUUID().replaceAll("-", "")}`
  const url = new URL(databaseUrl!)
  if (url.protocol === "socket:") url.searchParams.set("db", name)
  else url.pathname = `/${name}`
  const admin = new pg.Pool({ connectionString: databaseUrl })
  const stores: PostgresStore[] = []
  let created = false
  t.after(async () => {
    try {
      await Promise.all(stores.map(store => store.close()))
      if (created) await admin.query(`DROP DATABASE "${name}"`)
    } finally {
      await admin.end()
    }
  })
  await admin.query(`CREATE DATABASE "${name}"`)
  created = true
  return (max = 2) => {
    const pool = new pg.Pool({ connectionString: url.toString(), max })
    const store = new PostgresStore(pool)
    stores.push(store)
    return { pool, store }
  }
}

it("shares one listener for both channels and reconnects after losing it", { skip: !databaseUrl, timeout: 10000 }, async t => {
  const connect = await isolatedDatabase(t)
  const { pool, store } = connect()
  const acquired: pg.PoolClient[] = []
  pool.on("acquire", client => acquired.push(client))
  const probeReleased = once(pool, "release")
  const connected = signal()
  const reconnected = signal()
  let commandWakes = 0
  let eventWakes = 0
  store.subscribeCommands(() => { if (store.isEventPushConnected()) commandWakes++ })
  store.subscribeEvents("example", () => {
    if (!store.isEventPushConnected()) return
    eventWakes++
    if (eventWakes === 1) connected.resolve()
    if (eventWakes === 2) reconnected.resolve()
  })
  await Promise.all([connected.promise, probeReleased])
  assert.equal(acquired.length, 2)
  assert.equal(pool.totalCount - pool.idleCount, 1)
  assert.equal(commandWakes, 1)
  const { rows } = await pool.query("SELECT pg_terminate_backend($1) AS terminated",
    [(acquired[0] as pg.PoolClient & { processID: number }).processID])
  assert.equal(rows[0].terminated, true)
  await reconnected.promise
  assert.equal(store.isEventPushConnected(), true)
  assert.equal(commandWakes, 2)
  assert.equal(eventWakes, 2)
})

it("wakes two replicas on commit, claims once, and never skips an earlier command", { skip: !databaseUrl, timeout: 10000 }, async t => {
  const connect = await isolatedDatabase(t)
  const { store: writer, pool } = connect()
  const { store: replicaA } = connect()
  const { store: replicaB } = connect()
  await writer.init()
  const config = loadConfig({ DATABASE_URL: databaseUrl, MOYAI_TEMPORAL_ENABLED: "false" })
  const sessions = new SessionOrchestrator(config, writer, {} as never, {} as never, {} as never)
  const session = await sessions.createSession({ userId: "outbox", title: "outbox" })
  const first = { id: `${session.id}-1`, sessionId: session.id, runId: `${session.id}-run`, kind: "turn" } as const
  const second = { ...first, id: `${session.id}-2`, kind: "interrupt" } as const
  const listeners = [replicaA, replicaB].map(replica => {
    const ready = signal()
    const listener = { wakes: 0, ready: ready.promise, replica }
    replica.subscribeCommands(() => {
      listener.wakes++
      if (replica.isEventPushConnected()) ready.resolve()
    })
    return listener
  })
  async function flushNotifications() {
    const marker = randomUUID()
    const received = listeners.map(({ replica }) => {
      const seen = signal()
      const unsubscribe = replica.subscribeEvents(marker, () => seen.resolve())
      return { seen: seen.promise, unsubscribe }
    })
    try {
      await pool.query("SELECT pg_notify('moyai_session_events', $1)", [marker])
      await Promise.all(received.map(({ seen }) => seen))
    } finally {
      received.forEach(({ unsubscribe }) => unsubscribe())
    }
  }
  await Promise.all(listeners.map(({ ready }) => ready))
  assert.deepEqual(listeners.map(({ wakes }) => wakes), [1, 1], "both listeners connected")
  await writer.withSession(session.id, async tx => {
    await tx.createRun({
      id: first.runId, sessionId: session.id, operationKey: first.id, status: "queued", prompt: "",
      harnessId: session.harnessId, modelId: session.modelId, sandboxId: null, writerEpoch: 0,
      traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
    })
    await tx.enqueue(first, session.userId, null)
    await tx.enqueue(second, session.userId, null)
    await flushNotifications()
    assert.deepEqual(listeners.map(({ wakes }) => wakes), [1, 1], "nothing wakes before commit")
  })
  await flushNotifications()
  assert.deepEqual(listeners.map(({ wakes }) => wakes), [2, 2], "each replica wakes once for the transaction")
  const sent: string[] = []
  const send = async (command: SessionCommand) => { sent.push(command.id) }
  assert.equal(await replicaB.dispatchCommand(second, send), false)
  const sending = signal()
  const finish = signal()
  const claimed = replicaA.dispatchCommand(first, async command => {
    await send(command)
    sending.resolve()
    await finish.promise
  })
  try {
    await Promise.race([sending.promise, claimed.then(() => assert.fail("first command was not claimed"))])
    assert.equal(await replicaB.dispatchCommand(first, send), false)
  } finally {
    finish.resolve()
    assert.equal(await claimed, true)
  }
  assert.equal(await replicaB.dispatchCommand(second, send), true)
  assert.deepEqual(sent, [first.id, second.id])
})

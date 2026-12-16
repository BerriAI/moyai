import assert from "node:assert/strict"
import { setTimeout as delay } from "node:timers/promises"
import { it } from "node:test"
import pg from "pg"
import { loadConfig } from "../config.js"
import { PostgresStore, type SessionCommand } from "../db/store.js"
import { SessionOrchestrator } from "./lifecycle.js"
import { startOutbox } from "./outbox.js"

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
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 })
  const store = new PostgresStore(pool)
  t.after(() => store.close())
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
  const writer = new PostgresStore(databaseUrl!)
  const replicaA = new PostgresStore(databaseUrl!)
  const replicaB = new PostgresStore(databaseUrl!)
  t.after(() => Promise.all([writer.close(), replicaA.close(), replicaB.close()]))
  await writer.init()
  const config = loadConfig({ DATABASE_URL: databaseUrl, MOYAI_TEMPORAL_ENABLED: "false" })
  const sessions = new SessionOrchestrator(config, writer, {} as never, {} as never, {} as never)
  const session = await sessions.createSession({ userId: "outbox", title: "outbox" })
  t.after(async () => {
    const cleanup = new PostgresStore(databaseUrl!)
    try { await cleanup.deleteSession(session.id) } finally { await cleanup.close() }
  })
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

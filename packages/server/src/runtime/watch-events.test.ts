import assert from "node:assert/strict"
import { performance } from "node:perf_hooks"
import { setTimeout as delay } from "node:timers/promises"
import { describe, it } from "node:test"
import pg from "pg"
import type { SessionEvent } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore, PostgresStore } from "../db/store.js"
import { SessionOrchestrator } from "./lifecycle.js"

// The watchEvents fallback poll interval while the store's push listener is
// connected (scheduleEventWatchPoll in lifecycle.ts).
const CONNECTED_FALLBACK_POLL_MS = 5_000

class PushMemoryStore extends MemoryStore {
  private readonly listeners = new Map<string, Set<() => void>>()
  private readonly disconnectListeners = new Set<() => void>()
  pushConnected = true

  isEventPushConnected(): boolean {
    return this.pushConnected
  }

  subscribeEvents(sessionId: string, onNotify: () => void, onDisconnect?: () => void): () => void {
    let set = this.listeners.get(sessionId)
    if (!set) {
      set = new Set()
      this.listeners.set(sessionId, set)
    }
    set.add(onNotify)
    if (onDisconnect) this.disconnectListeners.add(onDisconnect)
    return () => {
      if (onDisconnect) this.disconnectListeners.delete(onDisconnect)
      const current = this.listeners.get(sessionId)
      if (!current) return
      current.delete(onNotify)
      if (current.size === 0) this.listeners.delete(sessionId)
    }
  }

  disconnect(): void {
    this.pushConnected = false
    for (const notify of this.disconnectListeners) notify()
  }

  override async appendEvent(
    sessionId: string,
    runId: string | null,
    kind: SessionEvent["kind"],
    payload: Record<string, unknown>,
  ): Promise<SessionEvent> {
    const evt = await super.appendEvent(sessionId, runId, kind, payload)
    if (this.pushConnected) {
      const set = this.listeners.get(sessionId)
      if (set) for (const fn of [...set]) fn()
    }
    return evt
  }

  listenerCount(sessionId: string): number {
    return this.listeners.get(sessionId)?.size ?? 0
  }
}

class InspectablePushMemoryStore extends PushMemoryStore {
  readonly reads: Array<{ afterSeq: number; limit?: number; throughSeq?: number }> = []
  private holdFirstRead = false
  private firstReadGate: Promise<void> | null = null
  private releaseFirstReadGate: (() => void) | null = null
  private replayGate: Promise<void> | null = null
  private releaseReplayGate: (() => void) | null = null

  pauseFirstReadSnapshot(): void {
    this.holdFirstRead = true
    this.firstReadGate = new Promise<void>(resolve => { this.releaseFirstReadGate = resolve })
  }

  releaseFirstRead(): void {
    this.releaseFirstReadGate?.()
    this.firstReadGate = null
    this.releaseFirstReadGate = null
  }

  pauseReplayReads(): void {
    this.replayGate = new Promise<void>(resolve => { this.releaseReplayGate = resolve })
  }

  releaseReplayReads(): void {
    this.releaseReplayGate?.()
    this.replayGate = null
    this.releaseReplayGate = null
  }

  override async listEvents(sessionId: string, afterSeq = 0, limit?: number, throughSeq?: number): Promise<SessionEvent[]> {
    this.reads.push({ afterSeq, limit, throughSeq })
    const snapshot = await super.listEvents(sessionId, afterSeq, limit, throughSeq)
    if (this.holdFirstRead) {
      this.holdFirstRead = false
      await this.firstReadGate
      return snapshot
    }
    if (throughSeq !== undefined && this.replayGate) {
      await this.replayGate
      return snapshot
    }
    return snapshot
  }
}

async function waitUntil(predicate: () => boolean, message: string): Promise<void> {
  for (let attempt = 0; attempt < 200 && !predicate(); attempt++) await delay(5)
  assert.ok(predicate(), message)
}

describe("SessionOrchestrator.watchEvents push catch-up", () => {
  it("rejects invalid cursors before creating a watcher or reading events", async () => {
    const store = new InspectablePushMemoryStore()
    const config = loadConfig({ MOYAI_TEMPORAL_ENABLED: "false" })
    const orchestrator = new SessionOrchestrator(config, store, {} as never, {} as never, {} as never)
    const session = await orchestrator.createSession({ userId: "u1", title: "invalid cursor" })
    for (const cursor of [0.5, -1, NaN, Infinity, 2_147_483_648]) {
      assert.throws(() => orchestrator.watchEvents(session.id, cursor, () => {}, () => {}), RangeError)
    }
    assert.deepEqual(store.reads, [])
  })

  it("delivers cross-process events immediately via store push notifications and cleans up on unsubscribe", async () => {
    const store = new PushMemoryStore()
    const config = loadConfig({ MOYAI_TEMPORAL_ENABLED: "false" })
    const orchestrator = new SessionOrchestrator(config, store, {} as never, {} as never, {} as never)
    const session = await orchestrator.createSession({ userId: "u1", title: "push test" })

    const received: SessionEvent[] = []
    let resolveDone!: () => void
    const done = new Promise<void>(resolve => { resolveDone = resolve })

    const unsub = orchestrator.watchEvents(
      session.id,
      0,
      (evt) => {
        received.push(evt)
        if (received.length === 3) resolveDone()
      },
      (err) => { throw err },
    )

    assert.equal(store.listenerCount(session.id), 1)

    const t0 = performance.now()
    // Append directly to the store (bypassing orchestrator.bus, simulating another replica)
    await store.appendEvent(session.id, "run-1", "assistant_delta", { text: "hello " })
    await store.appendEvent(session.id, "run-1", "assistant_delta", { text: "world" })
    await store.appendEvent(session.id, "run-1", "assistant_message", { text: "hello world" })
    await done
    const elapsedMs = performance.now() - t0

    assert.equal(received.length, 3)
    assert.deepEqual(received.map(e => e.seq), [1, 2, 3])
    assert.ok(elapsedMs < 100, `expected push delivery under 100ms, got ${elapsedMs.toFixed(2)}ms`)

    unsub()
    assert.equal(store.listenerCount(session.id), 0)

    // No deliveries after unsubscribe
    await store.appendEvent(session.id, "run-1", "assistant_delta", { text: "after" })
    await new Promise(r => setTimeout(r, 20))
    assert.equal(received.length, 3)
  })

  it("coalesces one live catch-up across viewers and releases the shared subscription after the last watcher", async () => {
    const store = new InspectablePushMemoryStore()
    store.pauseFirstReadSnapshot()
    const config = loadConfig({ MOYAI_TEMPORAL_ENABLED: "false" })
    const orchestrator = new SessionOrchestrator(config, store, {} as never, {} as never, {} as never)
    const session = await orchestrator.createSession({ userId: "u1", title: "fan-out" })

    const left: number[] = []
    const right: number[] = []
    let resolveDone!: () => void
    const done = new Promise<void>(resolve => { resolveDone = resolve })
    const onError = (error: unknown) => assert.fail(error instanceof Error ? error.message : String(error))

    const maybeDone = () => {
      if (left.length === 2 && right.length === 2) resolveDone()
    }

    const unsubLeft = orchestrator.watchEvents(session.id, 0, evt => {
      left.push(evt.seq)
      maybeDone()
    }, onError)
    const unsubRight = orchestrator.watchEvents(session.id, 0, evt => {
      right.push(evt.seq)
      maybeDone()
    }, onError)

    await waitUntil(() => store.reads.length === 1, "expected one shared read while the first catch-up is in flight")
    assert.equal(store.listenerCount(session.id), 1)

    await store.appendEvent(session.id, "run-1", "assistant_delta", { text: "hello " })
    await store.appendEvent(session.id, "run-1", "assistant_message", { text: "hello" })
    store.releaseFirstRead()
    await done

    assert.deepEqual(left, [1, 2])
    assert.deepEqual(right, [1, 2])
    assert.deepEqual(store.reads.map(read => read.afterSeq), [0, 0])
    assert.equal(store.listenerCount(session.id), 1)

    unsubLeft()
    assert.equal(store.listenerCount(session.id), 1)
    unsubRight()
    assert.equal(store.listenerCount(session.id), 0)
  })

  it("pages historical catch-up without truncating the replay", async () => {
    const store = new InspectablePushMemoryStore()
    const config = loadConfig({ MOYAI_TEMPORAL_ENABLED: "false" })
    const orchestrator = new SessionOrchestrator(config, store, {} as never, {} as never, {} as never)
    const session = await orchestrator.createSession({ userId: "u1", title: "paged replay" })

    for (let seq = 1; seq <= 205; seq++) {
      await store.appendEvent(session.id, "run-1", "assistant_delta", { seq })
    }

    const received: number[] = []
    let resolveDone!: () => void
    const done = new Promise<void>(resolve => { resolveDone = resolve })

    const unsubscribe = orchestrator.watchEvents(
      session.id,
      0,
      (evt) => {
        received.push(evt.seq)
        if (received.length === 205) resolveDone()
      },
      (error) => assert.fail(error instanceof Error ? error.message : String(error)),
    )

    await done
    unsubscribe()

    assert.deepEqual(received, Array.from({ length: 205 }, (_, index) => index + 1))
    assert.deepEqual(store.reads, [
      { afterSeq: 0, limit: 100, throughSeq: undefined },
      { afterSeq: 100, limit: 100, throughSeq: undefined },
      { afterSeq: 200, limit: 100, throughSeq: undefined },
    ])
  })

  it("keeps viewers with different cursors ordered and exact without starving the live tail", async () => {
    const store = new InspectablePushMemoryStore()
    store.pauseReplayReads()
    const config = loadConfig({ MOYAI_TEMPORAL_ENABLED: "false" })
    const orchestrator = new SessionOrchestrator(config, store, {} as never, {} as never, {} as never)
    const session = await orchestrator.createSession({ userId: "u1", title: "cursor split" })

    for (let seq = 1; seq <= 150; seq++) {
      await store.appendEvent(session.id, "run-1", "assistant_delta", { seq })
    }

    const oldest: number[] = []
    const sameCursor: number[] = []
    const nearLive: number[] = []
    const live: number[] = []
    const onError = (error: unknown) => assert.fail(error instanceof Error ? error.message : String(error))

    const unsubLive = orchestrator.watchEvents(session.id, 150, evt => { live.push(evt.seq) }, onError)
    const unsubOldest = orchestrator.watchEvents(session.id, 0, evt => { oldest.push(evt.seq) }, onError)
    const unsubSameCursor = orchestrator.watchEvents(session.id, 0, evt => { sameCursor.push(evt.seq) }, onError)
    const unsubNearLive = orchestrator.watchEvents(session.id, 149, evt => { nearLive.push(evt.seq) }, onError)

    await store.appendEvent(session.id, "run-1", "assistant_message", { text: "tail", seq: 151 })
    await waitUntil(() => live.length === 1, "expected the up-to-date watcher to receive the new tail event first")
    assert.deepEqual(live, [151])
    assert.deepEqual(oldest, [])
    assert.deepEqual(nearLive, [])
    assert.equal(store.reads.filter(read => read.throughSeq !== undefined).length, 1)

    store.releaseReplayReads()
    await waitUntil(() => oldest.length === 151 && nearLive.length === 2, "expected both replaying watchers to catch up")

    await store.appendEvent(session.id, "run-1", "assistant_message", { text: "tail-2", seq: 152 })
    await waitUntil(() => oldest.length === 152 && nearLive.length === 3 && live.length === 2,
      "expected all viewers to receive the next live event")

    unsubLive()
    unsubOldest()
    unsubSameCursor()
    unsubNearLive()

    assert.deepEqual(oldest, Array.from({ length: 152 }, (_, index) => index + 1))
    assert.deepEqual(sameCursor, oldest)
    assert.deepEqual(nearLive, [150, 151, 152])
    assert.deepEqual(live, [151, 152])
  })

  it("does not move the live frontier when a viewer requests a future cursor", async () => {
    const store = new InspectablePushMemoryStore()
    const config = loadConfig({ MOYAI_TEMPORAL_ENABLED: "false" })
    const orchestrator = new SessionOrchestrator(config, store, {} as never, {} as never, {} as never)
    const session = await orchestrator.createSession({ userId: "u1", title: "future cursor" })
    const live: number[] = []
    const expected: number[] = []
    const onError = (error: unknown) => assert.fail(error instanceof Error ? error.message : String(error))
    const unsubLive = orchestrator.watchEvents(session.id, 0, evt => { live.push(evt.seq) }, onError)
    const unsubFuture = orchestrator.watchEvents(session.id, 2, evt => { expected.push(evt.seq) }, onError)

    for (let seq = 1; seq <= 3; seq++) await store.appendEvent(session.id, "run-1", "assistant_delta", { seq })
    await waitUntil(() => expected.length === 1, "expected the future viewer to receive events after its cursor")

    unsubLive()
    unsubFuture()
    assert.deepEqual(live, [1, 2, 3])
    assert.deepEqual(expected, [3])
    assert.ok(store.reads.every(read => read.throughSeq === undefined))
  })

  it("uses the committed tail when the first viewer requests a future cursor", async t => {
    const store = new InspectablePushMemoryStore()
    const config = loadConfig({ MOYAI_TEMPORAL_ENABLED: "false" })
    const orchestrator = new SessionOrchestrator(config, store, {} as never, {} as never, {} as never)
    const session = await orchestrator.createSession({ userId: "u1", title: "future cursor first" })
    for (let seq = 1; seq <= 150; seq++) await store.appendEvent(session.id, "run-1", "assistant_delta", { seq })
    const live: number[] = []
    const onError = (error: unknown) => assert.fail(String(error))
    t.after(orchestrator.watchEvents(session.id, 200, () => assert.fail("future viewer received an early event"), onError))
    await waitUntil(() => store.reads.length > 0, "expected the initial live read")
    t.after(orchestrator.watchEvents(session.id, 150, event => live.push(event.seq), onError))
    await store.appendEvent(session.id, "run-1", "assistant_delta", { seq: 151 })
    await waitUntil(() => live.length === 1, "expected the tail viewer to receive the live event")
    assert.deepEqual(live, [151])
    assert.ok(store.reads.every(read => read.afterSeq >= 150 && read.throughSeq === undefined))
  })

  it("falls back to 500ms polling when push notifications are disconnected", async () => {
    const store = new PushMemoryStore()
    store.pushConnected = false
    const config = loadConfig({ MOYAI_TEMPORAL_ENABLED: "false" })
    const orchestrator = new SessionOrchestrator(config, store, {} as never, {} as never, {} as never)
    const session = await orchestrator.createSession({ userId: "u1", title: "fallback test" })

    const received: SessionEvent[] = []
    let resolveDone!: () => void
    const done = new Promise<void>(resolve => { resolveDone = resolve })

    const unsub = orchestrator.watchEvents(
      session.id,
      0,
      (evt) => {
        received.push(evt)
        resolveDone()
      },
      (err) => { throw err },
    )

    const deadline = new AbortController()
    try {
      await store.appendEvent(session.id, "run-1", "assistant_delta", { text: "via poll" })
      await Promise.race([
        done,
        delay(2_000, undefined, { signal: deadline.signal }).then(() => assert.fail("fallback poll did not deliver the event")),
      ])
      assert.equal(received.length, 1)
      assert.equal(received[0].payload.text, "via poll")
    } finally {
      deadline.abort()
      unsub()
    }
  })

  it("switches an already scheduled poll to 500ms when push disconnects", async t => {
    const store = new PushMemoryStore()
    const config = loadConfig({ MOYAI_TEMPORAL_ENABLED: "false" })
    const orchestrator = new SessionOrchestrator(config, store, {} as never, {} as never, {} as never)
    const session = await orchestrator.createSession({ userId: "u1", title: "disconnect test" })
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const received: SessionEvent[] = []
    t.after(orchestrator.watchEvents(session.id, 0, event => received.push(event), err => { throw err }))
    await new Promise<void>(resolve => setImmediate(resolve))

    store.disconnect()
    await store.appendEvent(session.id, null, "assistant_delta", { text: "after disconnect" })
    t.mock.timers.tick(499)
    assert.equal(received.length, 0)
    t.mock.timers.tick(1)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(received[0]?.payload.text, "after disconnect")
  })

  it("keeps polling and leaves the sole Postgres connection available for queries", { skip: !process.env.MOYAI_TEST_DATABASE_URL, timeout: 1000 }, async (t) => {
    const pool = new pg.Pool({ connectionString: process.env.MOYAI_TEST_DATABASE_URL, max: 1 })
    const store = new PostgresStore(pool)
    t.after(() => store.close())
    store.subscribeEvents("single-connection", () => {})
    await pool.query("SELECT 1")
    assert.equal(store.isEventPushConnected(), false)
    assert.equal(pool.idleCount, 1)
  })

  it("rejects a notification probe routed back to the listening backend", { skip: !process.env.MOYAI_TEST_DATABASE_URL, timeout: 3000 }, async (t) => {
    const pool = new pg.Pool({ connectionString: process.env.MOYAI_TEST_DATABASE_URL, max: 2 })
    const store = new PostgresStore(pool)
    t.after(() => store.close())
    pool.once("acquire", client => {
      t.mock.method(pool, "query", (sql: string, values: unknown[]) => client.query(sql, values))
    })
    const outcome = new Promise<string>(resolve => {
      pool.once("release", () => resolve("released"))
      t.after(store.subscribeEvents("probe", () => resolve("ready")))
    })
    assert.equal(await outcome, "released")
    assert.equal(store.isEventPushConnected(), false)
  })

  it("does not queue a listener probe while the other Postgres connection is busy", { skip: !process.env.MOYAI_TEST_DATABASE_URL, timeout: 5000 }, async t => {
    const pool = new pg.Pool({ connectionString: process.env.MOYAI_TEST_DATABASE_URL, max: 2 })
    const store = new PostgresStore(pool)
    const busy = await pool.connect()
    t.after(async () => {
      busy.release()
      await store.close()
    })
    const probeReleased = new Promise<number>(resolve => {
      pool.once("release", () => resolve(pool.waitingCount))
    })
    t.after(store.subscribeEvents("busy-connection", () => {}))

    assert.equal(await probeReleased, 0)
    assert.equal(store.isEventPushConnected(), false)
  })

  it("pushes cross-instance Postgres events via LISTEN/NOTIFY", async (t) => {
    const dbUrl = process.env.MOYAI_TEST_DATABASE_URL
    if (!dbUrl) {
      t.skip("MOYAI_TEST_DATABASE_URL not set")
      return
    }
    const writer = new PostgresStore(dbUrl)
    const reader = new PostgresStore(dbUrl)
    await writer.init()
    try {
      const config = loadConfig({ DATABASE_URL: dbUrl, MOYAI_TEMPORAL_ENABLED: "false" })
      const orchestrator = new SessionOrchestrator(config, reader, {} as never, {} as never, {} as never)
      const session = await orchestrator.createSession({ userId: "pg-test", title: "pg notify" })

      const received: SessionEvent[] = []
      let resolveDone!: () => void
      const done = new Promise<void>(resolve => { resolveDone = resolve })

      // Observe wakes that come from the store's listener, which is the only
      // path a NOTIFY takes. The fallback poll calls the watch directly.
      let onPushWake = () => {}
      const subscribeEvents = reader.subscribeEvents.bind(reader)
      t.mock.method(reader, "subscribeEvents", (id: string, onNotify: () => void, onDisconnect?: () => void) =>
        subscribeEvents(id, () => { onPushWake(); onNotify() }, onDisconnect))

      const watchStartedAt = performance.now()
      const unsub = orchestrator.watchEvents(
        session.id,
        0,
        (evt) => {
          received.push(evt)
          if (received.length === 2) resolveDone()
        },
        (err) => { throw err },
      )

      // Allow LISTEN to establish
      for (let i = 0; i < 50 && !reader.isEventPushConnected(); i++) {
        await new Promise(r => setTimeout(r, 10))
      }
      assert.equal(reader.isEventPushConnected(), true)

      const pushWoke = new Promise<true>(resolve => { onPushWake = () => resolve(true) })
      await writer.appendEvent(session.id, "run-pg", "assistant_delta", { text: "fast " })
      await writer.appendEvent(session.id, "run-pg", "assistant_delta", { text: "push" })
      await done
      const sinceWatchMs = performance.now() - watchStartedAt

      assert.equal(received.length, 2)
      assert.deepEqual(received.map(e => e.seq), [1, 2])
      // Becoming connected re-arms the fallback poll, so no poll can fire
      // sooner than one connected interval after the watch started. Events
      // delivered inside that window were not found by the poll, however slow
      // the runner is.
      assert.ok(
        sinceWatchMs < CONNECTED_FALLBACK_POLL_MS,
        `expected delivery before the ${CONNECTED_FALLBACK_POLL_MS}ms fallback poll could fire, got ${sinceWatchMs.toFixed(2)}ms after the watch started`,
      )
      // The catch-up read from connecting can still be in flight and return
      // the new rows first, so allow the notification to land after delivery.
      const wakeWait = new AbortController()
      const woke = await Promise.race([
        pushWoke,
        delay(CONNECTED_FALLBACK_POLL_MS, false, { signal: wakeWait.signal }).catch(() => false),
      ])
      wakeWait.abort()
      assert.equal(woke, true, "expected a LISTEN/NOTIFY wake for the cross-instance write")
      unsub()
    } finally {
      await writer.close()
      await reader.close()
    }
  })

  it("notifies other Postgres connections about abandoned run errors", { skip: !process.env.MOYAI_TEST_DATABASE_URL, timeout: 3000 }, async t => {
    const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL!
    const pool = new pg.Pool({ connectionString: databaseUrl })
    const writer = new PostgresStore(pool)
    const reader = new PostgresStore(databaseUrl)
    t.after(() => Promise.all([writer.close(), reader.close()]))
    await writer.init()
    const config = loadConfig({ DATABASE_URL: databaseUrl, MOYAI_TEMPORAL_ENABLED: "false" })
    const orchestrator = new SessionOrchestrator(config, writer, {} as never, {} as never, {} as never)
    const session = await orchestrator.createSession({ userId: "pg-test", title: "abandoned run" })
    await writer.createRun({
      id: `${session.id}-run`, sessionId: session.id, operationKey: session.id, status: "queued", prompt: "",
      harnessId: session.harnessId, modelId: session.modelId, sandboxId: null, writerEpoch: 0,
      traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
    })
    await pool.query("UPDATE sessions SET updated_at = now() - interval '3 minutes' WHERE id = $1", [session.id])

    await new Promise<void>(resolve => t.after(reader.subscribeEvents(session.id, resolve)))
    const notified = new Promise<void>(resolve => t.after(reader.subscribeEvents(session.id, resolve)))
    await writer.recoverAbandonedRuns(session.id)
    await notified
    assert.deepEqual((await reader.listEvents(session.id)).map(event => event.kind), ["error"])
  })

  it("streams user session list updates on create, update, and delete with user isolation", async () => {
    const store = new MemoryStore()
    const config = loadConfig({ MOYAI_TEMPORAL_ENABLED: "false" })
    const orchestrator = new SessionOrchestrator(config, store, {} as never, {} as never, {} as never)

    const aliceSnapshots: Array<Array<{ id: string; title: string; status: string; sandboxEndpoint: string | null }>> = []
    const bobSnapshots: Array<Array<{ id: string }>> = []
    const unsubAlice = orchestrator.watchSessions(
      "alice",
      sessions => aliceSnapshots.push(sessions.map(s => ({ id: s.id, title: s.title, status: s.status, sandboxEndpoint: s.sandboxEndpoint }))),
      err => { throw err },
    )
    const unsubBob = orchestrator.watchSessions(
      "bob",
      sessions => bobSnapshots.push(sessions.map(s => ({ id: s.id }))),
      err => { throw err },
    )
    try {
      for (let i = 0; i < 50 && (aliceSnapshots.length < 1 || bobSnapshots.length < 1); i++) await delay(5)
      assert.deepEqual(aliceSnapshots[0], [])
      assert.deepEqual(bobSnapshots[0], [])

      const created = await orchestrator.createSession({ userId: "alice", title: "Slack · deploy" })
      for (let i = 0; i < 50 && aliceSnapshots.length < 2; i++) await delay(5)
      assert.equal(aliceSnapshots.length, 2)
      assert.equal(aliceSnapshots[1][0].id, created.id)
      assert.equal(aliceSnapshots[1][0].title, "Slack · deploy")
      assert.equal(aliceSnapshots[1][0].sandboxEndpoint, null)
      assert.equal(bobSnapshots.length, 1)

      await store.updateSession(created.id, { status: "running", sandboxEndpoint: "http://internal.invalid" })
      for (let i = 0; i < 50 && aliceSnapshots.length < 3; i++) await delay(5)
      assert.equal(aliceSnapshots[2][0].status, "running")
      assert.equal(aliceSnapshots[2][0].sandboxEndpoint, null)
      assert.equal(bobSnapshots.length, 1)

      await store.deleteSession(created.id)
      for (let i = 0; i < 50 && aliceSnapshots.length < 4; i++) await delay(5)
      assert.deepEqual(aliceSnapshots[3], [])
    } finally {
      unsubAlice()
      unsubBob()
    }
  })

  it("streams session list changes across Postgres replicas via LISTEN/NOTIFY", { skip: !process.env.MOYAI_TEST_DATABASE_URL, timeout: 3000 }, async t => {
    const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL!
    const writer = new PostgresStore(databaseUrl)
    const reader = new PostgresStore(databaseUrl)
    let createdId: string | null = null
    t.after(async () => {
      try {
        if (createdId) await writer.deleteSession(createdId)
      } finally {
        await Promise.all([writer.close(), reader.close()])
      }
    })
    await writer.init()
    const config = loadConfig({ DATABASE_URL: databaseUrl, MOYAI_TEMPORAL_ENABLED: "false" })
    const writerOrch = new SessionOrchestrator(config, writer, {} as never, {} as never, {} as never)
    const readerOrch = new SessionOrchestrator(config, reader, {} as never, {} as never, {} as never)

    const userId = `pg-list-${Date.now()}`
    const snapshots: Array<string[]> = []
    let resolveCreated!: () => void
    let resolveRunning!: () => void
    let resolveFailed!: () => void
    const createdSeen = new Promise<void>(resolve => { resolveCreated = resolve })
    const runningSeen = new Promise<void>(resolve => { resolveRunning = resolve })
    const failedSeen = new Promise<void>(resolve => { resolveFailed = resolve })
    const unsub = readerOrch.watchSessions(
      userId,
      sessions => {
        snapshots.push(sessions.map(s => s.id))
        if (sessions.length === 1) resolveCreated()
        if (sessions[0]?.status === "running") resolveRunning()
        if (sessions[0]?.status === "failed") resolveFailed()
      },
      err => { throw err },
    )
    t.after(unsub)

    for (let i = 0; i < 50 && !reader.isEventPushConnected(); i++) await delay(10)
    assert.equal(reader.isEventPushConnected(), true)

    const t0 = performance.now()
    const created = await writerOrch.createSession({ userId, title: "Slack · cross-replica" })
    createdId = created.id
    await createdSeen
    const elapsedMs = performance.now() - t0
    assert.equal(snapshots.at(-1)?.[0], created.id)
    assert.ok(elapsedMs < 250, `expected LISTEN/NOTIFY session list push under 250ms, got ${elapsedMs.toFixed(2)}ms`)

    const now = new Date().toISOString()
    await writer.createRun({
      id: `${created.id}-run`, sessionId: created.id, operationKey: created.id, status: "failed", prompt: "",
      harnessId: created.harnessId, modelId: created.modelId, sandboxId: null, writerEpoch: 0,
      traceId: null, error: null, startedAt: now, finishedAt: now,
    })
    await writer.updateSession(created.id, { status: "running" })
    await runningSeen
    await writer.reconcileSessionStatusFromNewestRun(created.id)
    await failedSeen
  })

  it("retries Postgres listener reconnect when only session list subscribers are active", async () => {
    let connectAttempts = 0
    const fakePool = {
      options: { max: 4 },
      connect: async () => {
        connectAttempts += 1
        throw new Error("transient connect error")
      },
      query: async () => ({ rows: [], rowCount: 0 }),
      end: async () => {},
      listeners: () => [],
      on: () => {},
    } as unknown as pg.Pool

    const store = new PostgresStore(fakePool)
    const unsub = store.subscribeSessions("alice", () => {})
    try {
      for (let i = 0; i < 60 && connectAttempts < 2; i++) await delay(20)
      assert.ok(connectAttempts >= 2, `expected listener reconnect retry for session list subscriber, got ${connectAttempts} attempts`)
    } finally {
      unsub()
      await store.close()
    }
  })
})

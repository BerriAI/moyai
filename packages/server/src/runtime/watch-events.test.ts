import assert from "node:assert/strict"
import { performance } from "node:perf_hooks"
import { describe, it } from "node:test"
import pg from "pg"
import type { SessionEvent } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore, PostgresStore } from "../db/store.js"
import { SessionOrchestrator } from "./lifecycle.js"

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

describe("SessionOrchestrator.watchEvents push catch-up", () => {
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

    await store.appendEvent(session.id, "run-1", "assistant_delta", { text: "via poll" })
    await done

    assert.equal(received.length, 1)
    assert.equal(received[0].payload.text, "via poll")
    unsub()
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

      const t0 = performance.now()
      await writer.appendEvent(session.id, "run-pg", "assistant_delta", { text: "fast " })
      await writer.appendEvent(session.id, "run-pg", "assistant_delta", { text: "push" })
      await done
      const elapsedMs = performance.now() - t0

      assert.equal(received.length, 2)
      assert.deepEqual(received.map(e => e.seq), [1, 2])
      assert.ok(elapsedMs < 150, `expected LISTEN/NOTIFY delivery under 150ms, got ${elapsedMs.toFixed(2)}ms`)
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
})

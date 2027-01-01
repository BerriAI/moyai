// Characterization tests written before the core/durable refactor (#2114).
// They pin what the session event log promises today, through the store's public
// methods only, and run the same assertions against the in-memory and Postgres stores.
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { describe, it, type TestContext } from "node:test"
import pg from "pg"
import { SessionEventKindSchema, SessionEventSchema, SessionSchema, type SessionEvent } from "@moyai/shared"
import { MemoryStore, PostgresStore, type Store } from "./store.js"

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL

for (const backend of ["memory", "postgres"] as const) {
  describe(`session event log (${backend})`, { skip: backend === "postgres" && !databaseUrl }, () => {
    async function open(t: TestContext) {
      // Concurrent appends below need more than one connection to really overlap.
      const pool = backend === "postgres" ? new pg.Pool({ connectionString: databaseUrl, max: 8 }) : undefined
      const store: Store = pool ? new PostgresStore(pool) : new MemoryStore()
      const sessionIds: string[] = []
      t.after(async () => {
        try {
          await pool?.query("DELETE FROM session_events WHERE session_id = ANY($1)", [sessionIds])
          await pool?.query("DELETE FROM sessions WHERE id = ANY($1)", [sessionIds])
        } finally {
          await store.close()
        }
      })
      await store.init()
      async function session() {
        const id = randomUUID()
        sessionIds.push(id)
        const now = new Date().toISOString()
        await store.createSession(SessionSchema.parse({
          id, title: "Event log", userId: randomUUID(), harnessId: "h", blueprintId: "b", modelId: "m",
          createdAt: now, updatedAt: now, lastActiveAt: now,
        }))
        return id
      }
      return { store, session }
    }
    const seqs = (events: SessionEvent[]) => events.map(event => event.seq)
    const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index)

    it("numbers a new session's events 1, 2, 3 with no gaps and keeps them in that order", async t => {
      const { store, session } = await open(t)
      const id = await session()
      assert.deepEqual(await store.listEvents(id), [])
      assert.equal((await store.getSession(id))?.latestEventSeq, 0)
      const appended: SessionEvent[] = []
      for (let index = 0; index < 5; index++) {
        appended.push(await store.appendEvent(id, "run-1", "assistant_delta", { index }))
      }
      assert.deepEqual(seqs(appended), [1, 2, 3, 4, 5])
      assert.deepEqual(seqs(await store.listEvents(id)), [1, 2, 3, 4, 5])
      assert.deepEqual((await store.listEvents(id)).map(event => event.payload.index), [0, 1, 2, 3, 4])
    })

    it("records the newest sequence number on the session", async t => {
      const { store, session } = await open(t)
      const id = await session()
      for (let expected = 1; expected <= 3; expected++) {
        const event = await store.appendEvent(id, null, "status", { code: "step" })
        assert.equal(event.seq, expected)
        assert.equal((await store.getSession(id))?.latestEventSeq, expected)
      }
    })

    it("counts every session's events separately", async t => {
      const { store, session } = await open(t)
      const [first, second] = [await session(), await session()]
      await store.appendEvent(first, null, "status", { from: "first" })
      await store.appendEvent(second, null, "status", { from: "second" })
      await store.appendEvent(first, null, "status", { from: "first" })
      await store.appendEvent(second, null, "status", { from: "second" })
      await store.appendEvent(first, null, "status", { from: "first" })
      for (const [id, from, expected] of [[first, "first", [1, 2, 3]], [second, "second", [1, 2]]] as const) {
        const events = await store.listEvents(id)
        assert.deepEqual(seqs(events), expected)
        assert.ok(events.every(event => event.sessionId === id && event.payload.from === from))
      }
    })

    it("gives concurrent appends distinct, gapless sequence numbers", async t => {
      const { store, session } = await open(t)
      const id = await session()
      const appended = await Promise.all(range(1, 40).map(index => store.appendEvent(id, "run-1", "assistant_delta", { index })))
      assert.deepEqual(seqs(appended).sort((a, b) => a - b), range(1, 40))
      const listed = await store.listEvents(id)
      assert.deepEqual(seqs(listed), range(1, 40))
      // Every write is there once, under the number its append call was given.
      assert.deepEqual(
        new Map(listed.map(event => [event.seq, event.payload.index])),
        new Map(appended.map(event => [event.seq, event.payload.index])),
      )
      assert.equal(new Set(listed.map(event => event.payload.index)).size, 40)
      assert.equal((await store.getSession(id))?.latestEventSeq, 40)
    })

    it("replays only the events after a given sequence number", async t => {
      const { store, session } = await open(t)
      const id = await session()
      for (let index = 1; index <= 6; index++) await store.appendEvent(id, null, "assistant_delta", { index })
      assert.deepEqual(seqs(await store.listEvents(id, 0)), [1, 2, 3, 4, 5, 6])
      assert.deepEqual(seqs(await store.listEvents(id, 3)), [4, 5, 6])
      assert.deepEqual(seqs(await store.listEvents(id, 5)), [6])
      assert.deepEqual(await store.listEvents(id, 6), [], "nothing after the newest event")
      assert.deepEqual(await store.listEvents(id, 100), [], "nothing after a cursor past the end")
    })

    it("replays in pages without skipping or repeating an event", async t => {
      const { store, session } = await open(t)
      const id = await session()
      for (let index = 1; index <= 25; index++) await store.appendEvent(id, null, "assistant_delta", { index })
      assert.deepEqual(seqs(await store.listEvents(id, 0, 10)), range(1, 10))
      assert.deepEqual(seqs(await store.listEvents(id, 20, 10)), range(21, 25))
      const replayed: number[] = []
      for (let cursor = 0; ;) {
        const page = await store.listEvents(id, cursor, 7)
        if (!page.length) break
        replayed.push(...seqs(page))
        cursor = page.at(-1)!.seq
      }
      assert.deepEqual(replayed, range(1, 25))
    })

    it("stops a replay at an upper sequence number, inclusive", async t => {
      const { store, session } = await open(t)
      const id = await session()
      for (let index = 1; index <= 8; index++) await store.appendEvent(id, null, "assistant_delta", { index })
      assert.deepEqual(seqs(await store.listEvents(id, 2, undefined, 5)), [3, 4, 5])
      assert.deepEqual(seqs(await store.listEvents(id, 2, 2, 5)), [3, 4])
      assert.deepEqual(await store.listEvents(id, 5, undefined, 5), [])
      assert.deepEqual(seqs(await store.listEvents(id, 6, undefined, 100)), [7, 8])
    })

    it("returns from a replay exactly the event the append returned", async t => {
      const { store, session } = await open(t)
      const id = await session()
      const payload = { text: "line one\nline \"two\" ✓", nested: { list: [1, "two", null, { deep: true }] }, empty: {} }
      const withRun = await store.appendEvent(id, "run-1", "tool_result", payload)
      const withoutRun = await store.appendEvent(id, null, "sandbox_released", {})
      const replayed = await store.listEvents(id)
      // The Postgres append hands back `createdAt` as Postgres text ("2026-01-01 09:00:00.123456+00"),
      // the replay as ISO (#2155). Both name the same millisecond, which is what this pins.
      const sameInstant = (event: SessionEvent) => ({ ...event, createdAt: new Date(event.createdAt).toISOString() })
      assert.deepEqual(replayed, [withRun, withoutRun].map(sameInstant))
      assert.deepEqual(
        { sessionId: withRun.sessionId, runId: withRun.runId, kind: withRun.kind, payload: withRun.payload },
        { sessionId: id, runId: "run-1", kind: "tool_result", payload },
      )
      assert.equal(withoutRun.runId, null)
      assert.notEqual(withRun.id, withoutRun.id)
      for (const event of replayed) {
        assert.deepEqual(SessionEventSchema.parse(event), event)
        assert.equal(new Date(event.createdAt).toISOString(), event.createdAt, "a replayed event carries an ISO timestamp")
      }
    })

    it("stores and replays every event kind", async t => {
      const { store, session } = await open(t)
      const id = await session()
      const kinds = SessionEventKindSchema.options
      for (const kind of kinds) await store.appendEvent(id, null, kind, { kind })
      const events = await store.listEvents(id)
      assert.deepEqual(events.map(event => event.kind), kinds)
      assert.deepEqual(seqs(events), range(1, kinds.length))
      for (const event of events) assert.deepEqual(SessionEventSchema.parse(event), event)
    })

    it("refuses to append to a session that does not exist and writes nothing", async t => {
      const { store } = await open(t)
      const missing = randomUUID()
      await assert.rejects(store.appendEvent(missing, null, "status", {}), new RegExp(`Session ${missing} not found`))
      assert.deepEqual(await store.listEvents(missing), [])
    })

    it("keeps numbering from the newest event after an append fails elsewhere", async t => {
      const { store, session } = await open(t)
      const id = await session()
      await store.appendEvent(id, null, "status", {})
      await assert.rejects(store.appendEvent(randomUUID(), null, "status", {}))
      assert.equal((await store.appendEvent(id, null, "status", {})).seq, 2)
      assert.deepEqual(seqs(await store.listEvents(id)), [1, 2])
    })
  })
}

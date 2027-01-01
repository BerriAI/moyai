// Characterization tests written before the core/durable refactor (#2114).
// They pin what a client of GET /api/sessions/:id/events sees today: the wire format,
// replay from a cursor, live delivery in order, and reconnecting without a gap or a repeat.
// Everything goes through the running HTTP server and the store's public methods.
import assert from "node:assert/strict"
import { once } from "node:events"
import { get, type IncomingMessage } from "node:http"
import { setTimeout as delay } from "node:timers/promises"
import { describe, it, type TestContext } from "node:test"
import { SessionEventSchema, type SessionEvent } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { createServer } from "../index.js"

type StoredEvent = Awaited<ReturnType<MemoryStore["appendEvent"]>>

// A store that tells watchers about new events, as Postgres does with LISTEN/NOTIFY.
// An event written here reaches a stream the way one written by another replica would.
class NotifyingStore extends MemoryStore {
  private readonly listeners = new Map<string, Set<() => void>>()

  isEventPushConnected() {
    return true
  }

  subscribeEvents(sessionId: string, onNotify: () => void) {
    const listeners = this.listeners.get(sessionId) ?? new Set()
    this.listeners.set(sessionId, listeners.add(onNotify))
    return () => { listeners.delete(onNotify) }
  }

  override async appendEvent(...args: Parameters<MemoryStore["appendEvent"]>): Promise<StoredEvent> {
    const event = await super.appendEvent(...args)
    for (const notify of [...this.listeners.get(event.sessionId) ?? []]) notify()
    return event
  }
}

type Frame = { id: string; event: SessionEvent }

async function start(t: TestContext, store: MemoryStore = new NotifyingStore()) {
  const server = await createServer({
    config: loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false" }),
    store,
  })
  const streams = new Set<{ close(): Promise<void> }>()
  t.after(async () => {
    try {
      await Promise.all([...streams].map(stream => stream.close()))
    } finally {
      await server.close()
    }
  })
  const address = await server.app.listen({ host: "127.0.0.1", port: 0 })

  // The signed-in developer account owns it, so the stream is theirs to open.
  async function session(userId = "user-dev") {
    return (await server.orchestrator.createSession({ userId, title: "Event stream" })).id
  }

  async function append(sessionId: string, count: number, from = 1) {
    const events: SessionEvent[] = []
    for (let index = from; index < from + count; index++) {
      events.push(await server.store.appendEvent(sessionId, "run-1", "assistant_delta", { index }))
    }
    return events
  }

  async function open(sessionId: string, cursor: { afterSeq?: number | string; lastEventId?: number | string } = {}) {
    // A plain HTTP request instead of fetch, so closing it drops the connection at once, as a
    // browser tab that goes away does.
    const request = get(
      `${address}/api/sessions/${sessionId}/events${cursor.afterSeq === undefined ? "" : `?afterSeq=${cursor.afterSeq}`}`,
      { agent: false, headers: cursor.lastEventId === undefined ? {} : { "last-event-id": String(cursor.lastEventId) } },
    )
    const [response] = await once(request, "response") as [IncomingMessage]
    assert.equal(response.statusCode, 200)
    response.setEncoding("utf8")
    const chunks = response[Symbol.asyncIterator]()
    let buffered = ""
    // A stream that never delivers fails the test here instead of hanging it.
    async function nextChunk(waitingFor: string) {
      const deadline = new AbortController()
      try {
        const chunk = await Promise.race([
          chunks.next(),
          delay(10_000, undefined, { signal: deadline.signal }).then(() => assert.fail(`timed out waiting for ${waitingFor}`)),
        ])
        assert.equal(chunk.done, false, `stream ended while waiting for ${waitingFor}`)
        return chunk.value as string
      } finally {
        deadline.abort()
      }
    }
    const stream = {
      // Reads exactly `count` event frames, in the order the server wrote them.
      async read(count: number): Promise<Frame[]> {
        const frames: Frame[] = []
        while (frames.length < count) {
          const end = buffered.indexOf("\n\n")
          if (end === -1) {
            buffered += await nextChunk(`event ${frames.length + 1} of ${count}`)
            continue
          }
          const block = buffered.slice(0, end)
          buffered = buffered.slice(end + 2)
          if (block.startsWith(":")) continue // Heartbeat comment.
          const lines = block.split("\n")
          assert.equal(lines.length, 2, `an event frame is one id line and one data line: ${block}`)
          assert.match(lines[0], /^id: \d+$/)
          assert.match(lines[1], /^data: \{/)
          frames.push({ id: lines[0].slice(4), event: JSON.parse(lines[1].slice(6)) as SessionEvent })
        }
        return frames
      },
      async seqs(count: number) {
        return (await stream.read(count)).map(frame => frame.event.seq)
      },
      async close() {
        // The server may have ended the stream already, and then no further close event comes.
        if (!streams.delete(stream) || response.closed) return
        const closed = once(response, "close")
        response.destroy()
        await closed
      },
    }
    streams.add(stream)
    return stream
  }

  type Stream = Awaited<ReturnType<typeof open>>

  // Proves the streams have nothing left to deliver: the next frame each one carries is a marker
  // written now. A repeated or stray event would arrive ahead of it.
  async function nothingMore(sessionId: string, ...opened: Stream[]) {
    const marker = await server.store.appendEvent(sessionId, null, "status", { marker: true })
    for (const stream of opened) {
      assert.deepEqual((await stream.read(1)).map(frame => frame.event), [marker], "an unexpected extra event was delivered")
    }
  }

  return { server, address, session, append, open, nothingMore }
}

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index)

describe("session event stream", () => {
  it("replays the whole log in order, one frame per event, with the sequence number as the frame id", async t => {
    const { server, session, append, open, nothingMore } = await start(t)
    const id = await session()
    await append(id, 3)
    await server.store.appendEvent(id, null, "status", { text: "line one\nline \"two\" ✓" })
    const stream = await open(id)
    const frames = await stream.read(4)
    assert.deepEqual(frames.map(frame => frame.id), ["1", "2", "3", "4"])
    assert.deepEqual(frames.map(frame => frame.event), await server.store.listEvents(id))
    for (const { event } of frames) assert.deepEqual(SessionEventSchema.parse(event), event)
    await nothingMore(id, stream)
  })

  it("replays only the events after the afterSeq query cursor", async t => {
    const { session, append, open, nothingMore } = await start(t)
    const id = await session()
    await append(id, 6)
    const [fromStart, fromFour] = [await open(id, { afterSeq: 0 }), await open(id, { afterSeq: 4 })]
    assert.deepEqual(await fromStart.seqs(6), [1, 2, 3, 4, 5, 6])
    assert.deepEqual(await fromFour.seqs(2), [5, 6])
    await nothingMore(id, fromStart, fromFour)
  })

  it("replays only the events after the Last-Event-ID header, as a reconnecting EventSource sends it", async t => {
    const { session, append, open, nothingMore } = await start(t)
    const id = await session()
    await append(id, 6)
    const stream = await open(id, { lastEventId: 4 })
    assert.deepEqual(await stream.seqs(2), [5, 6])
    await nothingMore(id, stream)
  })

  it("starts after the later of the two cursors when a client sends both", async t => {
    const { session, append, open, nothingMore } = await start(t)
    const id = await session()
    await append(id, 6)
    const [headerLater, queryLater] = [await open(id, { afterSeq: 2, lastEventId: 5 }), await open(id, { afterSeq: 5, lastEventId: 2 })]
    assert.deepEqual(await headerLater.seqs(1), [6])
    assert.deepEqual(await queryLater.seqs(1), [6])
    await nothingMore(id, headerLater, queryLater)
  })

  it("replays a backlog longer than one page without a gap or a repeat", async t => {
    const { session, append, open, nothingMore } = await start(t)
    const id = await session()
    await append(id, 250)
    const [fromStart, fromMiddle] = [await open(id), await open(id, { afterSeq: 120 })]
    assert.deepEqual(await fromStart.seqs(250), range(1, 250))
    assert.deepEqual(await fromMiddle.seqs(130), range(121, 250))
    await nothingMore(id, fromStart, fromMiddle)
  })

  it("delivers events written after the replay, in order and once each", async t => {
    const { session, append, open, nothingMore } = await start(t)
    const id = await session()
    await append(id, 2)
    const stream = await open(id)
    assert.deepEqual(await stream.seqs(2), [1, 2])
    const live = await append(id, 5, 3)
    const frames = await stream.read(5)
    assert.deepEqual(frames.map(frame => frame.event), live)
    assert.deepEqual(frames.map(frame => frame.id), ["3", "4", "5", "6", "7"])
    await nothingMore(id, stream)
  })

  it("delivers a burst of concurrent writes in sequence order with none missing", async t => {
    const { server, session, open, nothingMore } = await start(t)
    const id = await session()
    const stream = await open(id)
    await Promise.all(range(1, 60).map(index => server.store.appendEvent(id, "run-1", "assistant_delta", { index })))
    const frames = await stream.read(60)
    assert.deepEqual(frames.map(frame => frame.event.seq), range(1, 60))
    assert.deepEqual(frames.map(frame => frame.event), await server.store.listEvents(id))
    await nothingMore(id, stream)
  })

  it("lets a client that reconnects with its last frame id resume without a gap or a repeat", async t => {
    const { session, append, open, nothingMore } = await start(t)
    const id = await session()
    await append(id, 4)
    const first = await open(id)
    const seen = await first.read(3)
    await first.close()
    // Written while nobody is connected.
    await append(id, 3, 5)
    const second = await open(id, { lastEventId: seen.at(-1)!.id })
    seen.push(...await second.read(4))
    await append(id, 2, 8)
    seen.push(...await second.read(2))
    assert.deepEqual(seen.map(frame => frame.event.seq), range(1, 9))
    await nothingMore(id, second)
  })

  it("sends every open stream of a session the same events, each from its own cursor", async t => {
    const { session, append, open, nothingMore } = await start(t)
    const id = await session()
    await append(id, 3)
    const [fromStart, fromTwo, fromTail] = await Promise.all([open(id), open(id, { afterSeq: 2 }), open(id, { afterSeq: 3 })])
    await append(id, 2, 4)
    assert.deepEqual(await fromStart.seqs(5), [1, 2, 3, 4, 5])
    assert.deepEqual(await fromTwo.seqs(3), [3, 4, 5])
    assert.deepEqual(await fromTail.seqs(2), [4, 5])
    await nothingMore(id, fromStart, fromTwo, fromTail)
  })

  it("keeps one session's events out of another session's stream", async t => {
    const { server, session, append, open } = await start(t)
    const [first, second] = [await session(), await session()]
    await append(first, 2)
    const stream = await open(second)
    await append(first, 2, 3)
    const own = await server.store.appendEvent(second, null, "status", { only: "second" })
    // The first frame the second session's stream carries is its own first event.
    assert.deepEqual((await stream.read(1)).map(frame => frame.event), [own])
  })

  it("replays nothing for a cursor at the end of the log, then delivers the next event", async t => {
    const { session, append, open, nothingMore } = await start(t)
    const id = await session()
    await append(id, 3)
    const stream = await open(id, { afterSeq: 3 })
    await append(id, 1, 4)
    assert.deepEqual(await stream.seqs(1), [4])
    await nothingMore(id, stream)
  })

  it("delivers to a client whose cursor is ahead of the log only the events after that cursor", async t => {
    const { session, append, open, nothingMore } = await start(t)
    const id = await session()
    await append(id, 2)
    const stream = await open(id, { afterSeq: 5 })
    await append(id, 5, 3)
    assert.deepEqual(await stream.seqs(2), [6, 7])
    await nothingMore(id, stream)
  })

  it("accepts the largest cursor and an empty log", async t => {
    const { session, open } = await start(t)
    const id = await session()
    await open(id, { afterSeq: 2_147_483_647 })
    await open(id, { lastEventId: 0 })
  })

  it("delivers an event this server published when the store has no push channel", async t => {
    // The local, single-process setup: no LISTEN/NOTIFY, the orchestrator announces its own writes.
    const { server, session, open } = await start(t, new MemoryStore())
    const id = await session()
    await server.store.appendEvent(id, null, "status", { text: "before" })
    const stream = await open(id)
    assert.deepEqual(await stream.seqs(1), [1])
    const run = await server.store.createRun({
      id: `${id}-run`, sessionId: id, operationKey: id, status: "running", prompt: "", harnessId: "h", modelId: "m",
      sandboxId: null, writerEpoch: 0, traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
    })
    const published = await server.orchestrator.publishWorkspaceItem(run, "shared_file", { id: "file-1", name: "notes.md" })
    assert.deepEqual((await stream.read(1)).map(frame => frame.event), [published])
  })

  it("answers 404 without opening a stream for a missing session or one the caller does not own", async t => {
    const { server, session } = await start(t)
    const theirs = await session("someone-else")
    await server.store.appendEvent(theirs, null, "user_message", { text: "private" })
    for (const id of ["missing", theirs]) {
      const response = await server.app.inject({ url: `/api/sessions/${id}/events` })
      assert.equal(response.statusCode, 404, id)
      assert.deepEqual(response.json(), { error: "Session not found" })
      assert.doesNotMatch(String(response.headers["content-type"]), /event-stream/)
    }
  })
})

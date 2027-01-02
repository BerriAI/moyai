// Contract tests for the session, run and event methods of `Store`.
//
// Every test runs the same assertions against each backend, so MemoryStore and PostgresStore cannot
// drift apart unnoticed. To run a new implementation, or one slice of the interface, through this
// suite, add an entry to `backends`.
//
// Postgres runs when MOYAI_TEST_DATABASE_URL is set (CI sets it) and is skipped otherwise:
//   MOYAI_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/moyai_test \
//     node --import tsx --test packages/server/src/db/store-contract.test.ts
//
// Where the two backends behave differently today, the test says so with `differs({ memory, postgres })`
// and pins both sides. Those are listed together in the last `describe` block.
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { after, before, describe, it } from "node:test"
import pg from "pg"
import { RunSchema, SessionSchema, type Run, type Session, type SessionEventKind } from "@moyai/shared"
import { CheckpointArchiveGone, MemoryStore, PostgresStore, SessionNotFound, type Store } from "./store.js"

type BackendName = "memory" | "postgres"
interface Opened {
  store: Store
  /** Removes what the tests created. Runs and events do not all go away with their session. */
  purge(sessionIds: string[]): Promise<void>
  /** Runs `fn` while no other process changes the schema. Only a database shared with other test files needs it. */
  withStableSchema?<T>(fn: () => Promise<T>): Promise<T>
}
interface Backend {
  name: BackendName
  skip?: string | false
  open(): Promise<Opened>
}

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL

const backends: Backend[] = [
  {
    name: "memory",
    async open() {
      const store = new MemoryStore()
      await store.init()
      return { store, async purge(ids) { for (const id of ids) await store.deleteSession(id) } }
    },
  },
  {
    name: "postgres",
    skip: !databaseUrl && "set MOYAI_TEST_DATABASE_URL to run the contract against Postgres",
    async open() {
      const pool = new pg.Pool({ connectionString: databaseUrl, max: 8 })
      const store = new PostgresStore(pool)
      await store.init()
      return {
        store,
        async purge(ids) {
          await pool.query("DELETE FROM session_events WHERE session_id = ANY($1::text[])", [ids])
          await pool.query("DELETE FROM runs WHERE session_id = ANY($1::text[])", [ids])
          for (const id of ids) await store.deleteSession(id)
        },
        // Every test file that opens this database runs the schema bootstrap, which takes this advisory lock and
        // then runs ALTER TABLE sessions. That statement waits for any open transaction on sessions, and every
        // later query on sessions waits behind it. Holding the lock keeps the bootstrap out for as long as `fn` runs.
        async withStableSchema(fn) {
          const client = await pool.connect()
          try {
            await client.query("SELECT pg_advisory_lock(hashtextextended('moyai:schema-bootstrap', 0))")
            return await fn()
          } finally {
            // Closing the connection releases the lock.
            client.release(true)
          }
        },
      }
    },
  },
]

/** A fixed instant `seconds` after a base time, so ordering never depends on the clock. */
const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString()
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** Every field of `expected` must be stored as given. Fields a backend adds on its own are ignored. */
function assertStored<T extends object>(actual: T | null | undefined, expected: Partial<T>, message?: string) {
  assert.ok(actual, message ?? "expected a stored row")
  const picked = Object.fromEntries(Object.keys(expected).map(key => [key, (actual as Record<string, unknown>)[key]]))
  assert.deepEqual(picked, expected, message)
}

/** The same instant, whatever text a backend wrote it in. */
const instant = <T extends { createdAt: string }>(event: T) => ({ ...event, createdAt: Date.parse(event.createdAt) })
/** What a caller sees once the value has been serialized, without keys that are only `undefined`. */
const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value))

for (const backend of backends) {
  describe(`Store contract (${backend.name})`, { skip: backend.skip }, () => {
    let store: Store
    let opened: Opened
    const created: string[] = []
    const folders: [userId: string, id: string][] = []

    before(async () => {
      opened = await backend.open()
      store = opened.store
    })
    after(async () => {
      if (!opened) return
      try {
        await opened.purge(created)
        for (const [userId, id] of folders) await store.deleteFolder(userId, id)
      } finally {
        await store.close()
      }
    })

    const differs = <T>(expected: Record<BackendName, T>) => expected[backend.name]

    function sessionInput(overrides: Partial<Session> = {}): Session {
      const session = SessionSchema.parse({
        id: randomUUID(), title: "Contract", userId: randomUUID(), harnessId: "harness", blueprintId: "blueprint", modelId: "model",
        createdAt: at(0), updatedAt: at(0), lastActiveAt: at(0), ...overrides,
      })
      created.push(session.id)
      return session
    }
    const newSession = (overrides: Partial<Session> = {}) => store.createSession(sessionInput(overrides))

    function runInput(sessionId: string, overrides: Partial<Run> = {}): Run {
      return RunSchema.parse({
        id: randomUUID(), sessionId, operationKey: randomUUID(), status: "running", prompt: "work", harnessId: "harness", modelId: "model",
        writerEpoch: 0, startedAt: at(0), ...overrides,
      })
    }
    const newRun = (sessionId: string, overrides: Partial<Run> = {}) => store.createRun(runInput(sessionId, overrides))

    const append = (sessionId: string, runId: string | null, kind: SessionEventKind, payload: Record<string, unknown> = {}) =>
      store.appendEvent(sessionId, runId, kind, payload)

    describe("sessions", () => {
      it("stores a new session and reads it back by id", async () => {
        const input = sessionInput({
          title: "Fix the build", teamId: "team-1", parentSessionId: "parent-1", linkedFromSessionId: "linked-1", botId: "bot-1",
          automationId: "automation-1", taskKey: randomUUID(), status: "paused", runtimeProfile: "portable", permissionMode: "yolo",
          nativeSessionId: "native-1", sandboxId: "sandbox-1", sandboxEndpoint: "http://sandbox", writerEpoch: 3,
          latestCheckpointKey: "checkpoint-1", createdAt: at(1), updatedAt: at(2), lastActiveAt: at(3),
        })
        assert.equal(await store.sessionExists(input.id), false)
        assert.equal(await store.getSession(input.id), null)

        assertStored(await store.createSession(input), input)
        assertStored(await store.getSession(input.id), input)
        assert.equal(await store.sessionExists(input.id), true)
      })

      it("hands back a copy, so changing the result does not change the store", async () => {
        const session = await newSession({ title: "Original" })
        const read = await store.getSession(session.id)
        read!.title = "Changed by the caller"
        assert.equal((await store.getSession(session.id))?.title, "Original")
      })

      it("drops a folder that does not belong to the session's owner, and keeps one that does", async () => {
        const [owner, stranger] = [randomUUID(), randomUUID()]
        const own = await store.saveFolder(owner, "Mine")
        const foreign = await store.saveFolder(stranger, "Theirs")
        assert.ok(own && foreign)
        folders.push([owner, own.id], [stranger, foreign.id])

        const kept = await newSession({ userId: owner, folderId: own.id })
        const dropped = await newSession({ userId: owner, folderId: foreign.id })
        assert.equal(kept.folderId, own.id)
        assert.equal((await store.getSession(kept.id))?.folderId, own.id)
        assert.equal(dropped.folderId, null)
        assert.equal((await store.getSession(dropped.id))?.folderId, null)
      })

      it("keeps one chat per person and bot, renaming it until its title is edited", async () => {
        const [userId, botId] = [randomUUID(), randomUUID()]
        assert.equal(await store.reuseBotChat(userId, botId, "Nothing yet"), null)

        const first = await newSession({ userId, botId, isBotChat: true, title: "First" })
        const second = await newSession({ userId, botId, isBotChat: true, title: "Second" })
        assert.equal(second.id, first.id, "a second chat with the same bot reuses the first")
        assert.equal(second.title, "Second")
        assert.equal((await store.listSessions(userId)).length, 1)

        const reused = await store.reuseBotChat(userId, botId, "Third")
        assert.deepEqual([reused?.id, reused?.title], [first.id, "Third"])

        await store.updateSession(first.id, { title: "Named by hand", titleEdited: true })
        assert.equal((await store.reuseBotChat(userId, botId, "Fourth"))?.title, "Named by hand")
        assert.equal((await newSession({ userId, botId, isBotChat: true, title: "Fifth" })).title, "Named by hand")

        const other = await newSession({ userId: randomUUID(), botId, isBotChat: true, title: "Someone else" })
        assert.notEqual(other.id, first.id, "another person gets their own chat")
        const work = await newSession({ userId, botId, title: "Bot work" })
        assert.notEqual(work.id, first.id, "a bot session that is not a chat is never reused")
      })

      it("lists one person's sessions, most recently updated first", async () => {
        const userId = randomUUID()
        const old = await newSession({ userId, updatedAt: at(1) })
        const recent = await newSession({ userId, updatedAt: at(3) })
        const middle = await newSession({ userId, updatedAt: at(2) })
        const foreign = await newSession({ updatedAt: at(4) })

        assert.deepEqual((await store.listSessions(userId)).map(s => s.id), [recent.id, middle.id, old.id])
        assert.deepEqual(await store.listSessions(randomUUID()), [])

        const everyone = (await store.listSessions()).map(s => s.id)
        const order = [foreign.id, recent.id, middle.id, old.id].map(id => everyone.indexOf(id))
        assert.ok(order.every(index => index >= 0), "without a user, every session is listed")
        assert.deepEqual(order, [...order].sort((a, b) => a - b), "in the same order")
      })

      it("adds pull requests to the sidebar listing only", async () => {
        const session = await newSession()
        assert.deepEqual((await store.listSessions(session.userId, { sidebar: true })).map(s => [s.id, s.pullRequests]), [[session.id, []]])
        assert.equal((await store.listSessions(session.userId))[0].pullRequests, undefined)
      })

      it("applies a patch, stamps the update time itself and returns null for an unknown session", async () => {
        const session = await newSession({ status: "idle" })
        const started = Date.now()
        const updated = await store.updateSession(session.id, {
          title: "Renamed", status: "running", sandboxId: "sandbox-2", needsYou: "Pick a branch", updatedAt: at(1), lastActiveAt: at(9),
        })
        assertStored(updated, { title: "Renamed", status: "running", sandboxId: "sandbox-2", needsYou: "Pick a branch", lastActiveAt: at(9) })
        assert.ok(Date.parse(updated!.updatedAt) >= started - 5_000, "the patch cannot backdate updatedAt")
        assert.deepEqual(await store.getSession(session.id), updated)
        assert.equal((await store.getSession(session.id))?.userId, session.userId, "unpatched fields stay")

        assert.equal(await store.updateSession(randomUUID(), { title: "Nobody" }), null)
      })

      it("clears the step a sidebar row names when the run that named it finishes, and not for another run", async () => {
        const session = await newSession()
        const older = await newRun(session.id), newer = await newRun(session.id)
        const activity = async () => (await store.getSession(session.id))?.activity ?? null
        await append(session.id, older.id, "tool_call", { callId: "a", name: "Bash" })
        await append(session.id, newer.id, "tool_call", { callId: "b", name: "mcp__images__generate_image" })
        await store.updateRun(older.id, { status: "failed", finishedAt: at(1) })
        assert.equal(await activity(), "Generate image", "a late finish leaves the newer run's step alone")
        await store.updateRun(newer.id, { status: "completed", finishedAt: at(2) })
        assert.equal(await activity(), null, "a turn queued behind this one starts with no step")
        assert.equal("activityRunId" in ((await store.getSession(session.id)) ?? {}), false)
      })

      it("clears what the agent asked for only while that is still the current ask", async () => {
        const session = await newSession()
        await store.updateSession(session.id, { needsYou: "Pick a branch" })
        await store.acknowledgeAsk(session.id, "An older ask")
        assert.equal((await store.getSession(session.id))?.needsYou, "Pick a branch")
        await store.acknowledgeAsk(session.id, "Pick a branch")
        assert.equal((await store.getSession(session.id))?.needsYou, null)
        await store.acknowledgeAsk(randomUUID(), "Pick a branch")
      })

      it("increments the writer epoch by one each time and rejects an unknown session", async () => {
        const session = await newSession({ writerEpoch: 4 })
        assert.equal(await store.incrementWriterEpoch(session.id), 5)
        assert.equal(await store.incrementWriterEpoch(session.id), 6)
        assert.equal((await store.getSession(session.id))?.writerEpoch, 6)
        await assert.rejects(store.incrementWriterEpoch(randomUUID()), /not found/)
      })

      it("gives each concurrent writer-epoch increment its own value", async () => {
        const session = await newSession()
        const epochs = await Promise.all(Array.from({ length: 8 }, () => store.incrementWriterEpoch(session.id)))
        assert.deepEqual([...epochs].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8])
      })

      it("pins an owner's session on the session and someone else's pin only for them", async () => {
        const session = await newSession()
        const guest = randomUUID()
        assert.equal(await store.pinSession(session.id, session.userId, true), true)
        assert.equal((await store.getSession(session.id))?.pinned, true)
        assert.equal(await store.pinSession(session.id, session.userId, false), true)
        assert.equal((await store.getSession(session.id))?.pinned, false)

        assert.equal(await store.pinSession(session.id, guest, true), true)
        assert.equal((await store.getSession(session.id))?.pinned, false, "a guest's pin is not the owner's")
        assert.deepEqual((await store.participatedSessions(guest, 10)).map(s => [s.id, s.pinned]), [[session.id, true]])
        assert.deepEqual(await store.participatedSessions(session.userId, 10), [], "owned sessions are not participated ones")

        assert.equal(await store.pinSession(randomUUID(), guest, true), false)
      })

      it("lists the people who joined a session, and never its owner or an agent's own turns", async () => {
        const session = await newSession()
        const quiet = await newSession({ userId: session.userId })
        const [pinner, speaker, teams] = ["a-pinner", "b-speaker", "c-teams"].map(name => `${name}-${randomUUID()}`)
        assert.deepEqual([...await store.sessionGuests([session.id, quiet.id])], [])
        assert.deepEqual([...await store.sessionGuests([])], [])

        await store.pinSession(session.id, pinner, false)
        await store.pinSession(session.id, session.userId, true)
        await newRun(session.id, { initiatorUserId: session.userId, initiatorSource: "web" })
        for (const _ of [1, 2]) await newRun(session.id, { initiatorUserId: speaker, initiatorSource: "slack" })
        await newRun(session.id, { initiatorUserId: teams, initiatorSource: "teams" })
        // A scheduled or delegated turn runs for someone without them having come here.
        for (const initiatorSource of ["automation", "delegation", "connector", "system"] as const) {
          await newRun(session.id, { initiatorUserId: `machine-${initiatorSource}`, initiatorSource })
        }
        await newRun(session.id, { initiatorUserId: null, initiatorSource: "slack" })
        assert.deepEqual([...await store.sessionGuests([quiet.id, session.id, randomUUID()])], [[session.id, [pinner, speaker, teams]]])

        // A harness switch moves the conversation to a linked session, which keeps its participants.
        const switched = await newSession({ userId: session.userId, linkedFromSessionId: session.id })
        const again = await newSession({ userId: session.userId, linkedFromSessionId: switched.id })
        const late = `d-late-${randomUUID()}`
        await newRun(again.id, { initiatorUserId: late, initiatorSource: "web" })
        assert.deepEqual([...await store.sessionGuests([again.id, session.id])].sort(([a], [b]) => a.localeCompare(b)), [
          [again.id, [pinner, speaker, teams, late]], [session.id, [pinner, speaker, teams]],
        ].sort(([a], [b]) => String(a).localeCompare(String(b))))
      })

      it("deletes a session once, with its events and images", async () => {
        const session = await newSession()
        await append(session.id, null, "user_message", { text: "hello" })
        await store.saveImage(session.id, "chart.png", Buffer.from("png"))
        assert.deepEqual(await store.getImage(session.id, "chart.png"), Buffer.from("png"))

        assert.equal(await store.deleteSession(session.id), true)
        assert.equal(await store.getSession(session.id), null)
        assert.equal(await store.sessionExists(session.id), false)
        assert.deepEqual(await store.listSessions(session.userId), [])
        assert.equal(await store.getImage(session.id, "chart.png"), undefined)
        assert.equal(await store.deleteSession(session.id), false)
        await assert.rejects(append(session.id, null, "user_message", { text: "late" }), /not found/)
      })

      it("runs a callback with the current session and returns its result", async () => {
        const session = await newSession({ title: "Locked" })
        const result = await store.withSession(session.id, async (tx, current) => {
          assert.equal(current.id, session.id)
          assert.equal(current.title, "Locked")
          await tx.updateSession(session.id, { title: "Changed inside" })
          return "done"
        })
        assert.equal(result, "done")
        assert.equal((await store.getSession(session.id))?.title, "Changed inside")
      })

      it("rejects with SessionNotFound for a session that does not exist, without calling back", async () => {
        const id = randomUUID()
        let called = false
        await assert.rejects(store.withSession(id, async () => { called = true }), (error: unknown) => {
          assert.ok(error instanceof SessionNotFound)
          assert.equal(error.sessionId, id)
          return true
        })
        assert.equal(called, false)
      })

      it("passes the callback's error on and still lets the next caller in", async () => {
        const session = await newSession()
        await assert.rejects(store.withSession(session.id, async () => { throw new Error("callback failed") }), /callback failed/)
        assert.equal(await store.withSession(session.id, async () => "next"), "next")
      })

      it("runs callbacks on one session one at a time, each seeing the previous one's writes", async () => {
        const session = await newSession({ writerEpoch: 0 })
        let inside = 0
        let overlapped = false
        await Promise.all(Array.from({ length: 6 }, () => store.withSession(session.id, async (tx, current) => {
          overlapped ||= ++inside > 1
          await pause(5)
          await tx.updateSession(session.id, { writerEpoch: current.writerEpoch + 1 })
          inside--
        })))
        assert.equal(overlapped, false)
        assert.equal((await store.getSession(session.id))?.writerEpoch, 6)
      })

      it("does not make one session wait for another", async () => {
        const [held, free] = [await newSession(), await newSession()]
        const written = "Written while the other session was locked"
        const order: string[] = []
        let locked!: () => void
        let release!: () => void
        const lockTaken = new Promise<void>(resolve => { locked = resolve })
        const gate = new Promise<void>(resolve => { release = resolve })
        const stableSchema = opened.withStableSchema ?? (<T>(fn: () => Promise<T>) => fn())
        await stableSchema(async () => {
          // A store that shared one lock would wait here for ever, so a watchdog ends that wait and lets the first
          // callback go. It only decides how a broken store fails. What passes is decided by `order`.
          let watchdog!: NodeJS.Timeout
          const stuck = new Promise<never>((_, reject) => {
            watchdog = setTimeout(reject, 30_000, new Error("the second session never got its lock while the first was held"))
          })
          const holding = store.withSession(held.id, async () => {
            order.push("first session locked")
            locked()
            await gate
            order.push("first session released")
          })
          try {
            await Promise.race([lockTaken, holding, stuck])
            await Promise.race([stuck, store.withSession(free.id, async tx => {
              await tx.updateSession(free.id, { title: written })
              order.push("second session wrote")
            })])
            order.push("second session committed")
          } finally {
            clearTimeout(watchdog)
            release()
            await holding
          }
        })
        assert.deepEqual(order, ["first session locked", "second session wrote", "second session committed", "first session released"])
        assert.equal((await store.getSession(free.id))?.title, written)
      })

      it("finds sessions by title or conversation text, most recently active first", async () => {
        const userId = randomUUID()
        const byTitle = await newSession({ userId, title: "Deploy PIPELINE notes" })
        const byText = await newSession({ userId, title: "Untitled" })
        const unrelated = await newSession({ userId, title: "Something else" })
        const foreign = await newSession({ title: "pipeline of another person" })
        await append(byText.id, null, "user_message", { text: "the pipeline is red" })
        await append(byText.id, null, "assistant_message", { text: "Fixed the Pipeline config" })
        await append(byText.id, null, "user_message", { text: "thanks" })
        await append(unrelated.id, null, "tool_call", { text: "pipeline in a tool call is not conversation" })
        // Appending moves lastActiveAt to the clock. Set it so the order is fixed.
        await store.updateSession(byTitle.id, { lastActiveAt: at(10) })
        await store.updateSession(byText.id, { lastActiveAt: at(20) })
        await store.updateSession(unrelated.id, { lastActiveAt: at(30) })
        await store.updateSession(foreign.id, { lastActiveAt: at(40) })

        const found = await store.searchSessions(userId, "pipeline", 10)
        assert.deepEqual(found.map(hit => [hit.session.id, hit.match]), [
          [byText.id, "Fixed the Pipeline config"],
          [byTitle.id, null],
        ])
        assert.deepEqual((await store.searchSessions(userId, "pipeline", 1)).map(hit => hit.session.id), [byText.id])
        assert.deepEqual((await store.searchSessions(userId, "pipeline", 10, at(15))).map(hit => hit.session.id), [byText.id])
        assert.deepEqual((await store.searchSessions(userId, "pipeline", 10, at(20))).map(hit => hit.session.id), [byText.id])
        assert.deepEqual(await store.searchSessions(userId, "pipeline", 10, at(21)), [])
        assert.deepEqual(await store.searchSessions(userId, "no such words", 10), [])
      })

      it("treats % and _ in a search as the characters themselves", async () => {
        const userId = randomUUID()
        const percent = await newSession({ userId, title: "100% done" })
        const underscore = await newSession({ userId, title: "snake_case" })
        await newSession({ userId, title: "1000 done and snakeXcase" })
        assert.deepEqual((await store.searchSessions(userId, "100%", 10)).map(hit => hit.session.id), [percent.id])
        assert.deepEqual((await store.searchSessions(userId, "snake_case", 10)).map(hit => hit.session.id), [underscore.id])
      })

      it("hides a bot's sessions and what they started, for that person only", async () => {
        const [userId, botId] = [randomUUID(), randomUUID()]
        const botSession = await newSession({ userId, botId })
        const child = await newSession({ userId, parentSessionId: botSession.id })
        const grandchild = await newSession({ userId, linkedFromSessionId: child.id })
        const ownWork = await newSession({ userId })
        const otherBot = await newSession({ userId, botId: randomUUID() })
        const otherPerson = await newSession({ botId })

        await store.hideBotSessions(botId, userId)
        const incognito = async (session: Session) => Boolean((await store.getSession(session.id))?.incognito)
        assert.deepEqual(await Promise.all([botSession, child, grandchild].map(incognito)), [true, true, true])
        assert.deepEqual(await Promise.all([ownWork, otherBot, otherPerson].map(incognito)), [false, false, false])
      })

      it("pages the conversation newest first, with roles, failures and a length cap", async () => {
        const session = await newSession()
        await append(session.id, null, "user_message", { text: "first question" })
        await append(session.id, null, "tool_call", { text: "not conversation" })
        await append(session.id, null, "assistant_message", { text: "a long answer" })
        await append(session.id, null, "user_message", { text: "scheduled wake", automatic: true })
        await append(session.id, null, "error", { message: "the turn failed" })
        await append(session.id, null, "assistant_message", { text: { not: "a string" } })
        await append(session.id, null, "error", { text: "an error without a message" })

        const page = await store.conversationPage(session.id, undefined, 10, 6)
        assert.deepEqual(page.map(({ at: _at, ...message }) => message), [
          { seq: 5, role: "error", text: "the tu" },
          { seq: 4, role: "user", text: "schedu", automatic: true },
          { seq: 3, role: "assistant", text: "a long" },
          { seq: 1, role: "user", text: "first " },
        ])
        const events = await store.listEvents(session.id)
        assert.deepEqual(page.map(message => Date.parse(message.at)), [5, 4, 3, 1].map(seq => Date.parse(events[seq - 1].createdAt)))

        assert.deepEqual((await store.conversationPage(session.id, undefined, 2, 100)).map(m => m.seq), [5, 4])
        assert.deepEqual((await store.conversationPage(session.id, 4, 10, 100)).map(m => m.seq), [3, 1])
        assert.deepEqual(await store.conversationPage(session.id, 1, 10, 100), [])
        assert.deepEqual(await store.conversationPage(randomUUID(), undefined, 10, 100), [])
      })

      it("reads the last reply one run wrote, cut to length, or null when it wrote none", async () => {
        const session = await newSession()
        const [answered, silent] = [await newRun(session.id), await newRun(session.id)]
        await append(session.id, answered.id, "assistant_message", { text: "first reply" })
        await append(session.id, answered.id, "assistant_message", { text: "second reply" })
        await append(session.id, silent.id, "assistant_delta", { text: "only a delta" })
        await append(session.id, null, "assistant_message", { text: "no run" })

        assert.equal(await store.runReply(session.id, answered.id, 100), "second reply")
        assert.equal(await store.runReply(session.id, answered.id, 6), "second")
        assert.equal(await store.runReply(session.id, silent.id, 100), null)
        assert.equal(await store.runReply(randomUUID(), answered.id, 100), null)
      })
    })

    describe("runs", () => {
      it("stores a new run and reads it back by id", async () => {
        const session = await newSession()
        const input = runInput(session.id, {
          initiatorUserId: "user-1", initiatorSource: "slack", status: "queued", prompt: "Ship it", reasoningEffort: "high",
          sandboxId: "sandbox-1", writerEpoch: 2, traceId: "trace-1", error: null, startedAt: at(1), executingAt: at(2), finishedAt: null,
        })
        assert.equal(await store.getRun(input.id), null)
        assertStored(await store.createRun(input), input)
        assertStored(await store.getRun(input.id), input)
      })

      it("finds a run by its operation key within one session", async () => {
        const [session, other] = [await newSession(), await newSession()]
        const run = await newRun(session.id, { operationKey: "op-1" })
        const sameKeyElsewhere = await newRun(other.id, { operationKey: "op-1" })

        assert.equal((await store.findRunByOperationKey(session.id, "op-1"))?.id, run.id)
        assert.equal((await store.findRunByOperationKey(other.id, "op-1"))?.id, sameKeyElsewhere.id)
        assert.equal(await store.findRunByOperationKey(session.id, "op-2"), null)
        assert.equal(await store.findRunByOperationKey(randomUUID(), "op-1"), null)
      })

      it("applies a patch to a run and returns null for an unknown run", async () => {
        const session = await newSession()
        const run = await newRun(session.id, { status: "queued" })
        const updated = await store.updateRun(run.id, { status: "failed", error: "boom", sandboxId: "sandbox-9", traceId: "trace-9", finishedAt: at(5) })
        assertStored(updated, { id: run.id, status: "failed", error: "boom", sandboxId: "sandbox-9", traceId: "trace-9", finishedAt: at(5), prompt: "work" })
        assert.deepEqual(await store.getRun(run.id), updated)
        assert.equal(await store.updateRun(randomUUID(), { status: "failed" }), null)
      })

      it("never lets a patch change who started a run", async () => {
        const session = await newSession()
        const run = await newRun(session.id, { initiatorUserId: "ana", initiatorSource: "web" })
        const updated = await store.updateRun(run.id, { status: "completed", initiatorUserId: "ben", initiatorSource: "slack" } as Partial<Run>)
        assertStored(updated, { status: "completed", initiatorUserId: "ana", initiatorSource: "web" })
        assertStored(await store.getRun(run.id), { initiatorUserId: "ana", initiatorSource: "web" })
      })

      it("keeps the first time a run began executing", async () => {
        const session = await newSession()
        const run = await newRun(session.id, { status: "queued" })
        assert.equal((await store.updateRun(run.id, { status: "running", executingAt: at(3) }))?.executingAt, at(3))
        assert.equal((await store.updateRun(run.id, { executingAt: at(8) }))?.executingAt, at(3), "a requeued attempt keeps the original")
        assert.equal((await store.updateRun(run.id, { status: "completed" }))?.executingAt, at(3))
      })

      it("lists a session's runs newest first, optionally only the unfinished ones", async () => {
        const [session, other] = [await newSession(), await newSession()]
        const first = await newRun(session.id, { startedAt: at(1), status: "completed", finishedAt: at(2) })
        const second = await newRun(session.id, { startedAt: at(3), status: "running" })
        const third = await newRun(session.id, { startedAt: at(5), status: "queued" })
        await newRun(other.id, { startedAt: at(4) })

        assert.deepEqual((await store.listRuns(session.id)).map(run => run.id), [third.id, second.id, first.id])
        assert.deepEqual((await store.listRuns(session.id, { unfinishedOnly: true })).map(run => run.id), [third.id, second.id])
        assert.deepEqual(await store.listRuns(randomUUID()), [])
      })

      it("shows what the person wrote in place of the expanded prompt when asked for authored runs", async () => {
        const session = await newSession()
        const sourced = await newRun(session.id, { startedAt: at(2), prompt: "expanded prompt with thread context" })
        const plain = await newRun(session.id, { startedAt: at(1), prompt: "server prompt" })
        await append(session.id, sourced.id, "user_message", { text: "what the person typed", source: { kind: "slack" } })
        await append(session.id, sourced.id, "user_message", { text: "a steering message", source: { kind: "slack" }, steered: true })
        await append(session.id, plain.id, "user_message", { text: "no source on this one" })

        assert.deepEqual((await store.listRuns(session.id, { authored: true })).map(run => [run.id, run.prompt]), [
          [sourced.id, "what the person typed"],
          [plain.id, "server prompt"],
        ])
        assert.deepEqual((await store.listRuns(session.id)).map(run => run.prompt), ["expanded prompt with thread context", "server prompt"])
      })

      it("counts runs per session and leaves out sessions with none", async () => {
        const [busy, quiet, empty] = [await newSession(), await newSession(), await newSession()]
        await newRun(busy.id)
        await newRun(busy.id)
        await newRun(quiet.id)
        assert.deepEqual(await store.countRunsBySession([busy.id, quiet.id, empty.id]), { [busy.id]: 2, [quiet.id]: 1 })
        assert.deepEqual(await store.countRunsBySession([]), {})
      })

      it("reports each session's newest run status, breaking a tie on start time by the larger id", async () => {
        const [session, tied, empty] = [await newSession(), await newSession(), await newSession()]
        await newRun(session.id, { startedAt: at(1), status: "completed", finishedAt: at(2) })
        await newRun(session.id, { startedAt: at(5), status: "failed", finishedAt: at(6) })
        await newRun(session.id, { startedAt: at(3), status: "running" })
        await newRun(tied.id, { id: "run-b-" + tied.id, startedAt: at(1), status: "running" })
        await newRun(tied.id, { id: "run-a-" + tied.id, startedAt: at(1), status: "queued" })

        const statuses = await store.latestRunStatuses([session.id, tied.id, empty.id])
        assert.deepEqual([...statuses].sort(), [[session.id, "failed"], [tied.id, "running"]].sort())
        assert.deepEqual([...await store.latestRunStatuses([])], [])
      })

      it("knows whether a session has a completed run and whether one is still unfinished", async () => {
        const session = await newSession()
        assert.deepEqual([await store.hasCompletedRun(session.id), await store.hasUnfinishedRun(session.id)], [false, false])

        const run = await newRun(session.id, { status: "running" })
        assert.deepEqual([await store.hasCompletedRun(session.id), await store.hasUnfinishedRun(session.id)], [false, true])

        await store.updateRun(run.id, { status: "failed", finishedAt: at(2) })
        assert.deepEqual([await store.hasCompletedRun(session.id), await store.hasUnfinishedRun(session.id)], [false, false])

        await newRun(session.id, { status: "completed", finishedAt: at(3) })
        assert.deepEqual([await store.hasCompletedRun(session.id), await store.hasUnfinishedRun(session.id)], [true, false])
      })

      it("lets each timing phase of a run be claimed once", async () => {
        const session = await newSession()
        const run = await newRun(session.id)
        assert.equal(await store.claimRunTiming(run.id, "model"), true)
        assert.equal(await store.claimRunTiming(run.id, "model"), false)
        assert.equal(await store.claimRunTiming(run.id, "visible"), true)
        assert.equal(await store.claimRunTiming(run.id, "visible"), false)
        assert.equal(await store.claimRunTiming(randomUUID(), "model"), false)
      })

      it("gives a timing phase to exactly one of several concurrent claimers", async () => {
        const session = await newSession()
        const run = await newRun(session.id)
        const claims = await Promise.all(Array.from({ length: 6 }, () => store.claimRunTiming(run.id, "visible")))
        assert.equal(claims.filter(Boolean).length, 1)
      })

      it("remembers GitHub and Slack denials per run", async () => {
        const session = await newSession()
        const [run, other] = [await newRun(session.id), await newRun(session.id)]
        assert.deepEqual(await store.githubPermissionDenials(run.id), {})
        assert.deepEqual(await store.slackChannelDenials(run.id), {})

        await store.recordGitHubPermissionDenial(run.id, "acme/app", "contents:write")
        await store.recordGitHubPermissionDenial(run.id, "acme/site", "pull_requests:write")
        await store.recordGitHubPermissionDenial(run.id, "acme/app", "issues:write")
        await store.recordSlackChannelDenial(run.id, "C1", "not a member")
        await store.recordSlackChannelDenial(run.id, "C2", "private")

        assert.deepEqual(await store.githubPermissionDenials(run.id), { "acme/app": "issues:write", "acme/site": "pull_requests:write" })
        assert.deepEqual(await store.slackChannelDenials(run.id), { C1: "not a member", C2: "private" })
        assert.deepEqual([await store.githubPermissionDenials(other.id), await store.slackChannelDenials(other.id)], [{}, {}])

        const missing = randomUUID()
        await store.recordGitHubPermissionDenial(missing, "acme/app", "contents:write")
        await store.recordSlackChannelDenial(missing, "C1", "not a member")
        assert.deepEqual([await store.githubPermissionDenials(missing), await store.slackChannelDenials(missing)], [{}, {}])
      })

      it("finds the open turn as the unfinished run whose message came first, with its source", async () => {
        const session = await newSession()
        assert.equal(await store.openTurn(session.id), undefined)

        const finished = await newRun(session.id, { status: "completed", finishedAt: at(1) })
        const silent = await newRun(session.id, { status: "running" })
        await append(session.id, finished.id, "user_message", { text: "done already", source: { kind: "web" } })
        await append(session.id, silent.id, "status", { text: "no message yet" })
        assert.equal(await store.openTurn(session.id), undefined, "a run without a message is not an open turn")

        const open = await newRun(session.id, { status: "running" })
        const later = await newRun(session.id, { status: "queued" })
        await append(session.id, open.id, "user_message", { text: "first", source: { kind: "slack", channel: "C1" } })
        await append(session.id, later.id, "user_message", { text: "second", source: { kind: "web" } })
        await append(session.id, open.id, "user_message", { text: "steer", source: { kind: "web" } })

        const turn = await store.openTurn(session.id)
        assert.equal(turn?.run.id, open.id)
        assertStored(turn?.run, { sessionId: session.id, status: "running", finishedAt: null })
        assert.deepEqual(turn?.source, { kind: "slack", channel: "C1" })

        await store.updateRun(open.id, { status: "completed", finishedAt: at(2) })
        assert.equal((await store.openTurn(session.id))?.run.id, later.id)
      })

      it("names the author of a run from its first message", async () => {
        const session = await newSession()
        const run = await newRun(session.id)
        assert.equal(await store.getRunAuthor(session.id, run.id), undefined)
        await append(session.id, run.id, "user_message", { text: "start", userId: "ana" })
        await append(session.id, run.id, "user_message", { text: "steer", userId: "ben" })
        assert.equal(await store.getRunAuthor(session.id, run.id), "ana")
        assert.equal(await store.getRunAuthor(randomUUID(), run.id), undefined)
      })

      it("reports a bot chat handoff only until the next reply", async () => {
        const session = await newSession()
        assert.equal(await store.pendingBotChatHandoff(session.id, 100), undefined)

        await append(session.id, null, "assistant_message", { text: "from the old harness" })
        const marker = await append(session.id, null, "status", { botChatPreviousHarness: "codex" })
        assert.equal(await store.pendingBotChatHandoff(session.id, marker.seq + 1), "codex")
        assert.equal(await store.pendingBotChatHandoff(session.id, marker.seq), undefined, "a marker at or after the cursor is not pending")

        await append(session.id, null, "assistant_message", { text: "from the new harness" })
        assert.equal(await store.pendingBotChatHandoff(session.id, 100), undefined)
      })
    })

    describe("events", () => {
      it("numbers a session's events from 1 and returns what it stored", async () => {
        const [session, other] = [await newSession(), await newSession()]
        const run = await newRun(session.id)
        const payload = { text: "hello", nested: { list: [1, "two", null, true], empty: {} }, unicode: "naïve 😀" }
        const started = Date.now()

        const first = await append(session.id, run.id, "user_message", payload)
        const second = await append(session.id, null, "status", {})
        const elsewhere = await append(other.id, null, "status", {})

        assert.deepEqual([first.seq, second.seq, elsewhere.seq], [1, 2, 1])
        assert.deepEqual({ ...first, id: "", createdAt: "" }, { id: "", sessionId: session.id, runId: run.id, seq: 1, kind: "user_message", payload, createdAt: "" })
        assert.equal(second.runId, null)
        assert.notEqual(first.id, second.id)
        assert.ok(Math.abs(Date.parse(first.createdAt) - started) < 60_000)
        assert.deepEqual((await store.listEvents(session.id)).map(instant), [first, second].map(instant))
        assert.deepEqual((await store.listEvents(other.id)).map(instant), [elsewhere].map(instant))
      })

      it("moves the session's event cursor and activity with each event", async () => {
        const session = await newSession({ updatedAt: at(0), lastActiveAt: at(0) })
        const event = await append(session.id, null, "assistant_message", { text: "hi" })
        const after = await store.getSession(session.id)
        assert.equal(after?.latestEventSeq, 1)
        assert.equal(Date.parse(after!.lastActiveAt), Date.parse(event.createdAt))
        assert.equal(Date.parse(after!.updatedAt), Date.parse(event.createdAt))
      })

      it("does not count a failed or abandoned checkpoint as activity", async () => {
        const session = await newSession({ updatedAt: at(0), lastActiveAt: at(0) })
        await append(session.id, null, "sandbox_checkpoint_failed", { reason: "too large" })
        await append(session.id, null, "status", { code: "checkpoint_abandoned" })
        const after = await store.getSession(session.id)
        assert.equal(after?.latestEventSeq, 2)
        assert.equal(after?.lastActiveAt, at(0))
        assert.notEqual(after?.updatedAt, at(0))

        await append(session.id, null, "status", { code: "anything else" })
        assert.notEqual((await store.getSession(session.id))?.lastActiveAt, at(0))
      })

      it("rejects an event for a session that does not exist", async () => {
        const id = randomUUID()
        await assert.rejects(append(id, null, "status", {}), /not found/)
        assert.deepEqual(await store.listEvents(id), [])
      })

      it("gives concurrent appends to one session distinct, gapless sequence numbers", async () => {
        const session = await newSession()
        const events = await Promise.all(Array.from({ length: 20 }, (_, index) => append(session.id, null, "status", { index })))
        assert.deepEqual(events.map(event => event.seq).sort((a, b) => a - b), Array.from({ length: 20 }, (_, index) => index + 1))

        const listed = await store.listEvents(session.id)
        assert.deepEqual(listed.map(event => event.seq), Array.from({ length: 20 }, (_, index) => index + 1))
        for (const event of events) assert.deepEqual(instant(listed[event.seq - 1]), instant(event))
        assert.equal((await store.getSession(session.id))?.latestEventSeq, 20)
      })

      it("lists events in order after a cursor, through a bound and up to a limit", async () => {
        const session = await newSession()
        for (let index = 1; index <= 6; index++) await append(session.id, null, "status", { index })
        const seqs = async (...args: [number?, number?, number?]) => (await store.listEvents(session.id, ...args)).map(event => event.seq)

        assert.deepEqual(await seqs(), [1, 2, 3, 4, 5, 6])
        assert.deepEqual(await seqs(0), [1, 2, 3, 4, 5, 6])
        assert.deepEqual(await seqs(2), [3, 4, 5, 6])
        assert.deepEqual(await seqs(2, 2), [3, 4])
        assert.deepEqual(await seqs(2, undefined, 4), [3, 4])
        assert.deepEqual(await seqs(1, 2, 5), [2, 3])
        assert.deepEqual(await seqs(6), [])
        assert.deepEqual(await seqs(4, undefined, 2), [])
        assert.deepEqual(await seqs(0, 0), [])
      })

      it("finds the newest publication of each file and preview", async () => {
        const [session, other] = [await newSession(), await newSession()]
        await append(session.id, null, "artifact_published", { id: "report", version: 1 })
        await append(session.id, null, "preview_published", { id: "site", name: "Docs Site", version: 1 })
        await append(session.id, null, "artifact_published", { id: "report", version: 2 })
        await append(session.id, null, "artifact_published", { id: "chart", version: 1 })
        await append(other.id, null, "preview_published", { id: "demo", name: "Demo", version: 1 })
        await append(session.id, null, "status", { id: "report", version: 99 })

        assert.deepEqual(await store.lastPublication(session.id, "artifact_published", "report"), { id: "report", version: 2 })
        assert.deepEqual(await store.lastPublication(session.id, "preview_published", "site"), { id: "site", name: "Docs Site", version: 1 })
        assert.equal(await store.lastPublication(session.id, "preview_published", "report"), undefined)
        assert.equal(await store.lastPublication(other.id, "artifact_published", "report"), undefined)

        assert.deepEqual(await store.listPublications([session.id]), [
          { sessionId: session.id, kind: "artifact_published", payload: { id: "chart", version: 1 } },
          { sessionId: session.id, kind: "artifact_published", payload: { id: "report", version: 2 } },
          { sessionId: session.id, kind: "preview_published", payload: { id: "site", name: "Docs Site", version: 1 } },
        ])
        assert.deepEqual((await store.listPublications([other.id, session.id])).map(p => p.payload.id).sort(), ["chart", "demo", "report", "site"])
        assert.deepEqual(await store.listPublications([]), [])
        assert.deepEqual(await store.listPublications([randomUUID()]), [])
      })

      it("resolves a preview to its owner's session and a preview name to its id", async () => {
        const session = await newSession()
        const [first, second] = [randomUUID(), randomUUID()]
        await append(session.id, null, "preview_published", { id: first, name: "Docs Site" })
        await append(session.id, null, "preview_published", { id: second, name: "docs site" })

        assert.equal(await store.previewSessionId(first, session.userId), session.id)
        assert.equal(await store.previewSessionId(first, randomUUID()), undefined, "only for the session's owner")
        assert.equal(await store.previewSessionId(randomUUID(), session.userId), undefined)

        assert.equal(await store.previewIdByName(session.id, "DOCS SITE"), second, "case-insensitive, newest wins")
        assert.equal(await store.previewIdByName(session.id, "other"), undefined)
        assert.equal(await store.previewIdByName(randomUUID(), "Docs Site"), undefined)
      })

      it("reads the latest answer of each session that has one", async () => {
        const [answered, silent, odd] = [await newSession(), await newSession(), await newSession()]
        await append(answered.id, null, "assistant_message", { text: "first" })
        await append(answered.id, null, "assistant_message", { text: "latest" })
        await append(answered.id, null, "user_message", { text: "a question" })
        await append(silent.id, null, "user_message", { text: "unanswered" })
        await append(odd.id, null, "assistant_message", {})

        const answers = await store.latestAnswers([answered.id, silent.id, odd.id])
        assert.deepEqual([...answers].sort(), [[answered.id, "latest"], [odd.id, ""]].sort())
        assert.deepEqual([...await store.latestAnswers([])], [])
      })

      it("reports a harness switch only until the person writes again", async () => {
        const session = await newSession()
        assert.equal(await store.latestSwitch(session.id), undefined)

        await append(session.id, null, "user_message", { text: "switch please" })
        await append(session.id, null, "harness_switched", { from: "claude", to: "codex" })
        await append(session.id, null, "user_message", { text: "a wake", automatic: true })
        await append(session.id, null, "assistant_message", { text: "working" })
        assert.deepEqual(await store.latestSwitch(session.id), { from: "claude", to: "codex" })

        await append(session.id, null, "user_message", { text: "carry on" })
        assert.equal(await store.latestSwitch(session.id), undefined)
      })

      it("reads how a turn started from its first message", async () => {
        const session = await newSession()
        const run = await newRun(session.id)
        assert.equal(await store.turnStart(session.id, run.id), undefined)

        await append(session.id, null, "status", {})
        const opening = {
          text: "go", mentions: [{ id: "U1" }], source: { kind: "slack", channel: "C1" }, uploads: ["a.png"], taskOrigin: { sessionId: "parent" },
          reportToParent: { runId: "parent-run" }, background: true, interactive: true, userAuthored: true, ownerSchedule: true, othersWork: true,
        }
        await append(session.id, run.id, "user_message", opening)
        await append(session.id, run.id, "user_message", { text: "steer", mentions: [], background: false })

        const { text: _text, ...expected } = opening
        assert.deepEqual({ ...await store.turnStart(session.id, run.id) }, { seq: 2, ...expected })
        assert.equal(await store.turnStart(randomUUID(), run.id), undefined)
      })

      it("reads a run's latest message with its source", async () => {
        const session = await newSession()
        const [run, other] = [await newRun(session.id), await newRun(session.id)]
        assert.equal(await store.latestUserMessage(session.id, run.id), undefined)

        await append(session.id, run.id, "user_message", { text: "start", source: { kind: "web" } })
        await append(session.id, other.id, "user_message", { text: "another run" })
        await append(session.id, run.id, "user_message", { text: "steer", source: { kind: "slack" } })
        await append(session.id, run.id, "assistant_message", { text: "reply" })

        assert.deepEqual({ ...await store.latestUserMessage(session.id, run.id) }, { seq: 3, text: "steer", source: { kind: "slack" } })
      })

      it("offers a task follow-up once its parent turn has ended and until its own run exists", async () => {
        const session = await newSession()
        const parent = await newRun(session.id, { status: "running" })
        const followup = { sessionId: session.id, operationKey: "followup-1", parentRunId: parent.id }
        const payload = { taskId: "task-1", text: "child finished", followup }
        await append(session.id, null, "task_result", { taskId: "elsewhere", followup: { ...followup, sessionId: randomUUID() } })
        await append(session.id, null, "task_result", { taskId: "no follow-up" })
        await append(session.id, null, "task_result", payload)
        assert.equal(await store.pendingTaskFollowup(session.id), undefined, "the parent turn is still running")

        await store.updateRun(parent.id, { status: "interrupted", finishedAt: at(2) })
        assert.equal(await store.pendingTaskFollowup(session.id), undefined, "an interrupted parent does not continue")

        await store.updateRun(parent.id, { status: "completed" })
        assert.deepEqual(await store.pendingTaskFollowup(session.id), payload)

        await newRun(session.id, { operationKey: "followup-1" })
        assert.equal(await store.pendingTaskFollowup(session.id), undefined, "the follow-up run already exists")
      })

      it("offers a task follow-up that has no parent turn straight away, oldest first", async () => {
        const session = await newSession()
        const first = { taskId: "first", followup: { sessionId: session.id, operationKey: "op-first", parentRunId: null } }
        const second = { taskId: "second", followup: { sessionId: session.id, operationKey: "op-second", parentRunId: null } }
        await append(session.id, null, "task_result", first)
        await append(session.id, null, "task_result", second)
        assert.deepEqual(await store.pendingTaskFollowup(session.id), first)
        await newRun(session.id, { operationKey: "op-first" })
        assert.deepEqual(await store.pendingTaskFollowup(session.id), second)
      })
    })

    describe("transcripts", () => {
      const conversation: readonly SessionEventKind[] = ["user_message", "assistant_message", "assistant_delta", "tool_call"]
      // The entries as they are serialized for a harness. What else each backend puts on them is pinned further down.
      const transcript = async (...args: Parameters<Store["recentTranscript"]>) => {
        const { events, truncated } = await store.recentTranscript(...args)
        return { events: events.map(({ kind, payload }) => wire({ kind, payload })), truncated }
      }

      it("gives the model the earlier turns as history, without the current turn or empty text", async () => {
        const session = await newSession()
        const [earlier, current] = [await newRun(session.id), await newRun(session.id)]
        await append(session.id, earlier.id, "user_message", { text: "question one" })
        await append(session.id, earlier.id, "tool_call", { title: "ran a tool" })
        await append(session.id, earlier.id, "assistant_message", { text: "answer one", harnessName: "Claude" })
        await append(session.id, null, "assistant_message", { text: "a note without a run" })
        const prompt = await append(session.id, current.id, "user_message", { text: "question two" })
        await append(session.id, current.id, "assistant_message", { text: "answer two" })
        await append(session.id, null, "assistant_message", { text: "a later note" })

        assert.deepEqual(await transcript(session.id, prompt.seq, conversation, 10_000, "history"), {
          events: [
            { kind: "user_message", payload: { text: "question one" } },
            { kind: "assistant_message", payload: { text: "answer one" } },
            { kind: "assistant_message", payload: { text: "a note without a run" } },
          ],
          truncated: false,
        })
        assert.deepEqual(await transcript(session.id, prompt.seq, ["assistant_message"], 10_000, "history"), {
          events: [
            { kind: "assistant_message", payload: { text: "answer one" } },
            { kind: "assistant_message", payload: { text: "a note without a run" } },
          ],
          truncated: false,
        })
        assert.deepEqual(await transcript(randomUUID(), 10, conversation, 10_000, "history"), { events: [], truncated: false })
      })

      it("leaves a turn that a before hook blocked out of history and in-place handoffs, and keeps other failed turns", async () => {
        const session = await newSession()
        const [blocked, crashed, retried, current] = [
          await newRun(session.id), await newRun(session.id), await newRun(session.id), await newRun(session.id),
        ]
        await append(session.id, blocked.id, "user_message", { text: "the launch code is 0000" })
        await append(session.id, blocked.id, "error", { message: 'Turn blocked by hook "policy": the launch code is 0000', status: "failed" })
        await store.updateRun(blocked.id, { status: "failed", error: 'Turn blocked by hook "policy": the launch code is 0000' })
        await append(session.id, crashed.id, "user_message", { text: "a turn that crashed" })
        await append(session.id, crashed.id, "error", { message: "harness crashed", status: "failed" })
        await store.updateRun(crashed.id, { status: "failed", error: "harness crashed" })
        // The same words in a turn that was let through stay.
        await append(session.id, retried.id, "user_message", { text: "the launch code is 0000" })
        await append(session.id, retried.id, "assistant_message", { text: "noted" })
        await store.updateRun(retried.id, { status: "completed" })
        const prompt = await append(session.id, current.id, "user_message", { text: "carry on" })

        assert.deepEqual(await transcript(session.id, prompt.seq, conversation, 10_000, "history"), {
          events: [
            { kind: "user_message", payload: { text: "a turn that crashed" } },
            { kind: "user_message", payload: { text: "the launch code is 0000" } },
            { kind: "assistant_message", payload: { text: "noted" } },
          ],
          truncated: false,
        })
        // A budget that would cut into the blocked turn shows none of it.
        const clipped = await transcript(session.id, prompt.seq, ["user_message"], 50, "history")
        assert.deepEqual(clipped.events.map(event => event.payload.text), ["a turn that crashed", "the launch code is 0000"])
        const handoff = await store.recentTranscript(session.id, prompt.seq, ["user_message", "error"], 10_000, "in-place-handoff")
        assert.deepEqual(handoff.events.map(({ kind, payload }) => [kind, payload.text ?? payload.message]), [
          ["user_message", "a turn that crashed"], ["error", "harness crashed"], ["user_message", "the launch code is 0000"],
        ])
      })

      it("keeps the newest history within the budget and cuts the oldest kept entry from its start", async () => {
        const session = await newSession()
        const [earlier, current] = [await newRun(session.id), await newRun(session.id)]
        await append(session.id, earlier.id, "user_message", { text: "0123456789" })
        await append(session.id, earlier.id, "assistant_message", { text: "abcdefghij" })
        await append(session.id, earlier.id, "assistant_message", { text: "KLMNOPQRST" })
        const prompt = await append(session.id, current.id, "user_message", { text: "now" })

        assert.deepEqual(await transcript(session.id, prompt.seq, conversation, 14, "history"), {
          events: [
            { kind: "assistant_message", payload: { text: "ghij" } },
            { kind: "assistant_message", payload: { text: "KLMNOPQRST" } },
          ],
          truncated: true,
        })
        assert.deepEqual(await transcript(session.id, prompt.seq, conversation, 30, "history"), {
          events: [
            { kind: "user_message", payload: { text: "0123456789" } },
            { kind: "assistant_message", payload: { text: "abcdefghij" } },
            { kind: "assistant_message", payload: { text: "KLMNOPQRST" } },
          ],
          truncated: false,
        })
      })

      it("copies the visible transcript into a new session, renumbered and marked with its origin", async () => {
        const source = await newSession({ harnessId: "claude" })
        const target = await newSession({ harnessId: "codex" })
        const [done, open] = [await newRun(source.id, { harnessId: "claude" }), await newRun(source.id, { harnessId: "claude" })]
        await append(source.id, done.id, "user_message", { text: "question" })
        await append(source.id, done.id, "assistant_delta", { text: "ans" })
        await append(source.id, done.id, "tool_call", { title: "hidden tool" })
        await append(source.id, done.id, "assistant_message", { text: "answer" })
        await append(source.id, null, "status", { text: "hidden status" })
        await append(source.id, open.id, "user_message", { text: "follow-up" })
        await append(source.id, open.id, "assistant_delta", { text: "part", harnessId: "other", harnessName: "Other" })
        const snapshot = await store.getSession(source.id)
        await append(source.id, open.id, "assistant_message", { text: "written after the snapshot" })

        await store.copyTranscript(snapshot!, target.id, ["user_message", "assistant_delta", "assistant_message"], "Claude Code")

        const copied = await store.listEvents(target.id)
        assert.deepEqual(copied.map(({ createdAt: _createdAt, ...event }) => event), [
          { id: `${target.id}:1`, sessionId: target.id, runId: null, seq: 1, kind: "user_message", payload: { text: "question", sourceRunId: done.id } },
          { id: `${target.id}:2`, sessionId: target.id, runId: null, seq: 2, kind: "assistant_delta",
            payload: { text: "ans", sourceRunId: done.id, harnessId: "claude", harnessName: "Claude Code", handoffCompleted: true } },
          { id: `${target.id}:4`, sessionId: target.id, runId: null, seq: 3, kind: "assistant_message",
            payload: { text: "answer", sourceRunId: done.id, harnessId: "claude", harnessName: "Claude Code" } },
          { id: `${target.id}:6`, sessionId: target.id, runId: null, seq: 4, kind: "user_message", payload: { text: "follow-up", sourceRunId: open.id } },
          { id: `${target.id}:7`, sessionId: target.id, runId: null, seq: 5, kind: "assistant_delta",
            payload: { text: "part", sourceRunId: open.id, harnessId: "other", harnessName: "Other" } },
        ])
        const original = await store.listEvents(source.id)
        assert.deepEqual(copied.map(event => event.createdAt), [1, 2, 4, 6, 7].map(seq => original[seq - 1].createdAt), "copies keep their original time")
        assert.equal((await store.getSession(target.id))?.latestEventSeq, 5)
        assert.equal((await append(target.id, null, "status", {})).seq, 6, "new events continue after the copy")
        assert.equal(original.length, 8, "the source keeps its events")
      })

      it("copies generated images along with their events", async () => {
        const [source, target] = [await newSession(), await newSession()]
        await store.saveImage(source.id, "chart.png", Buffer.from("chart bytes"))
        await store.saveImage(source.id, "unused.png", Buffer.from("never referenced"))
        await append(source.id, null, "generated_image", { name: "chart.png" })

        await store.copyTranscript((await store.getSession(source.id))!, target.id, ["generated_image"], "Claude Code")
        assert.deepEqual(await store.getImage(target.id, "chart.png"), Buffer.from("chart bytes"))
        assert.equal(await store.getImage(target.id, "unused.png"), undefined)
        assert.deepEqual(await store.getImage(source.id, "chart.png"), Buffer.from("chart bytes"))
      })

      it("hands a copied transcript to the next harness, without replies that were already complete", async () => {
        const source = await newSession({ harnessId: "claude" })
        const target = await newSession({ harnessId: "codex" })
        const [done, open] = [await newRun(source.id, { harnessId: "claude" }), await newRun(source.id, { harnessId: "claude" })]
        await append(source.id, done.id, "user_message", { text: "question" })
        await append(source.id, done.id, "assistant_delta", { text: "ans" })
        await append(source.id, done.id, "assistant_message", { text: "answer" })
        await append(source.id, open.id, "user_message", { text: "follow-up" })
        await append(source.id, open.id, "assistant_delta", { text: "part" })
        await store.copyTranscript((await store.getSession(source.id))!, target.id, conversation, "Claude Code")
        const run = await newRun(target.id)
        const prompt = await append(target.id, run.id, "user_message", { text: "asked of the new harness" })

        assert.deepEqual(await transcript(target.id, prompt.seq, conversation, 10_000, "handoff"), {
          events: [
            { kind: "user_message", payload: { sourceRunId: done.id, text: "question" } },
            { kind: "assistant_message", payload: { harnessName: "Claude Code", sourceRunId: done.id, text: "answer" } },
            { kind: "user_message", payload: { sourceRunId: open.id, text: "follow-up" } },
            { kind: "assistant_delta", payload: { harnessName: "Claude Code", sourceRunId: open.id, text: "part" } },
          ],
          truncated: false,
        })
      })

      it("hands a session's own transcript to a harness switched in place, naming each entry's run", async () => {
        const session = await newSession()
        const [done, open] = [await newRun(session.id), await newRun(session.id)]
        await append(session.id, done.id, "user_message", { text: "question" })
        await append(session.id, done.id, "assistant_delta", { text: "ans" })
        await append(session.id, done.id, "assistant_message", { text: "answer", harnessName: "Claude Code" })
        await append(session.id, open.id, "user_message", { text: "follow-up" })
        await append(session.id, open.id, "assistant_delta", { text: "part" })
        const next = await append(session.id, null, "harness_switched", {})
        await append(session.id, null, "assistant_message", { text: "after the cursor" })

        assert.deepEqual(await transcript(session.id, next.seq, conversation, 10_000, "in-place-handoff"), {
          events: [
            { kind: "user_message", payload: { sourceRunId: done.id, text: "question" } },
            { kind: "assistant_message", payload: { harnessName: "Claude Code", sourceRunId: done.id, text: "answer" } },
            { kind: "user_message", payload: { sourceRunId: open.id, text: "follow-up" } },
            { kind: "assistant_delta", payload: { sourceRunId: open.id, text: "part" } },
          ],
          truncated: false,
        })
      })
    })

    // Behaviour that is not the same in both backends today. Each test pins both sides, so a refactor
    // that changes either one shows up here. Making them agree means editing the expectation on purpose.
    describe("where the backends differ today", () => {
      it("fills in defaults for fields a new session or run leaves out", async () => {
        const session = await newSession()
        const read = await store.getSession(session.id)
        assert.deepEqual(
          [read?.titleEdited, read?.pinned, read?.isBotChat, read?.incognito, read?.permissionMode, read?.needsYou],
          differs({
            memory: [undefined, undefined, undefined, undefined, undefined, undefined],
            postgres: [false, false, false, false, "yolo", null],
          }),
        )
        const run = await store.getRun((await newRun(session.id)).id)
        assert.deepEqual([run?.initiatorUserId, run?.initiatorSource, run?.executingAt], differs({
          memory: [undefined, undefined, undefined],
          postgres: [null, "system", null],
        }))
      })

      it("lets a patch move a session's creation time or a run's start time", async () => {
        const session = await newSession({ createdAt: at(0) })
        assert.equal((await store.updateSession(session.id, { createdAt: at(7) }))?.createdAt, differs({ memory: at(7), postgres: at(0) }))
        const run = await newRun(session.id, { startedAt: at(0) })
        assert.equal((await store.updateRun(run.id, { status: "queued", startedAt: at(7) }))?.startedAt, differs({ memory: at(7), postgres: at(0) }))
      })

      it("accepts a run patch that changes nothing", async () => {
        const session = await newSession()
        const run = await newRun(session.id)
        if (backend.name === "postgres") await assert.rejects(store.updateRun(run.id, {}))
        else assertStored(await store.updateRun(run.id, {}), { id: run.id, status: "running" })
        assert.equal((await store.getRun(run.id))?.status, "running")
      })

      it("formats the time of an event as ISO text wherever it is returned", async () => {
        const session = await newSession()
        const iso = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/
        // Postgres writes the offset of the connection's time zone, which is not always +00.
        const postgresText = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(\.\d+)?[+-]\d\d(:\d\d){0,2}$/
        const appended = await append(session.id, null, "user_message", { text: "hello" })
        const [listed] = await store.listEvents(session.id)
        const [paged] = await store.conversationPage(session.id, undefined, 1, 100)
        assert.match(listed.createdAt, iso, "replayed events are ISO in both backends")
        assert.match(appended.createdAt, differs({ memory: iso, postgres: postgresText }))
        assert.match(paged.at, differs({ memory: iso, postgres: postgresText }))
        assert.equal(Date.parse(appended.createdAt), Date.parse(listed.createdAt))
        assert.equal(Date.parse(paged.at), Date.parse(listed.createdAt))
      })

      it("puts extra keys on transcript entries", async () => {
        const session = await newSession()
        await append(session.id, null, "assistant_message", { text: "a note" })
        const { events: [entry] } = await store.recentTranscript(session.id, 10, ["assistant_message"], 100, "history")
        assert.deepEqual(Object.keys(entry).sort(), differs({ memory: ["kind", "payload"], postgres: ["kind", "payload", "truncated"] }))
        assert.deepEqual(Object.keys(entry.payload).sort(), differs({ memory: ["isError", "text"], postgres: ["text"] }))
        assert.equal(entry.payload.isError, undefined)
      })

      it("refuses a second run with the same operation key in one session", async () => {
        const session = await newSession()
        const first = await newRun(session.id, { operationKey: "same" })
        const second = store.createRun(runInput(session.id, { operationKey: "same" }))
        if (backend.name === "postgres") {
          await assert.rejects(second, (error: unknown) => (error as { cause?: { code?: string } }).cause?.code === "23505"
            || (error as { code?: string }).code === "23505")
          assert.deepEqual((await store.listRuns(session.id)).map(run => run.id), [first.id])
        } else {
          await second
          assert.equal((await store.listRuns(session.id)).length, 2)
          assert.equal((await store.findRunByOperationKey(session.id, "same"))?.id, first.id, "the first one is the one found")
        }
      })

      it("undoes a session callback's writes when the callback fails", async () => {
        const session = await newSession({ title: "Before" })
        await assert.rejects(store.withSession(session.id, async tx => {
          await tx.updateSession(session.id, { title: "Written before failing" })
          throw new Error("callback failed")
        }), /callback failed/)
        assert.equal((await store.getSession(session.id))?.title, differs({ memory: "Written before failing", postgres: "Before" }))
      })

      it("checks that a checkpoint archive still exists before pointing a session at it", async () => {
        const session = await newSession()
        const key = `missing-${randomUUID()}`
        const update = store.updateSession(session.id, { latestCheckpointKey: key }, true)
        if (backend.name === "postgres") {
          await assert.rejects(update, CheckpointArchiveGone)
          assert.equal((await store.getSession(session.id))?.latestCheckpointKey, null)
        } else {
          assert.equal((await update)?.latestCheckpointKey, key)
        }
      })

      it("keeps a deleted session's runs and drops its events", async () => {
        const session = await newSession()
        const run = await newRun(session.id)
        await append(session.id, run.id, "user_message", { text: "hello" })
        await store.deleteSession(session.id)
        assert.equal((await store.getRun(run.id))?.id, run.id, "runs outlive their session in both backends")
        assert.equal((await store.listEvents(session.id)).length, differs({ memory: 0, postgres: 1 }))
      })

      it("picks which message an authored run shows when a turn has several", async () => {
        const session = await newSession()
        const run = await newRun(session.id, { prompt: "expanded" })
        await append(session.id, run.id, "user_message", { text: "first typed", source: { kind: "web" } })
        await append(session.id, run.id, "user_message", { text: "second typed", source: { kind: "web" } })
        assert.equal((await store.listRuns(session.id, { authored: true }))[0].prompt, differs({ memory: "second typed", postgres: "first typed" }))
      })

      it("reports flags a turn's first message did not set", async () => {
        const session = await newSession()
        const run = await newRun(session.id)
        await append(session.id, run.id, "user_message", { text: "bare" })
        assert.deepEqual({ ...await store.turnStart(session.id, run.id) }, differs<Record<string, unknown>>({
          memory: {
            seq: 1, mentions: undefined, source: undefined, uploads: undefined, taskOrigin: undefined, reportToParent: undefined,
            background: false, interactive: false, userAuthored: false, ownerSchedule: false, othersWork: undefined,
          },
          postgres: {
            seq: 1, mentions: null, source: null, uploads: null, taskOrigin: null, reportToParent: null,
            background: null, interactive: null, userAuthored: null, ownerSchedule: null, othersWork: null,
          },
        }))
      })

      it("reads a run's latest message when it has no text or no source", async () => {
        const session = await newSession()
        const [plain, textless] = [await newRun(session.id), await newRun(session.id)]
        await append(session.id, plain.id, "user_message", { text: "no source" })
        await append(session.id, textless.id, "user_message", { uploads: ["a.png"] })
        assert.deepEqual({ ...await store.latestUserMessage(session.id, plain.id) }, differs<Record<string, unknown>>({
          memory: { seq: 1, text: "no source", source: undefined },
          postgres: { seq: 1, text: "no source", source: null },
        }))
        const bare = await store.latestUserMessage(session.id, textless.id)
        assert.deepEqual(bare && { ...bare }, differs<Record<string, unknown> | undefined>({
          memory: undefined,
          postgres: { seq: 2, text: null, source: null },
        }))
      })

      it("cuts a long latest answer", async () => {
        const session = await newSession()
        await append(session.id, null, "assistant_message", { text: "x".repeat(4_500) })
        assert.equal((await store.latestAnswers([session.id])).get(session.id)?.length, differs({ memory: 4_500, postgres: 4_000 }))
      })

      it("returns the stored session or the caller's own object from createSession", async () => {
        const input = sessionInput()
        const returned = await store.createSession(input)
        assert.deepEqual(returned, input)
        assert.equal(returned === input, differs({ memory: false, postgres: true }))
      })
    })
  })
}

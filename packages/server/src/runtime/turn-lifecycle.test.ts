import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { it, type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import pg from "pg"
import type { RunnerStreamEvent, RunnerTurnRequest, SessionEvent } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore, PostgresStore, SessionNotFound, type SessionCommand } from "../db/store.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { DISABLED_HARNESSES_KEY } from "../harness-policy.js"
import { SessionBusy, SessionOrchestrator } from "./lifecycle.js"
import type { SandboxProvider } from "./opensandbox.js"

// Characterization of the turn lifecycle as SessionOrchestrator runs it today: which events it
// writes and what the run and session say at each step. Each behaviour is pinned for the three
// ways a deployment runs turns: in one process on the memory store, in one process on PostgreSQL,
// and durably (Temporal on), where a worker picks each queued turn up with recoverTurn.

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL
const modes = ["in memory", "on PostgreSQL", "durably"] as const
type Mode = typeof modes[number]
const owner = "lifecycle-owner"

async function eventually<T>(read: () => Promise<T | undefined | false | null>, what: string): Promise<T> {
  for (let retry = 0; retry < 2000; retry++) {
    const value = await read()
    if (value) return value
    await delay(5)
  }
  assert.fail(`Timed out waiting for ${what}`)
}

function deferred() {
  let resolve!: () => void
  let reject!: (error: Error) => void
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

type TurnRef = { id: string; sessionId: string }

async function fixture(t: TestContext, mode: Mode) {
  let store: MemoryStore | PostgresStore
  if (mode === "in memory") {
    store = new MemoryStore()
  } else {
    const database = `moyai_lifecycle_${randomUUID().replaceAll("-", "")}`
    const admin = new pg.Pool({ connectionString: databaseUrl })
    await admin.query(`CREATE DATABASE "${database}"`)
    const isolatedUrl = new URL(databaseUrl!)
    isolatedUrl.pathname = `/${database}`
    const isolated = store = new PostgresStore(isolatedUrl.toString())
    t.after(async () => {
      try { await isolated.close() } finally {
        try { await admin.query(`DROP DATABASE "${database}"`) } finally { await admin.end() }
      }
    })
  }
  await store.init()
  const durable = mode === "durably"
  const config = loadConfig({
    MOYAI_TEMPORAL_ENABLED: String(durable), MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_SESSION_SECRET: "lifecycle-test-session-secret-0123456789",
  })
  const hooks: {
    allocate?: () => Promise<void>
    respond?: (request: RunnerTurnRequest) => Response | undefined
  } = {}
  const allocations: string[] = []
  const sandboxes: SandboxProvider = {
    async allocate(id) {
      allocations.push(id)
      await hooks.allocate?.()
      return { sandboxId: `sandbox-${id}`, endpoint: "http://runner.test", fromWarmPool: true, profile: "portable" }
    },
    async release() {}, async close() {},
    async checkActivity() { return { activeTurns: 0, backgroundProcesses: 0, canRelease: true, writerEpoch: 1, sessionId: null } },
    status() { return { provider: "warm-endpoints", profile: "portable", warmAvailable: 1, boundActive: 0, totalCapacity: 1 } },
  }
  const sessions = new SessionOrchestrator(config, store, sandboxes, {
    async getUploadUrl() { return "file:///checkpoint" },
    async getDownloadUrl() { return "file:///checkpoint" },
  }, new LiteLLMGateway(config))

  // The fake runner. A submitted turn stays open until the test ends its stream.
  const open = new Map<string, { request: RunnerTurnRequest; end: (...events: RunnerStreamEvent[]) => void }>()
  const submitted: string[] = []
  const interrupts: string[] = []
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/interrupt")) {
      const runId = url.split("/").at(-2)!
      interrupts.push(runId)
      open.get(runId)?.end({ type: "interrupted" })
      return Response.json({ ok: true })
    }
    assert.equal(url, "http://runner.test/turns")
    const request = JSON.parse(String(init.body)) as RunnerTurnRequest
    submitted.push(request.runId)
    const canned = hooks.respond?.(request)
    if (canned) return canned
    const events = await new Promise<RunnerStreamEvent[]>(end => open.set(request.runId, { request, end: (...all) => end(all) }))
    return new Response(events.map(event => JSON.stringify(event) + "\n").join(""))
  })

  const command = (run: TurnRef): SessionCommand => ({ id: run.id, runId: run.id, sessionId: run.sessionId, kind: "turn" })
  const pickups = new Map<string, Promise<void>>()
  return {
    store, sessions, durable, hooks, allocations, submitted, interrupts, command,
    start: (sessionId: string, prompt: string, extra: { operationKey?: string } = {}) => sessions.startTurn({
      sessionId, userId: owner, prompt, interactive: true, initiator: { source: "web", userId: owner }, ...extra,
    }),
    /** With Temporal on, a worker activity picks the queued command up. The test stands in for that worker. */
    pickUp(run: TurnRef) {
      if (!durable) return
      const pickup = sessions.recoverTurn(command(run), new AbortController().signal)
      pickups.set(run.id, pickup)
      pickup.catch(() => {})
    },
    /** Whether a durable command is still waiting for a worker. Only PostgreSQL has a command queue. */
    async hasCommand(queued: SessionCommand) {
      assert.ok(store instanceof PostgresStore)
      return store.hasCommand(queued)
    },
    attempt: (run: TurnRef) => sessions.recoverTurn(command(run), new AbortController().signal),
    onRunner: (run: TurnRef) => eventually(async () => open.get(run.id), "the runner to receive the turn"),
    async finished(run: TurnRef) {
      await pickups.get(run.id)
      const done = await eventually(async () => {
        const current = await store.getRun(run.id)
        return current?.finishedAt ? current : undefined
      }, "the run to finish")
      // The run and its session are finished under the session lock. Wait behind it so both are settled.
      await store.withSession(run.sessionId, async () => {})
      return done
    },
    /** The session's event log as [turn number, kind, payload], numbering turns in the order given. */
    async log(sessionId: string, ...turns: TurnRef[]) {
      return (await store.listEvents(sessionId))
        .map(event => [turns.findIndex(turn => turn.id === event.runId) + 1, event.kind, event.payload] as const)
    },
    session: async (id: string) => (await store.getSession(id))!,
    run: async (turn: TurnRef) => (await store.getRun(turn.id))!,
  }
}

const sandboxAllocated = (sessionId: string) =>
  ({ sandboxId: `sandbox-${sessionId}`, fromWarmPool: true, profile: "portable", writerEpoch: 1 })

for (const mode of modes) {
  const test = (name: string, fn: (t: TestContext, f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) =>
    it(`${name} (${mode})`, { skip: mode !== "in memory" && !databaseUrl, timeout: 60_000 }, async t => fn(t, await fixture(t, mode)))
  /** The status event a durable worker writes when it picks a queued turn up. One-process turns write none. */
  const pickedUp = (turn: number) => mode === "durably" ? [[turn, "status", { status: "running" }]] : []

  test("a new session is saved idle, with no sandbox, no runs and no events", async (_t, f) => {
    const session = await f.sessions.createSession({ userId: owner, title: "  Fix the build  " })
    assert.match(session.id, /^sess-/)
    const { title, userId, status, blueprintId, sandboxId, sandboxEndpoint, writerEpoch, latestEventSeq, parentSessionId } = session
    assert.deepEqual({ title, userId, status, blueprintId, sandboxId, sandboxEndpoint, writerEpoch, latestEventSeq, parentSessionId }, {
      title: "Fix the build", userId: owner, status: "idle", blueprintId: "portable-default",
      sandboxId: null, sandboxEndpoint: null, writerEpoch: 0, latestEventSeq: 0, parentSessionId: null,
    })
    assert.equal(f.sessions.getHarness(session.harnessId).id, session.harnessId)
    const saved = await f.session(session.id)
    assert.deepEqual([saved.id, saved.title, saved.status, saved.harnessId, saved.modelId],
      [session.id, "Fix the build", "idle", session.harnessId, session.modelId])
    assert.deepEqual(await f.store.listEvents(session.id), [])
    assert.deepEqual(await f.store.listRuns(session.id), [])
    assert.deepEqual(f.allocations, [])
    assert.equal((await f.sessions.createSession({ userId: owner })).title, "New session")
  })

  test("creating a session with an unknown or disabled harness, or an unknown blueprint, saves nothing", async (_t, f) => {
    await assert.rejects(f.sessions.createSession({ userId: owner, harnessId: "no-such-harness", modelId: "m" }),
      { message: "Unknown harness 'no-such-harness'", statusCode: 400 })
    await assert.rejects(f.sessions.createSession({ userId: owner, blueprintId: "no-such-blueprint" }),
      { message: "Unknown blueprint 'no-such-blueprint'" })
    await f.store.putSetting(DISABLED_HARNESSES_KEY, { disabledHarnessIds: ["codex"] })
    await assert.rejects(f.sessions.createSession({ userId: owner, harnessId: "codex" }),
      { message: "The Codex harness is disabled by an administrator.", statusCode: 400 })
    assert.deepEqual(await f.store.listSessions(owner), [])
  })

  test("a turn takes its run queued → running → completed and its session idle → allocating → running → idle", async (_t, f) => {
    const session = await f.sessions.createSession({ userId: owner })
    const allocation = deferred()
    f.hooks.allocate = () => allocation.promise
    const started = await f.start(session.id, "hello")
    const turn = started.run

    // What the caller gets back: the queued run and the user's message, already saved.
    assert.equal(started.deduplicated, false)
    assert.match(turn.id, /^run-/)
    assert.deepEqual([turn.sessionId, turn.status, turn.prompt, turn.harnessId, turn.modelId, turn.initiatorUserId, turn.initiatorSource,
      turn.sandboxId, turn.error, turn.finishedAt],
    [session.id, "queued", "hello", session.harnessId, session.modelId, owner, "web", null, null, null])
    assert.deepEqual([started.event?.kind, started.event?.runId, started.event?.seq, started.event?.payload],
      ["user_message", turn.id, 1, { text: "hello", userId: owner }])
    if (f.durable) {
      // Nothing runs until a worker picks the command up.
      assert.equal(await f.hasCommand(f.command(turn)), true)
      assert.equal((await f.run(turn)).status, "queued")
      assert.equal((await f.session(session.id)).status, "idle")
      assert.deepEqual(await f.log(session.id, turn), [[1, "user_message", { text: "hello", userId: owner }]])
      assert.deepEqual(f.allocations, [])
      f.pickUp(turn)
    }

    // Waiting for a sandbox.
    await eventually(async () => f.allocations.length === 1 && (await f.session(session.id)).status === "allocating", "the allocation to start")
    assert.deepEqual(f.allocations, [session.id])
    assert.equal((await f.run(turn)).status, "running")
    assert.equal((await f.session(session.id)).sandboxId, null)
    assert.deepEqual(await f.log(session.id, turn), [[1, "user_message", { text: "hello", userId: owner }], ...pickedUp(1)])
    assert.deepEqual(f.submitted, [])

    // Bound and submitted to the runner.
    allocation.resolve()
    const onRunner = await f.onRunner(turn)
    assert.deepEqual([onRunner.request.runId, onRunner.request.sessionId, onRunner.request.writerEpoch], [turn.id, session.id, 1])
    assert.ok(onRunner.request.prompt.includes("hello"))
    const bound = await f.session(session.id)
    assert.deepEqual([bound.status, bound.sandboxId, bound.sandboxEndpoint, bound.writerEpoch],
      ["running", `sandbox-${session.id}`, "http://runner.test", 1])
    const running = await f.run(turn)
    assert.deepEqual([running.status, running.sandboxId, running.writerEpoch, running.finishedAt], ["running", bound.sandboxId, 1, null])
    assert.ok(running.executingAt)
    assert.deepEqual(await f.log(session.id, turn), [
      [1, "user_message", { text: "hello", userId: owner }],
      ...pickedUp(1),
      [1, "sandbox_allocated", sandboxAllocated(session.id)],
    ])

    // The runner streams a reply and completes.
    onRunner.end({ type: "delta", text: "Hi" }, { type: "delta", text: " there" },
      { type: "complete", text: "Hi there", usage: { inputTokens: 3, outputTokens: 2 } })
    const done = await f.finished(turn)
    assert.deepEqual([done.status, done.error], ["completed", null])
    assert.ok(done.finishedAt && done.finishedAt >= done.startedAt)
    const idle = await f.session(session.id)
    // The sandbox stays bound for the next turn.
    assert.deepEqual([idle.status, idle.sandboxId, idle.sandboxEndpoint, idle.writerEpoch],
      ["idle", `sandbox-${session.id}`, "http://runner.test", 1])
    assert.deepEqual(await f.log(session.id, turn), [
      [1, "user_message", { text: "hello", userId: owner }],
      ...pickedUp(1),
      [1, "sandbox_allocated", sandboxAllocated(session.id)],
      [1, "assistant_delta", { text: "Hi" }],
      [1, "assistant_delta", { text: " there" }],
      [1, "assistant_message", { text: "Hi there", usage: { inputTokens: 3, outputTokens: 2 } }],
    ])
    assert.deepEqual(f.submitted, [turn.id])
    if (f.durable) assert.equal(await f.hasCommand(f.command(turn)), false)
  })

  test("the next turn reuses the bound sandbox and writes no second allocation event", async (_t, f) => {
    const session = await f.sessions.createSession({ userId: owner })
    const first = (await f.start(session.id, "one")).run
    f.pickUp(first)
    ;(await f.onRunner(first)).end({ type: "complete", text: "1" })
    await f.finished(first)
    const second = (await f.start(session.id, "two")).run
    assert.deepEqual([second.status, second.sandboxId, second.writerEpoch], ["queued", `sandbox-${session.id}`, 1])
    f.pickUp(second)
    const onRunner = await f.onRunner(second)
    assert.equal((await f.session(session.id)).status, "running")
    onRunner.end({ type: "complete", text: "2" })
    assert.equal((await f.finished(second)).status, "completed")
    assert.deepEqual(f.allocations, [session.id])
    assert.deepEqual(await f.log(session.id, first, second), [
      [1, "user_message", { text: "one", userId: owner }],
      ...pickedUp(1),
      [1, "sandbox_allocated", sandboxAllocated(session.id)],
      [1, "assistant_message", { text: "1" }],
      [2, "user_message", { text: "two", userId: owner }],
      ...pickedUp(2),
      [2, "assistant_message", { text: "2" }],
    ])
    const idle = await f.session(session.id)
    assert.deepEqual([idle.status, idle.writerEpoch], ["idle", 1])
  })

  test("starting a turn again with the same operation key returns the first run and writes nothing", async (_t, f) => {
    const session = await f.sessions.createSession({ userId: owner })
    const first = await f.start(session.id, "once", { operationKey: "same-request" })
    f.pickUp(first.run)
    const onRunner = await f.onRunner(first.run)
    // Even while the turn is running, and even where a different second turn would be refused.
    const whileRunning = await f.start(session.id, "once", { operationKey: "same-request" })
    assert.deepEqual([whileRunning.run.id, whileRunning.deduplicated, whileRunning.event], [first.run.id, true, undefined])
    onRunner.end({ type: "complete", text: "done" })
    await f.finished(first.run)
    const afterwards = await f.start(session.id, "once", { operationKey: "same-request" })
    assert.deepEqual([afterwards.run.id, afterwards.run.status, afterwards.deduplicated, afterwards.event],
      [first.run.id, "completed", true, undefined])
    assert.equal((await f.store.listRuns(session.id)).length, 1)
    assert.deepEqual((await f.log(session.id, first.run)).map(([, kind]) => kind).filter(kind => kind === "user_message"), ["user_message"])
    assert.deepEqual(f.submitted, [first.run.id])
  })

  if (mode === "durably") {
    test("a second turn queues behind the running one and runs after it", async (_t, f) => {
      assert.equal(f.sessions.queuesFollowUps, true)
      const session = await f.sessions.createSession({ userId: owner })
      const first = (await f.start(session.id, "one")).run
      f.pickUp(first)
      const firstOnRunner = await f.onRunner(first)

      const queued = await f.start(session.id, "two")
      const second = queued.run
      assert.deepEqual([queued.deduplicated, second.status, queued.event?.kind, queued.event?.payload],
        [false, "queued", "user_message", { text: "two", userId: owner }])
      assert.notEqual(second.id, first.id)
      assert.equal(await f.hasCommand(f.command(second)), true)
      // Queueing changes neither the running turn nor the session.
      assert.equal((await f.run(first)).status, "running")
      assert.equal((await f.session(session.id)).status, "running")
      assert.deepEqual(f.submitted, [first.id])

      firstOnRunner.end({ type: "complete", text: "1" })
      assert.equal((await f.finished(first)).status, "completed")
      // Until a worker picks the queued turn up, the session reads idle and the run stays queued.
      assert.equal((await f.session(session.id)).status, "idle")
      assert.deepEqual([(await f.run(second)).status, (await f.run(second)).finishedAt], ["queued", null])
      assert.equal(await f.hasCommand(f.command(second)), true)
      assert.deepEqual(f.submitted, [first.id])

      f.pickUp(second)
      const secondOnRunner = await f.onRunner(second)
      assert.equal((await f.run(second)).status, "running")
      assert.equal((await f.session(session.id)).status, "running")
      secondOnRunner.end({ type: "complete", text: "2" })
      assert.equal((await f.finished(second)).status, "completed")
      assert.equal((await f.session(session.id)).status, "idle")
      // The queued message sits in the log where it was sent, before the first reply.
      assert.deepEqual(await f.log(session.id, first, second), [
        [1, "user_message", { text: "one", userId: owner }],
        [1, "status", { status: "running" }],
        [1, "sandbox_allocated", sandboxAllocated(session.id)],
        [2, "user_message", { text: "two", userId: owner }],
        [1, "assistant_message", { text: "1" }],
        [2, "status", { status: "running" }],
        [2, "assistant_message", { text: "2" }],
      ])
      assert.deepEqual(f.submitted, [first.id, second.id])
      assert.deepEqual(f.allocations, [session.id])
    })

    test("stopping a turn no worker has picked up finishes it interrupted without touching the session", async (_t, f) => {
      const session = await f.sessions.createSession({ userId: owner })
      const turn = (await f.start(session.id, "never runs")).run
      assert.equal(await f.sessions.interruptSession(session.id), true)
      const stopped = await f.run(turn)
      assert.deepEqual([stopped.status, stopped.error], ["interrupted", null])
      assert.ok(stopped.finishedAt)
      assert.equal((await f.session(session.id)).status, "idle")
      assert.deepEqual(await f.log(session.id, turn), [
        [1, "user_message", { text: "never runs", userId: owner }],
        [1, "status", { message: "Run interrupted by user", status: "interrupted" }],
      ])
      assert.equal(await f.hasCommand(f.command(turn)), false)
      // A late pickup of the finished turn does nothing.
      await f.attempt(turn)
      assert.deepEqual([f.allocations, f.submitted], [[], []])
      assert.equal(await f.sessions.interruptSession(session.id), false)
    })

    for (const timedOut of [true, false]) {
      test(`a turn whose activity ${timedOut ? "timed out" : "was cancelled"} before submission finishes ${timedOut ? "failed" : "interrupted"}`, async (_t, f) => {
        const session = await f.sessions.createSession({ userId: owner })
        const turn = (await f.start(session.id, "lost")).run
        await f.sessions.failInterruptedTurn(f.command(turn), timedOut)
        const message = timedOut
          ? "The turn activity timed out. Review the workspace and any external actions before retrying."
          : "The turn activity was cancelled. Review the workspace and any external actions before retrying."
        const ended = await f.run(turn)
        assert.deepEqual([ended.status, ended.error], timedOut ? ["failed", message] : ["interrupted", null])
        assert.ok(ended.finishedAt)
        const after = await f.session(session.id)
        assert.deepEqual([after.status, after.workspaceRestartNotice ?? null], [timedOut ? "failed" : "idle", null])
        assert.deepEqual(await f.log(session.id, turn), [
          [1, "user_message", { text: "lost", userId: owner }],
          [1, timedOut ? "error" : "status", { message, status: timedOut ? "failed" : "interrupted" }],
        ])
        assert.equal(await f.hasCommand(f.command(turn)), false)
        assert.deepEqual([f.allocations, f.submitted], [[], []])
      })
    }

    test("a sandbox allocation failure is retried by later pickups and fails the turn on the fourth", async (_t, f) => {
      const session = await f.sessions.createSession({ userId: owner })
      const turn = (await f.start(session.id, "hello")).run
      f.hooks.allocate = async () => { throw new Error("no capacity") }
      for (let pickup = 1; pickup <= 3; pickup++) {
        await assert.rejects(f.attempt(turn), { message: "no capacity" })
        const waiting = await f.run(turn)
        assert.deepEqual([waiting.status, waiting.finishedAt], ["running", null])
        assert.equal((await f.session(session.id)).status, "allocating")
        assert.equal(await f.hasCommand(f.command(turn)), true)
      }
      await f.attempt(turn)
      const failed = await f.run(turn)
      assert.deepEqual([failed.status, failed.error], ["failed", "no capacity"])
      assert.equal((await f.session(session.id)).status, "failed")
      // The turn is marked running once, on its first pickup.
      assert.deepEqual(await f.log(session.id, turn), [
        [1, "user_message", { text: "hello", userId: owner }],
        [1, "status", { status: "running" }],
        [1, "error", { message: "no capacity", status: "failed" }],
      ])
      assert.equal(f.allocations.length, 4)
      assert.deepEqual(f.submitted, [])
      assert.equal(await f.hasCommand(f.command(turn)), false)
    })
  } else {
    test("a second turn is refused as busy while one is running, and nothing is saved for it", async (_t, f) => {
      assert.equal(f.sessions.queuesFollowUps, false)
      const session = await f.sessions.createSession({ userId: owner })
      const first = (await f.start(session.id, "one")).run
      const onRunner = await f.onRunner(first)
      await assert.rejects(f.start(session.id, "two"), error => {
        assert.ok(error instanceof SessionBusy)
        assert.equal(error.statusCode, 409)
        assert.equal(error.message, "This session is busy. Check its progress or pending approvals in Moyai.")
        return true
      })
      assert.deepEqual((await f.store.listRuns(session.id)).map(run => run.id), [first.id])
      assert.deepEqual(await f.log(session.id, first), [
        [1, "user_message", { text: "one", userId: owner }],
        [1, "sandbox_allocated", sandboxAllocated(session.id)],
      ])
      assert.equal((await f.session(session.id)).status, "running")
      onRunner.end({ type: "complete", text: "1" })
      await f.finished(first)
      // Once the first turn has finished the session takes the next one.
      const second = (await f.start(session.id, "two")).run
      ;(await f.onRunner(second)).end({ type: "complete", text: "2" })
      assert.equal((await f.finished(second)).status, "completed")
    })

    test("a sandbox allocation failure fails the turn before anything reaches the runner", async (_t, f) => {
      const session = await f.sessions.createSession({ userId: owner })
      f.hooks.allocate = async () => { throw new Error("no capacity") }
      const turn = (await f.start(session.id, "hello")).run
      const failed = await f.finished(turn)
      assert.deepEqual([failed.status, failed.error, failed.sandboxId], ["failed", "no capacity", null])
      const after = await f.session(session.id)
      assert.deepEqual([after.status, after.sandboxId, after.workspaceRestartNotice ?? null], ["failed", null, null])
      assert.deepEqual(await f.log(session.id, turn), [
        [1, "user_message", { text: "hello", userId: owner }],
        [1, "error", { message: "no capacity", status: "failed" }],
      ])
      assert.deepEqual(f.submitted, [])
    })
  }

  test("a runner error fails the run and the session, and the next turn still runs", async (_t, f) => {
    const session = await f.sessions.createSession({ userId: owner })
    const first = (await f.start(session.id, "one")).run
    f.pickUp(first)
    ;(await f.onRunner(first)).end({ type: "delta", text: "partial" }, { type: "error", message: "model exploded" })
    const failed = await f.finished(first)
    assert.deepEqual([failed.status, failed.error], ["failed", "model exploded"])
    assert.ok(failed.finishedAt)
    const broken = await f.session(session.id)
    assert.deepEqual([broken.status, broken.sandboxId], ["failed", `sandbox-${session.id}`])
    // The next turn's agent is told the previous one died.
    assert.match(broken.workspaceRestartNotice ?? "", /previous turn stopped before it finished/i)
    assert.ok(broken.workspaceRestartNotice?.includes("model exploded"))
    if (f.durable) assert.equal(await f.hasCommand(f.command(first)), false)

    const second = (await f.start(session.id, "two")).run
    f.pickUp(second)
    const onRunner = await f.onRunner(second)
    assert.equal((await f.session(session.id)).status, "running")
    onRunner.end({ type: "complete", text: "recovered" })
    assert.equal((await f.finished(second)).status, "completed")
    const recovered = await f.session(session.id)
    assert.deepEqual([recovered.status, recovered.workspaceRestartNotice ?? null], ["idle", null])
    assert.deepEqual(await f.log(session.id, first, second), [
      [1, "user_message", { text: "one", userId: owner }],
      ...pickedUp(1),
      [1, "sandbox_allocated", sandboxAllocated(session.id)],
      [1, "assistant_delta", { text: "partial" }],
      [1, "error", { message: "model exploded", status: "failed", submitted: true }],
      [2, "user_message", { text: "two", userId: owner }],
      ...pickedUp(2),
      [2, "assistant_message", { text: "recovered" }],
    ])
    assert.deepEqual(f.allocations, [session.id])
  })

  test("a runner that refuses the turn over HTTP fails it with the runner's status and body", async (_t, f) => {
    const session = await f.sessions.createSession({ userId: owner })
    f.hooks.respond = () => new Response("runner is broken", { status: 500 })
    const turn = (await f.start(session.id, "hello")).run
    if (f.durable) {
      // A durable worker cannot tell whether the runner took the prompt: the pickup ends as a lost runner
      // and the workflow then fails the turn through failDisconnectedTurn.
      const workerId = await f.attempt(turn).then(() => assert.fail("expected a lost runner"), error => {
        assert.equal(error.name, "Error")
        assert.equal(typeof error.workerId, "string")
        return error.workerId as string
      })
      assert.deepEqual([(await f.run(turn)).status, (await f.run(turn)).finishedAt], ["running", null])
      await f.sessions.failDisconnectedTurn(f.command(turn), workerId)
    }
    const failed = await f.finished(turn)
    const message = f.durable
      ? "Runner result unavailable. Review the workspace and any external actions before retrying."
      : "Runner error (500): runner is broken"
    assert.deepEqual([failed.status, failed.error], ["failed", message])
    assert.equal((await f.session(session.id)).status, "failed")
    assert.deepEqual(await f.log(session.id, turn), [
      [1, "user_message", { text: "hello", userId: owner }],
      ...pickedUp(1),
      [1, "sandbox_allocated", sandboxAllocated(session.id)],
      [1, "error", { message, status: "failed", submitted: true }],
    ])
    assert.deepEqual(f.submitted, [turn.id])
  })

  test("stopping a running turn finishes it interrupted and leaves the session idle", async (_t, f) => {
    const session = await f.sessions.createSession({ userId: owner })
    const turn = (await f.start(session.id, "long task")).run
    f.pickUp(turn)
    const onRunner = await f.onRunner(turn)
    assert.equal(await f.sessions.interruptSession(session.id), true)
    if (f.durable) {
      // Stop is queued as a command for the workflow to deliver. Until then the turn keeps running.
      assert.equal(await f.hasCommand({ id: `interrupt-${turn.id}`, kind: "interrupt", sessionId: session.id, runId: turn.id }), true)
      assert.equal((await f.run(turn)).status, "running")
      assert.deepEqual(f.interrupts, [])
      onRunner.end({ type: "interrupted" })
    } else {
      // In one process Stop goes straight to the runner, whose stream then ends the turn.
      assert.deepEqual(f.interrupts, [turn.id])
    }
    const stopped = await f.finished(turn)
    assert.deepEqual([stopped.status, stopped.error], ["interrupted", null])
    assert.ok(stopped.finishedAt)
    const after = await f.session(session.id)
    assert.deepEqual([after.status, after.sandboxId, after.workspaceRestartNotice ?? null], ["idle", `sandbox-${session.id}`, null])
    assert.deepEqual(await f.log(session.id, turn), [
      [1, "user_message", { text: "long task", userId: owner }],
      ...pickedUp(1),
      [1, "sandbox_allocated", sandboxAllocated(session.id)],
      [1, "status", { message: "Run interrupted by user", status: "interrupted", submitted: true }],
    ])
    // With nothing running there is nothing to stop.
    assert.equal(await f.sessions.interruptSession(session.id), false)
    assert.equal(await f.sessions.interruptSession("sess-missing"), false)
  })

  test("a turn for a missing session or a disabled harness is rejected before a run or message is saved", async (_t, f) => {
    await assert.rejects(f.start("sess-missing", "hello"), error => error instanceof SessionNotFound)
    const session = await f.sessions.createSession({ userId: owner })
    await f.store.putSetting(DISABLED_HARNESSES_KEY, { disabledHarnessIds: [session.harnessId] })
    await assert.rejects(f.start(session.id, "hello"),
      { message: "The Claude Code harness is disabled by an administrator.", statusCode: 400 })
    assert.deepEqual(await f.store.listRuns(session.id), [])
    assert.deepEqual(await f.store.listEvents(session.id), [])
    assert.equal((await f.session(session.id)).status, "idle")
    assert.deepEqual([f.allocations, f.submitted], [[], []])
  })

  test("a turn that holds a personal secret records the reply as it streams", async (_t, f) => {
    await f.sessions.credentials.personalSecrets.change(owner, "API_KEY", "made-up-personal-value")
    const session = await f.sessions.createSession({ userId: owner })
    const turn = (await f.start(session.id, "hello")).run
    f.pickUp(turn)
    const onRunner = await f.onRunner(turn)
    assert.deepEqual(onRunner.request.personalSecrets, { API_KEY: "made-up-personal-value" })
    // The runner sends these deltas already redacted across their boundaries.
    onRunner.end({ type: "delta", text: "Hi" }, { type: "thought_delta", text: "thinking" }, { type: "delta", text: " there" },
      { type: "complete", text: "Hi there" })
    await f.finished(turn)
    const kinds = (await f.store.listEvents(session.id)).filter(event => event.runId === turn.id).map(event => [event.kind, event.payload.text])
    assert.deepEqual(kinds.filter(([kind]) => String(kind).startsWith("assistant_") || kind === "thought_delta"), [
      ["assistant_delta", "Hi"], ["assistant_delta", " there"], ["assistant_message", "Hi there"],
    ])
  })

  test("a viewer watching the session receives every lifecycle event once, in order, with the run already finished at the last", async (t, f) => {
    const session = await f.sessions.createSession({ userId: owner })
    const seen: SessionEvent[] = []
    const statusAtTerminal: Array<Promise<string | undefined>> = []
    t.after(f.sessions.watchEvents(session.id, 0, event => {
      seen.push(event)
      if (event.kind === "assistant_message") statusAtTerminal.push(f.store.getRun(event.runId!).then(run => run?.status))
    }, error => assert.fail(String(error))))
    const turn = (await f.start(session.id, "hello")).run
    f.pickUp(turn)
    ;(await f.onRunner(turn)).end({ type: "delta", text: "Hi" }, { type: "complete", text: "Hi" })
    await f.finished(turn)
    await eventually(async () => seen.some(event => event.kind === "assistant_message"), "the viewer to see the reply")
    assert.deepEqual(seen.map(event => [event.seq, event.kind]), [
      [1, "user_message"],
      ...(f.durable ? [[2, "status"]] : []),
      [f.durable ? 3 : 2, "sandbox_allocated"],
      [f.durable ? 4 : 3, "assistant_delta"],
      [f.durable ? 5 : 4, "assistant_message"],
    ])
    assert.deepEqual(await Promise.all(statusAtTerminal), ["completed"])
    assert.deepEqual(seen, await f.store.listEvents(session.id))
  })
}

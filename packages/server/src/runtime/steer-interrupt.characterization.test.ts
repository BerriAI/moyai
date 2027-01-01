// Characterization tests written before the core/durable refactor (#2114).
// They pin what steering a running turn, stopping a session, sending a queued
// turn now and switching harness write to the session log, and the status the
// run ends in. They go through the orchestrator's public methods only.
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test, type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { RunSchema, SessionSchema, type Run, type Session, type SessionEvent } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore, PostgresStore, type Store } from "../db/store.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { SecretBox } from "../workspace/messages.js"
import { SessionBusy, SessionOrchestrator } from "./lifecycle.js"
import { createSandboxProvider } from "./opensandbox.js"
import { createCheckpointStorage } from "./storage.js"
import { steer, type Direction } from "./steering.js"

const endpoint = "https://runner.example.test"
const owner = "owner"
const slack = { kind: "slack", channel: "C1", linkId: "link", senderId: "U1" }

type RunnerRequest = { url: string; method?: string; headers: Record<string, string>; body?: Record<string, unknown> }
type RunnerReply = () => Response | Promise<Response>

const shape = (events: SessionEvent[]) => events.map(({ kind, runId, payload }) => ({ kind, runId, payload }))
const terminal = (message: string, status: string) => ({ message, status, submitted: true })

async function eventually<T>(read: () => Promise<T | undefined | null | false>, what: string): Promise<T> {
  for (let attempt = 0; attempt < 400; attempt++) {
    const value = await read()
    if (value) return value
    await delay(5)
  }
  assert.fail(`Timed out waiting for ${what}`)
}

/** A real orchestrator on the in-memory store. The runner is a scripted fetch that holds each turn open. */
async function memoryFixture(t: TestContext) {
  const config = loadConfig({
    MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_TEMPORAL_ENABLED: "false", MOYAI_SESSION_SECRET: randomUUID(),
  })
  const store = new MemoryStore()
  const sandboxes = createSandboxProvider(config)
  t.after(() => sandboxes.close())
  t.mock.method(sandboxes, "allocate", async () => ({ endpoint, sandboxId: "sandbox", fromWarmPool: false, profile: "portable" }))
  const requests: RunnerRequest[] = []
  const streams = new Map<string, (event: object) => void>()
  const replies: { steer: RunnerReply; interrupt: RunnerReply } = {
    steer: () => Response.json({ outcome: "injected" }),
    interrupt: () => Response.json({ ok: true }),
  }
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit = {}) => {
    const body = typeof init.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined
    if (new URL(url).origin === endpoint) requests.push({ url, method: init.method, headers: { ...(init.headers as Record<string, string>) }, body })
    if (url.endsWith("/activity")) return Response.json({ canRelease: true })
    if (url.endsWith("/steer")) return replies.steer()
    if (url.endsWith("/interrupt")) return replies.interrupt()
    if (url === `${endpoint}/turns`) {
      return new Promise<Response>(resolve => streams.set(String(body!.runId), event => resolve(new Response(JSON.stringify(event) + "\n"))))
    }
    return Response.json({ ok: true })
  })
  const sessions = new SessionOrchestrator(config, store, sandboxes, createCheckpointStorage(config), new LiteLLMGateway(config))
  const session = await sessions.createSession({ userId: owner, harnessId: "codex" })

  /** Starts a turn and waits until the runner holds it open. `source` makes it a workspace (Slack) turn. */
  async function start(prompt: string, source?: Record<string, string>) {
    const { run } = await sessions.startTurn({
      sessionId: session.id, userId: owner, prompt, ...(source && { message: { text: prompt, source } }),
      initiator: { source: source ? "slack" : "web", userId: owner },
    })
    await eventually(async () => streams.has(run.id), "the runner to receive the turn")
    // Read it back: it is now running and bound to the sandbox's writer epoch.
    const running = (await store.getRun(run.id))!
    assert.equal(running.status, "running")
    return running
  }
  async function end(run: Run, event: object) {
    streams.get(run.id)!(event)
    return eventually(async () => {
      const current = await store.getRun(run.id)
      return current?.finishedAt ? current : undefined
    }, "the run to finish")
  }
  const to = (path: string) => requests.filter(request => request.url.endsWith(path))
  const events = () => store.listEvents(session.id)
  return { config, store, sessions, session, requests, replies, start, end, to, events }
}

// --- steering a running turn ---

test("a workspace correction is posted to the active run's steer endpoint with a steering key and recorded as one steered message", async t => {
  const { store, sessions, session, start, end, to, events } = await memoryFixture(t)
  const run = await start("begin", slack)
  const seen: SessionEvent[] = []
  t.after(sessions.watchEvents(session.id, 0, event => { seen.push(event) }, () => {}))
  const before = (await events()).length

  assert.equal(await sessions.steerTurn({
    sessionId: session.id, userId: owner, teamId: null, operationKey: "correction", initiatorUserId: owner,
    message: { text: "use the other branch", source: slack }, prompt: "U1 said: use the other branch",
  }), "injected")

  const [post, ...extra] = to("/steer")
  assert.deepEqual(extra, [])
  assert.equal(post.url, `${endpoint}/turns/${run.id}/steer`)
  assert.equal(post.method, "POST")
  assert.equal(post.headers["content-type"], "application/json")
  assert.ok(post.headers["x-moyai-steering"], "the runner authenticates steering with a per-run key")
  assert.deepEqual(post.body, {
    operationKey: "correction", sessionId: session.id, writerEpoch: run.writerEpoch, text: "U1 said: use the other branch",
  })

  // Only the authored text is stored in the clear; the accepted prompt is sealed with the event.
  const [steered, ...others] = (await events()).slice(before)
  assert.deepEqual(others, [])
  assert.equal(steered.kind, "user_message")
  assert.equal(steered.runId, run.id)
  const { steered: sealed, ...visible } = steered.payload
  assert.deepEqual(visible, { text: "use the other branch", source: slack, userId: owner })
  assert.equal(typeof sealed, "string")
  assert.doesNotMatch(JSON.stringify(steered), /U1 said/)
  // Viewers of the session are told about the accepted correction.
  await eventually(async () => seen.some(event => event.seq === steered.seq), "watchers to receive the steered message")

  // Steering does not end or replace the run: it still finishes through its own stream.
  assert.equal((await store.getRun(run.id))?.status, "running")
  assert.equal((await store.listRuns(session.id)).length, 1)
  assert.equal((await end(run, { type: "complete", text: "done" })).status, "completed")
  assert.equal((await store.getSession(session.id))?.status, "idle")
})

test("a correction the runner does not accept writes no event and leaves the run running", async t => {
  const { store, sessions, session, replies, start, end, to, events } = await memoryFixture(t)
  const run = await start("begin", slack)
  const before = shape(await events())
  const direction = (operationKey: string): Direction => ({
    sessionId: session.id, userId: owner, teamId: null, operationKey, initiatorUserId: owner,
    message: { text: "correction", source: slack }, prompt: "correction",
  })
  for (const [reply, outcome] of [
    [() => new Response(null, { status: 404 }), "pending"],
    [() => new Response(null, { status: 403 }), "pending"],
    [() => Response.json({ outcome: "promptRequired" }), "pending"],
    [() => Response.json({ outcome: "pending" }), "pending"],
    [() => new Response(null, { status: 500 }), "uncertain"],
  ] as const) {
    replies.steer = reply
    assert.equal(await sessions.steerTurn(direction(`rejected-${to("/steer").length}`)), outcome)
    assert.deepEqual(shape(await events()), before)
    assert.equal((await store.getRun(run.id))?.status, "running")
  }
  assert.equal(to("/steer").length, 5)
  assert.equal((await end(run, { type: "complete", text: "done" })).status, "completed")
})

/** A running workspace turn in the store, steered through `steer` with a connection that must not be needed. */
async function gateFixture(change?: (store: Store, session: Session, run: Run) => Promise<unknown>, initiatorSource = "slack") {
  const store = new MemoryStore()
  const box = new SecretBox(randomUUID())
  const now = new Date().toISOString()
  const session = await store.createSession(SessionSchema.parse({
    id: "session", userId: owner, title: "Session", harnessId: "codex", modelId: "test", blueprintId: "test",
    sandboxId: "sandbox", sandboxEndpoint: endpoint, writerEpoch: 2, status: "running",
    createdAt: now, updatedAt: now, lastActiveAt: now,
  }))
  const run = await store.createRun(RunSchema.parse({
    ...session, sessionId: session.id, id: "run", operationKey: "original", prompt: "before", startedAt: now,
    initiatorUserId: owner, initiatorSource,
  }))
  await store.appendEvent(session.id, run.id, "user_message", { text: run.prompt, source: slack })
  await change?.(store, session, run)
  const input: Direction = {
    initiatorUserId: owner, sessionId: session.id, userId: owner, teamId: null, operationKey: "correction",
    prompt: "updated request", message: { text: "correction", source: slack },
  }
  const send = (over: Partial<Direction> = {}) => steer(store, box, { ...input, ...over }, async () => ({ endpoint }), () => {})
  return { store, session, send }
}

test("steering is refused before the runner is contacted when the session, run or sender does not qualify", async t => {
  const posts = t.mock.method(globalThis, "fetch", async () => Response.json({ outcome: "injected" }))
  const finished = (store: Store, _session: Session, run: Run) =>
    store.updateRun(run.id, { status: "completed", finishedAt: new Date().toISOString() })
  const cases: [string, string, Parameters<typeof gateFixture>[0], Partial<Direction>?, string?][] = [
    ["an unknown session", "uncertain", undefined, { sessionId: "missing" }],
    ["a sender from another team", "uncertain", undefined, { teamId: "other-team" }],
    ["a web follow-up from another team", "pending", undefined, { teamId: "other-team", webFollowup: true }],
    ["an archived session", "uncertain", (store, session) => store.updateSession(session.id, { status: "archived" })],
    ["an automation's session", "uncertain", (store, session) => store.updateSession(session.id, { automationId: "automation" })],
    ["no active run while a sandbox is allocating", "pending", async (store, session, run) => {
      await finished(store, session, run)
      await store.updateSession(session.id, { status: "allocating" })
    }],
    ["no active run on an idle session", "promptRequired", async (store, session, run) => {
      await finished(store, session, run)
      await store.updateSession(session.id, { status: "idle" })
    }],
    ["a sender who did not start the run", "promptRequired", undefined, { initiatorUserId: "teammate" }],
    ["a sender without an identity", "promptRequired", undefined, { initiatorUserId: null }],
    ["a run started by delegation", "promptRequired", undefined, undefined, "delegation"],
    ["a run waiting for approval", "pending", (store, _session, run) => store.updateRun(run.id, { status: "waiting_approval" })],
    ["a different run than the one expected", "pending", undefined, { expectedRunId: "another-run" }],
    ["a session whose sandbox is gone", "pending", (store, session) => store.updateSession(session.id, { sandboxId: null, sandboxEndpoint: null })],
  ]
  for (const [name, outcome, change, over, initiatorSource] of cases) {
    const { store, session, send } = await gateFixture(change, initiatorSource)
    assert.equal(await send(over), outcome, name)
    assert.deepEqual((await store.listEvents(session.id)).map(event => event.payload.text), ["before"], name)
  }
  assert.equal(posts.mock.callCount(), 0)
})

test("a web follow-up on a running web turn is injected once, reported with the active run and handed to onQueued", async t => {
  const { store, sessions, session, start, end, to, events } = await memoryFixture(t)
  const run = await start("begin")
  const before = (await events()).length
  const queued: [string, number][] = []
  const followUp = {
    sessionId: session.id, userId: owner, teamId: null, operationKey: "reply", prompt: "web follow-up", userAuthored: true,
    onQueued: async (_store: Store, runId: string, cursor: number) => { queued.push([runId, cursor]) },
  }

  const first = await sessions.steerWebTurn(followUp)
  assert.equal(first?.outcome, "injected")
  assert.equal(first?.activeRun.id, run.id)
  const [post] = to("/steer")
  assert.equal(post.url, `${endpoint}/turns/${run.id}/steer`)
  assert.ok(post.headers["x-moyai-steering"])
  assert.deepEqual(post.body, { operationKey: "reply", sessionId: session.id, writerEpoch: run.writerEpoch, text: "web follow-up" })

  const [steered, ...others] = (await events()).slice(before)
  assert.deepEqual(others, [])
  const { steered: sealed, ...visible } = steered.payload
  assert.deepEqual({ kind: steered.kind, runId: steered.runId, visible }, {
    kind: "user_message", runId: run.id, visible: { text: "web follow-up", userId: owner },
  })
  assert.equal(typeof sealed, "string")
  assert.deepEqual(queued, [[run.id, steered.seq]])

  // A retry of the same operation is answered from the record: no second post, event or callback.
  assert.equal((await sessions.steerWebTurn(followUp))?.outcome, "injected")
  assert.equal(to("/steer").length, 1)
  assert.equal((await events()).length, before + 1)
  assert.equal(queued.length, 1)

  assert.equal((await store.listRuns(session.id)).length, 1)
  assert.equal((await end(run, { type: "complete", text: "done" })).status, "completed")
})

test("a web follow-up is left for the queue when there is no running turn to steer or it is not the expected one", async t => {
  const { store, sessions, session, start, end, to, events } = await memoryFixture(t)
  const followUp = { sessionId: session.id, userId: owner, teamId: null, operationKey: "reply", prompt: "web follow-up" }
  assert.equal(await sessions.steerWebTurn(followUp), undefined, "idle session")
  const run = await start("begin")
  const before = shape(await events())
  assert.equal(await sessions.steerWebTurn({ ...followUp, expectedRunId: "another-run" }), undefined, "another run is active")
  await store.updateRun(run.id, { status: "waiting_approval" })
  assert.equal(await sessions.steerWebTurn(followUp), undefined, "the run is waiting for approval")
  await store.updateRun(run.id, { status: "running" })
  assert.equal(to("/steer").length, 0)
  assert.deepEqual(shape(await events()), before)
  assert.equal((await end(run, { type: "complete", text: "done" })).status, "completed")
})

// --- stopping a session ---

test("Stop returns false and contacts no runner when there is no session, no sandbox or no active turn", async t => {
  const { sessions, session, requests, start, end, events } = await memoryFixture(t)
  assert.equal(await sessions.interruptSession("missing"), false)
  assert.equal(await sessions.interruptSession(session.id), false, "a session that never ran has no sandbox")
  await end(await start("begin"), { type: "complete", text: "done" })
  const before = shape(await events())
  assert.equal(await sessions.interruptSession(session.id), false, "an idle session has nothing to stop")
  assert.deepEqual(requests.filter(request => request.url.endsWith("/interrupt")), [])
  assert.deepEqual(shape(await events()), before)
})

test("Stop asks the runner to interrupt the running turn, which ends interrupted with one terminal status event", async t => {
  const { store, sessions, session, start, end, to, events } = await memoryFixture(t)
  const run = await start("begin")
  const before = shape(await events())

  assert.equal(await sessions.interruptSession(session.id), true)
  const [post, ...extra] = to("/interrupt")
  assert.deepEqual(extra, [])
  assert.equal(post.url, `${endpoint}/turns/${run.id}/interrupt`)
  assert.equal(post.method, "POST")
  // The request only asks. The run is finished by the runner's own terminal event.
  assert.equal((await store.getRun(run.id))?.status, "running")
  assert.deepEqual(shape(await events()), before)

  const stopped = await end(run, { type: "interrupted" })
  assert.equal(stopped.status, "interrupted")
  assert.equal(stopped.error, null)
  assert.deepEqual(shape(await events()).slice(before.length), [
    { kind: "status", runId: run.id, payload: terminal("Run interrupted by user", "interrupted") },
  ])
  const after = await store.getSession(session.id)
  assert.equal(after?.status, "idle")
  assert.equal(after?.sandboxId, "sandbox", "the workspace stays bound for the next turn")
  assert.equal(await sessions.interruptSession(session.id), false, "nothing is left to stop")
})

test("Stop reports false when the runner declines or fails, and the turn can still complete", async t => {
  const { store, sessions, session, replies, start, end, to, events } = await memoryFixture(t)
  const run = await start("begin")
  const before = shape(await events())
  replies.interrupt = () => Response.json({ ok: false })
  assert.equal(await sessions.interruptSession(session.id), false)
  replies.interrupt = () => Response.json({ error: "unavailable" }, { status: 503 })
  assert.equal(await sessions.interruptSession(session.id), false)
  assert.equal(to("/interrupt").length, 2)
  assert.equal((await store.getRun(run.id))?.status, "running")
  assert.deepEqual(shape(await events()), before)

  assert.equal((await end(run, { type: "complete", text: "done" })).status, "completed")
  const written = shape(await events()).slice(before.length)
  assert.ok(written.some(event => event.kind === "assistant_message" && event.payload.text === "done"))
  assert.ok(!written.some(event => event.payload.status === "interrupted"))
})

// --- sending a queued turn now ---

test("Send now does nothing without durable execution", async t => {
  const { store, sessions, session, requests, start, end, events } = await memoryFixture(t)
  const run = await start("begin")
  const before = shape(await events())
  assert.equal(await sessions.sendQueuedTurnNow(session.id, run.id, "queued-run"), false)
  assert.deepEqual(requests.filter(request => request.url.endsWith("/interrupt")), [])
  assert.deepEqual(shape(await events()), before)
  assert.equal((await store.getRun(run.id))?.status, "running")
  await end(run, { type: "complete", text: "done" })
})

// --- switching harness ---

test("switching harness forks a linked session, copies the transcript and records the switch on both sessions", async t => {
  const { store, sessions, session, start, end, events } = await memoryFixture(t)
  const run = await start("begin", slack)
  await sessions.steerTurn({
    sessionId: session.id, userId: owner, teamId: null, operationKey: "correction", initiatorUserId: owner,
    message: { text: "use the other branch", source: slack }, prompt: "U1 said: use the other branch",
  })
  await end(run, { type: "interrupted" })
  const before = shape(await events())

  const linked = await sessions.switchHarness({ sessionId: session.id, userId: owner, harnessId: "claude-code" })

  assert.notEqual(linked.id, session.id)
  const source = (await store.getSession(session.id))!
  assert.deepEqual({
    harnessId: linked.harnessId, linkedFromSessionId: linked.linkedFromSessionId, userId: linked.userId, status: linked.status,
    modelId: linked.modelId, blueprintId: linked.blueprintId, permissionMode: linked.permissionMode,
    sandboxId: linked.sandboxId, nativeSessionId: linked.nativeSessionId, title: linked.title,
  }, {
    harnessId: "claude-code", linkedFromSessionId: session.id, userId: owner, status: "idle",
    modelId: source.modelId, blueprintId: source.blueprintId, permissionMode: source.permissionMode,
    sandboxId: null, nativeSessionId: null, title: `${source.title} (claude-code)`,
  })
  // The source workspace is checkpointed and released, and the fork starts from that checkpoint.
  assert.equal(source.harnessId, "codex")
  assert.equal(source.status, "paused")
  assert.equal(source.sandboxId, null)
  assert.ok(source.latestCheckpointKey)
  assert.equal(linked.latestCheckpointKey, source.latestCheckpointKey)

  assert.deepEqual(shape(await events()).slice(before.length), [
    { kind: "harness_switched", runId: null, payload: { linkedSessionId: linked.id, targetHarnessId: "claude-code" } },
    { kind: "sandbox_checkpointed", runId: null, payload: { checkpointKey: source.latestCheckpointKey } },
    { kind: "sandbox_released", runId: null, payload: { sandboxId: "sandbox" } },
  ])
  // The fork holds the conversation (tagged with the run it came from, not owned by it) and then the switch notice.
  const copied = shape(await store.listEvents(linked.id))
  assert.deepEqual(copied.map(event => [event.kind, event.runId, event.payload.text ?? event.payload.message]), [
    ["user_message", null, "begin"],
    ["user_message", null, "use the other branch"],
    ["status", null, "Run interrupted by user"],
    ["status", null, "Switched harness from Codex to Claude Code"],
  ])
  assert.deepEqual(copied.slice(0, 3).map(event => event.payload.sourceRunId), [run.id, run.id, run.id])
  assert.deepEqual(copied.at(-1)!.payload, { message: "Switched harness from Codex to Claude Code" })
  // Runs stay with the source session and keep their status.
  assert.deepEqual((await store.listRuns(session.id)).map(r => [r.id, r.status]), [[run.id, "interrupted"]])
  assert.deepEqual(await store.listRuns(linked.id), [])
})

test("repeating a harness switch returns the same linked session, and a different target is refused", async t => {
  const { store, sessions, session, start, end, events } = await memoryFixture(t)
  await end(await start("begin"), { type: "complete", text: "done" })
  const linked = await sessions.switchHarness({ sessionId: session.id, userId: owner, harnessId: "claude-code" })
  const after = shape(await events())
  const copied = shape(await store.listEvents(linked.id))

  const again = await sessions.switchHarness({ sessionId: session.id, userId: owner, harnessId: "claude-code" })
  assert.equal(again.id, linked.id)
  await assert.rejects(
    sessions.switchHarness({ sessionId: session.id, userId: owner, harnessId: "opencode" }),
    (error: Error & { statusCode?: number }) => error.statusCode === 409 && /already switched harnesses/.test(error.message),
  )
  assert.deepEqual(shape(await events()), after)
  assert.deepEqual(shape(await store.listEvents(linked.id)), copied)
  assert.equal((await store.listSessions(owner)).length, 2)
})

test("switching harness is refused while the session is busy or when it does not exist, and nothing is written", async t => {
  const { store, sessions, session, start, end, events } = await memoryFixture(t)
  const switching = () => sessions.switchHarness({ sessionId: session.id, userId: owner, harnessId: "claude-code" })
  const busy = (error: unknown) => error instanceof SessionBusy && error.statusCode === 409
  const run = await start("begin")
  const before = shape(await events())
  await assert.rejects(switching(), busy, "running")
  await end(run, { type: "complete", text: "done" })
  const idle = shape(await events())
  for (const status of ["allocating", "waiting_approval", "checkpointing"] as const) {
    await store.updateSession(session.id, { status })
    await assert.rejects(switching(), busy, status)
  }
  await store.updateSession(session.id, { status: "idle" })
  await assert.rejects(sessions.switchHarness({ sessionId: "missing", userId: owner, harnessId: "claude-code" }), /Session missing not found/)

  assert.deepEqual(shape(await events()).slice(0, before.length), before)
  assert.deepEqual(shape(await events()), idle)
  assert.deepEqual((await store.listSessions(owner)).map(s => s.id), [session.id])
  assert.equal((await store.getSession(session.id))?.harnessId, "codex")
})

test("an in-place harness switch keeps the session and its workspace and records only a status event", async t => {
  const { store, sessions, session, start, end, events } = await memoryFixture(t)
  await end(await start("begin"), { type: "complete", text: "done" })
  await store.updateSession(session.id, { nativeSessionId: "codex-native" })
  const before = shape(await events())

  const switched = await sessions.switchHarness({ sessionId: session.id, userId: owner, harnessId: "claude-code", inPlace: true })

  assert.equal(switched.id, session.id)
  assert.deepEqual({
    harnessId: switched.harnessId, status: switched.status, sandboxId: switched.sandboxId,
    nativeSessionId: switched.nativeSessionId, linkedFromSessionId: switched.linkedFromSessionId,
  }, { harnessId: "claude-code", status: "idle", sandboxId: "sandbox", nativeSessionId: null, linkedFromSessionId: null })
  assert.deepEqual(shape(await events()).slice(before.length), [{
    kind: "status", runId: null,
    payload: { message: "Switched harness from Codex to Claude Code", botChatPreviousHarness: "codex" },
  }])
  assert.deepEqual((await store.listSessions(owner)).map(s => s.id), [session.id])
})

// --- durable execution (Postgres) ---

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL

/** Durable orchestrator on Postgres. Nothing consumes the command queue, so the test delivers commands itself. */
async function durableFixture(t: TestContext) {
  const config = loadConfig({
    DATABASE_URL: databaseUrl, MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_TEMPORAL_ENABLED: "true", MOYAI_SESSION_SECRET: randomUUID(),
  })
  const store = new PostgresStore(databaseUrl!)
  const sandboxes = createSandboxProvider(config)
  const created: string[] = []
  t.after(async () => {
    try {
      for (const id of created) await store.deleteSession(id)
    } finally {
      await Promise.all([store.close(), sandboxes.close()])
    }
  })
  await store.init()
  const sessions = new SessionOrchestrator(config, store, sandboxes, createCheckpointStorage(config), new LiteLLMGateway(config))
  async function create() {
    const session = await sessions.createSession({ userId: owner, harnessId: "codex" })
    created.push(session.id)
    const params = { sessionId: session.id, userId: owner, teamId: null, interactive: true,
      initiator: { source: "web" as const, userId: owner } }
    return { session, params }
  }
  /** A session whose first turn is running on a bound sandbox, as a worker would leave it. */
  async function running() {
    const { session, params } = await create()
    const { run } = await sessions.startTurn({ ...params, prompt: "active" })
    await store.updateRun(run.id, { status: "running", sandboxId: "sandbox" })
    await store.updateSession(session.id, { sandboxId: "sandbox", sandboxEndpoint: endpoint, status: "running" })
    return { session, params, run }
  }
  const interruptReplies: object[] = []
  const posts = t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.endsWith("/interrupt")) return Response.json(interruptReplies.shift() ?? { ok: true })
    return Response.json({ ok: true })
  })
  const interrupts = () => posts.mock.calls.map(call => String(call.arguments[0])).filter(url => url.endsWith("/interrupt"))
  const command = (session: Session, run: Run) =>
    ({ id: `interrupt-${run.id}`, kind: "interrupt", sessionId: session.id, runId: run.id }) as const
  return { store, sessions, create, running, interruptReplies, interrupts, command }
}

test("durable Stop enqueues an interrupt command and leaves the running turn untouched until it is delivered", { skip: !databaseUrl }, async t => {
  const { store, sessions, running, interrupts, command } = await durableFixture(t)
  const { session, run } = await running()
  const before = shape(await store.listEvents(session.id))

  assert.equal(await sessions.interruptSession(session.id), true)
  assert.equal(await sessions.interruptSession(session.id), true, "a repeated Stop is accepted")

  assert.equal(await store.hasCommand(command(session, run)), true)
  assert.deepEqual(interrupts(), [], "the runner is only contacted when the command is delivered")
  const current = await store.getRun(run.id)
  assert.equal(current?.status, "running")
  assert.equal(current?.finishedAt, null)
  assert.deepEqual(shape(await store.listEvents(session.id)), before)
})

test("a delivered interrupt the runner cannot hand to a live turn ends the run interrupted and keeps the queue", { skip: !databaseUrl }, async t => {
  const { store, sessions, running, interruptReplies, interrupts, command } = await durableFixture(t)
  const { session, params, run } = await running()
  const { run: queued } = await sessions.startTurn({ ...params, prompt: "queued" })
  const before = shape(await store.listEvents(session.id))
  assert.equal(await sessions.sendQueuedTurnNow(session.id, run.id, queued.id), true)
  assert.deepEqual(shape(await store.listEvents(session.id)), before, "Send now itself writes no event")

  interruptReplies.push({ ok: false })
  assert.equal(await sessions.deliverControl(command(session, run)), true)

  assert.deepEqual(interrupts(), [`${endpoint}/turns/${run.id}/interrupt`])
  const stopped = await store.getRun(run.id)
  assert.equal(stopped?.status, "interrupted")
  assert.ok(stopped?.finishedAt)
  // No worker submitted this turn to a runner, so the event carries no `submitted` mark.
  assert.deepEqual(shape(await store.listEvents(session.id)).slice(before.length), [
    { kind: "status", runId: run.id, payload: { message: "Run interrupted by user", status: "interrupted" } },
  ])
  // The queued turn is neither dropped nor finished by the interrupt: it is next in line.
  assert.equal((await store.getRun(queued.id))?.status, "queued")
  assert.equal((await store.getRun(queued.id))?.finishedAt, null)
  assert.equal((await store.openTurn(session.id))?.run.id, queued.id)
  // A redelivery of the same command is acknowledged without contacting the runner again.
  assert.equal(await sessions.deliverControl(command(session, run)), true)
  assert.equal(interrupts().length, 1)
})

test("a delivered interrupt leaves the run to its own stream when the runner accepts it, and completes it when the runner already finished", { skip: !databaseUrl }, async t => {
  const { store, sessions, running, interruptReplies, command } = await durableFixture(t)
  const accepted = await running()
  const before = shape(await store.listEvents(accepted.session.id))
  assert.equal(await sessions.interruptSession(accepted.session.id), true)
  interruptReplies.push({ ok: true })
  assert.equal(await sessions.deliverControl(command(accepted.session, accepted.run)), undefined)
  assert.equal((await store.getRun(accepted.run.id))?.status, "running")
  assert.deepEqual(shape(await store.listEvents(accepted.session.id)), before)

  const finished = await running()
  const start = (await store.listEvents(finished.session.id)).length
  assert.equal(await sessions.interruptSession(finished.session.id), true)
  interruptReplies.push({ ok: false, result: { type: "complete", text: "Finished before the stop arrived" } })
  assert.equal(await sessions.deliverControl(command(finished.session, finished.run)), true)
  assert.equal((await store.getRun(finished.run.id))?.status, "completed")
  const written = shape(await store.listEvents(finished.session.id)).slice(start)
  assert.ok(written.some(event => event.kind === "assistant_message" && event.payload.text === "Finished before the stop arrived"))
  assert.ok(!written.some(event => event.payload.status === "interrupted"))
})

test("durable Stop finishes a turn that is still queued as interrupted without an interrupt command", { skip: !databaseUrl }, async t => {
  const { store, sessions, create, interrupts, command } = await durableFixture(t)
  const { session, params } = await create()
  assert.equal(await sessions.interruptSession(session.id), false, "no open turn")
  const { run } = await sessions.startTurn({ ...params, prompt: "never started" })
  assert.equal((await store.getRun(run.id))?.status, "queued")
  const before = shape(await store.listEvents(session.id))

  assert.equal(await sessions.interruptSession(session.id), true)

  const stopped = await store.getRun(run.id)
  assert.equal(stopped?.status, "interrupted")
  assert.ok(stopped?.finishedAt)
  assert.equal(await store.hasCommand(command(session, run)), false)
  assert.deepEqual(interrupts(), [])
  assert.deepEqual(shape(await store.listEvents(session.id)).slice(before.length), [
    { kind: "status", runId: run.id, payload: { message: "Run interrupted by user", status: "interrupted" } },
  ])
  assert.ok(!await store.openTurn(session.id))
  assert.equal(await sessions.interruptSession(session.id), false, "nothing is left to stop")
})

test("Send now ignores a request that names the same run twice or an active run from another session", { skip: !databaseUrl }, async t => {
  const { store, sessions, running, command } = await durableFixture(t)
  const here = await running()
  const elsewhere = await running()
  const { run: queued } = await sessions.startTurn({ ...here.params, prompt: "queued" })
  assert.equal(await sessions.sendQueuedTurnNow(here.session.id, here.run.id, here.run.id), false)
  assert.equal(await sessions.sendQueuedTurnNow(here.session.id, elsewhere.run.id, queued.id), false)
  assert.equal(await sessions.sendQueuedTurnNow(here.session.id, "missing-run", queued.id), false)
  for (const { session, run } of [here, elsewhere]) assert.equal(await store.hasCommand(command(session, run)), false)
  assert.equal((await store.getRun(here.run.id))?.status, "running")
  assert.equal((await store.getRun(queued.id))?.status, "queued")
})

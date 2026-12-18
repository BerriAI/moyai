import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { createServer } from "node:http"
import { it } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import Fastify from "fastify"
import { loadConfig } from "../config.js"
import { MemoryStore, PostgresStore, type Store } from "../db/store.js"
import { GitHubAccessError } from "../github.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { SignInRequired } from "../gateway/login.js"
import { AutomationScheduler, registerAutomationRoutes } from "../routes/automations.js"
import { SessionOrchestrator } from "./lifecycle.js"
import { WarmEndpointPoolProvider } from "./opensandbox.js"
import { createCheckpointStorage } from "./storage.js"
import { SessionWakes } from "./session-wakes.js"

const database = process.env.MOYAI_TEST_DATABASE_URL

function fixture(store: Store, endpoint?: string, gateway?: LiteLLMGateway) {
  const config = loadConfig({
    MOYAI_TEMPORAL_ENABLED: String(store instanceof PostgresStore),
    MOYAI_CHECKPOINT_STORAGE: "local",
  })
  return new SessionOrchestrator(config, store, new WarmEndpointPoolProvider(endpoint ? [endpoint] : []),
    createCheckpointStorage(config), gateway ?? new LiteLLMGateway(config))
}

async function setup(store: Store, sessions = fixture(store), userId: string = randomUUID()) {
  const session = await sessions.createSession({ userId })
  const run = await store.createRun({
    id: randomUUID(), sessionId: session.id, operationKey: randomUUID(), status: "running",
    prompt: "Check this every morning", harnessId: session.harnessId, modelId: session.modelId,
    sandboxId: null, writerEpoch: 1, traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
  })
  return { sessions, session, run }
}

it("pauses a recurring wake after consecutive re-sign-in failures and tells its owner", async t => {
  const runner = createServer((_req, res) => res.writeHead(200).end())
  await new Promise<void>(resolve => runner.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise<void>(resolve => runner.close(() => resolve())))
  const address = runner.address()
  assert.ok(address && typeof address === "object")
  const store = new MemoryStore()
  const gateway = new LiteLLMGateway(loadConfig({ LITELLM_API_BASE: "http://127.0.0.1:1" }))
  let failure: Error = new SignInRequired("Sign in with your organization identity provider again.")
  const access = t.mock.method(gateway, "runnerAccess", async () => { throw failure })
  const { sessions, session, run } = await setup(store, fixture(store, `http://127.0.0.1:${address.port}`, gateway), "user-dev")
  const now = new Date("2026-12-18T04:15:00Z")
  const wake = await sessions.wakes.schedule(session, run, "Check status", { cron: "15 */2 * * *" }, now)
  await store.updateRun(run.id, { finishedAt: now.toISOString(), status: "completed" })
  const delivery = (tick: number) => new Date(now.getTime() + tick * 2 * 60 * 60_000)
  async function fire(tick: number, at = delivery(tick)) {
    await sessions.wakes.tick(at)
    for (let attempt = 0; await store.hasUnfinishedRun(session.id); attempt++) {
      assert.ok(attempt < 500, "Scheduled turn did not finish")
      await delay(10)
    }
    assert.equal(access.mock.callCount(), tick)
  }
  await fire(1)
  failure = new Error("Gateway temporarily unavailable")
  await fire(2)
  failure = new SignInRequired("Sign in with your organization identity provider again.")
  await fire(3)
  await fire(4)
  assert.equal((await store.sessionWakes({ sessionId: session.id }))[0].dueAt, delivery(5).toISOString())
  await fire(5)
  assert.equal((await store.sessionWakes({ sessionId: session.id }))[0].dueAt, null)
  const notices = (await store.listEvents(session.id)).filter(event => event.kind === "error" &&
    String(event.payload.message).includes("Scheduled task paused"))
  assert.equal(notices.length, 1)
  assert.match(String(notices[0].payload.message), /sign in.*resume/i)
  await sessions.wakes.tick(delivery(6))
  assert.equal(access.mock.callCount(), 5)

  const app = Fastify()
  t.after(() => app.close())
  registerAutomationRoutes(app, loadConfig({ MOYAI_AUTH_MODE: "dev" }), store, new AutomationScheduler(store, sessions))
  const list = () => app.inject({ method: "GET", url: "/api/automations" })
  assert.equal((await list()).json().sessionWakes[0].pausedForSignIn, true)
  t.mock.timers.enable({ apis: ["Date"], now: delivery(6) })
  const resumed = await app.inject({ method: "POST", url: `/api/automations/wakes/${wake.id}/resume` })
  assert.equal(resumed.statusCode, 200)
  const { dueAt } = resumed.json()
  assert.equal((await list()).json().sessionWakes[0].pausedForSignIn, undefined)
  assert.equal(dueAt, delivery(7).toISOString())
  await fire(6, new Date(dueAt))
  assert.notEqual((await store.sessionWakes({ sessionId: session.id }))[0].dueAt, null)
})

it("resumes a paused wake when scheduled again with the same prompt and cron", async () => {
  const store = new MemoryStore()
  const { sessions: { wakes }, session, run } = await setup(store)
  const schedule = { cron: "0 9 * * *", timezone: "America/Los_Angeles" }
  const prompt = "Check status"
  const initial = await wakes.schedule(session, run, prompt, schedule, new Date("2027-03-12T15:00:00Z"))
  const [wake] = await store.sessionWakes({ sessionId: session.id })
  await store.saveWake({ ...wake, dueAt: null, pausedForSignIn: true, consecutiveSignInFailures: 3 })

  const rescheduled = await wakes.schedule(session, run, prompt, schedule, new Date("2027-03-14T16:30:00Z"))
  assert.equal(rescheduled.id, initial.id)
  assert.equal(rescheduled.dueAt, "2027-03-15T16:00:00.000Z")
  assert.equal(rescheduled.pausedForSignIn, undefined)
  assert.deepEqual(await store.sessionWakes({ sessionId: session.id }), [
    { ...wake, dueAt: rescheduled.dueAt, pausedForSignIn: false, consecutiveSignInFailures: 0 },
  ])
  assert.deepEqual(await wakes.schedule(session, run, prompt, schedule, new Date("2027-03-16T16:30:00Z")), rescheduled)
})

it("coalesces missed heartbeats, handles daylight saving changes and rejects stale callers", async () => {
  const store = new MemoryStore()
  const { session, run } = await setup(store)
  let calls = 0
  const wakes = new SessionWakes(store, { async sessionPullRequestDetails() { throw new Error() } },
    async () => ({ runId: "run-test", dispatch: () => { calls++ } }))
  const trigger = { cron: "0 9 * * *", timezone: "America/Los_Angeles" }
  const saved = await wakes.schedule(session, run, "Review the release", trigger, new Date("2027-03-12T15:00:00Z"))
  assert.equal(saved.dueAt, "2027-03-12T17:00:00.000Z")
  const now = new Date("2027-03-14T16:30:00Z")
  await wakes.tick(now)
  assert.equal(calls, 0)
  await store.updateRun(run.id, { finishedAt: new Date().toISOString(), status: "completed" })
  await assert.rejects(wakes.cancel(session, run, saved.id), /ended/)
  await Promise.all([wakes.tick(now), wakes.tick(now)])
  assert.equal(calls, 1)
  assert.equal((await store.sessionWakes({ sessionId: session.id }))[0].dueAt, "2027-03-15T16:00:00.000Z")
  await store.updateSession(session.id, { status: "archived" })
  await wakes.tick(new Date("2027-03-16T12:00:00Z"))
  assert.equal(calls, 1)
  assert.deepEqual(await store.sessionWakes({ sessionId: session.id }), [])
})

it("persists timers across restart and atomically queues one durable command across replicas", { skip: !database }, async t => {
  const original = new PostgresStore(database!)
  const first = new PostgresStore(database!)
  const second = new PostgresStore(database!)
  await original.init()
  const { sessions, session, run } = await setup(original)
  t.after(async () => {
    try { await first.deleteSession(session.id) }
    finally { await Promise.all([first.close(), second.close()]) }
  })
  const now = new Date()
  const at = new Date(now.getTime() + 60_000).toISOString()
  try {
    await sessions.wakes.schedule(session, run, "Review pending changes", { at }, now)
    await sessions.wakes.schedule(session, run, "Future check", { delaySeconds: 120 }, now)
    await original.updateRun(run.id, { finishedAt: now.toISOString(), status: "completed" })
  } finally { await original.close() }
  await Promise.all([fixture(first).wakes.tick(new Date(at)), fixture(second).wakes.tick(new Date(at))])
  const turns = await first.listRuns(session.id, { unfinishedOnly: true })
  assert.equal(turns.length, 1)
  assert.ok(turns[0].prompt.includes("Review pending changes"))
  assert.ok(await second.hasCommand({ kind: "turn", id: turns[0].id, runId: turns[0].id, sessionId: session.id }))
  assert.equal((await second.sessionWakes({ sessionId: session.id })).length, 1)
  await first.deleteSession(session.id)
  assert.deepEqual(await second.sessionWakes({ sessionId: session.id }), [])
})

it("lets the owner manage Slack tasks on web without exposing private tasks to Slack", async () => {
  const store = new MemoryStore()
  const { sessions, session, run } = await setup(store)
  const web = await store.createRun({ ...run, id: randomUUID(), operationKey: randomUUID() })
  await store.appendEvent(session.id, web.id, "user_message", { userId: session.userId, text: "My timers" })
  const source = { kind: "slack", senderId: "U1", linkId: randomUUID(), delivery: "thread", threadTs: "1.1" }
  await store.appendEvent(session.id, run.id, "user_message", { text: "Check today", source })
  const { wakes } = sessions
  const repeat = { cron: "0 9 * * *" }
  const shared = await wakes.schedule(session, run, "Check today", repeat)
  const personal = await wakes.schedule(session, web, "Check today", repeat)
  assert.notEqual(personal.id, shared.id)
  for (const identity of [{ senderId: "U2" }, { linkId: randomUUID() }]) {
    const other = await store.createRun({ ...run, id: randomUUID(), operationKey: randomUUID() })
    await store.appendEvent(session.id, other.id, "user_message", { text: "Check today", source: { ...source, ...identity } })
    assert.deepEqual((await wakes.list(session, other)).tasks, [])
    await assert.rejects(wakes.cancel(session, other, shared.id), /No such scheduled task/)
    const separate = await wakes.schedule(session, other, "Check today", repeat)
    assert.notEqual(separate.id, shared.id)
    await wakes.cancel(session, other, separate.id)
  }
  assert.equal((await wakes.schedule(session, run, "Check today", repeat)).id, shared.id)
  assert.deepEqual((await wakes.list(session, run)).tasks.map(t => t.id), [shared.id])
  assert.deepEqual((await wakes.list(session, web)).tasks.map(t => t.destination), ["slack", "session"])
  await assert.rejects(wakes.cancel(session, run, personal.id), /No such scheduled task/)
  const worker = await store.createRun({ ...run, id: randomUUID(), operationKey: randomUUID() })
  await assert.rejects(wakes.cancel(session, worker, shared.id), /No such scheduled task/)
  await store.appendEvent(session.id, worker.id, "user_message", { background: true, text: "Review timers" })
  await assert.rejects(wakes.cancel(session, worker, shared.id), /No such scheduled task/)
  await wakes.cancel(session, web, shared.id)
  assert.deepEqual((await wakes.list(session, run)).tasks, [])
  assert.deepEqual((await wakes.list(session, web)).tasks.map(t => t.id), [personal.id])
})

it("retires inaccessible PRs and backs off on transient failures without blocking local cleanup", async () => {
  const store = new MemoryStore()
  const { session, run } = await setup(store)
  let fail = false
  const wakes = new SessionWakes(store, {
    async sessionPullRequestDetails(_userId, _repository, prNumber) {
      if (fail) throw new GitHubAccessError("Lookup failed", prNumber)
      return { state: "open", headSha: "a".repeat(40), mergeable: true, mergeableState: "clean" }
    },
  }, async () => ({ runId: "run-test", dispatch: () => assert.fail("Unexpected wake") }))
  for (const prNumber of [403, 404, 429, 502]) {
    const watch = { repository: "example/project", prNumber, event: "pr_comment" as const }
    await wakes.watch(session, run, "Check the PR", watch)
    await wakes.notify({ ...watch, detail: "Comment", deliveryId: randomUUID() })
  }
  await store.updateRun(run.id, { finishedAt: new Date().toISOString(), status: "completed" })
  const now = new Date()
  fail = true
  await wakes.tick(now)
  assert.deepEqual((await store.sessionWakes({ sessionId: session.id })).map(w => w.watch?.prNumber), [429, 502])
  assert.equal((await store.sessionWakes({ due: now.toISOString() })).length, 0)
  await store.updateSession(session.id, { status: "archived" })
  await wakes.tick(new Date(now.getTime() + 60_000))
  assert.deepEqual(await store.sessionWakes({ sessionId: session.id }), [])
})

it("a slow batch of PR checks leaves timers free and stops claiming work on shutdown", async () => {
  const store = new MemoryStore()
  const { session, run } = await setup(store)
  let calls = 0
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const initial = new Date()
  let timerFired = false
  const wakes = new SessionWakes(store, {
    async sessionPullRequestDetails() {
      if (++calls > 8) await gate
      return { state: "open", headSha: "a".repeat(40), mergeable: true, mergeableState: "clean" }
    },
  }, async (_, __, wake) => ({ runId: "run-test", dispatch: () => { if (!wake.watch) timerFired = true } }))
  for (let prNumber = 1; prNumber <= 8; prNumber++) {
    const watch = { repository: "example/project", prNumber, event: "pr_comment" as const }
    await wakes.watch(session, run, "Check the PR", watch)
    await wakes.notify({ ...watch, detail: "Comment", deliveryId: randomUUID() })
  }
  await wakes.schedule(session, run, "Check again", { delaySeconds: 60 }, initial)
  await store.updateRun(run.id, { finishedAt: new Date().toISOString(), status: "completed" })
  const tick = wakes.tick(new Date(initial.getTime() + 90_000))
  try {
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(calls, 12)
    assert.ok(timerFired)
  } finally {
    const stopped = wakes.stop()
    release()
    await Promise.all([tick, stopped])
  }
  assert.equal(calls, 12)
  assert.equal((await store.sessionWakes({ due: new Date().toISOString() })).length, 8)
})

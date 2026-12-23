import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { it } from "node:test"
import { loadConfig } from "../config.js"
import { MemoryStore, PostgresStore, type Store } from "../db/store.js"
import { GitHubAccessError } from "../github.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { SessionOrchestrator } from "./lifecycle.js"
import { WarmEndpointPoolProvider } from "./opensandbox.js"
import { createCheckpointStorage } from "./storage.js"
import { SessionWakes } from "./session-wakes.js"

const database = process.env.MOYAI_TEST_DATABASE_URL

function fixture(store: Store) {
  const config = loadConfig({
    MOYAI_TEMPORAL_ENABLED: String(store instanceof PostgresStore),
    MOYAI_CHECKPOINT_STORAGE: "local",
  })
  return new SessionOrchestrator(config, store, new WarmEndpointPoolProvider([]),
    createCheckpointStorage(config), new LiteLLMGateway(config))
}

async function setup(store: Store) {
  const sessions = fixture(store)
  const session = await sessions.createSession({ userId: randomUUID() })
  const run = await store.createRun({
    id: randomUUID(), sessionId: session.id, operationKey: randomUUID(), status: "running",
    prompt: "Check this every morning", harnessId: session.harnessId, modelId: session.modelId,
    sandboxId: null, writerEpoch: 1, traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
  })
  return { sessions, session, run }
}

it("coalesces missed heartbeats, handles daylight saving changes and rejects stale callers", async () => {
  const store = new MemoryStore()
  const { session, run } = await setup(store)
  let calls = 0
  const wakes = new SessionWakes(store, { async sessionPullRequestDetails() { throw new Error() } },
    async () => () => { calls++ })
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

it("delivers a scheduled PR review-bot check to the same session after restart", { skip: !database }, async t => {
  const original = new PostgresStore(database!)
  const restarted = new PostgresStore(database!)
  await original.init()
  const { sessions, session, run } = await setup(original)
  t.after(async () => {
    try { await restarted.deleteSession(session.id) }
    finally { await restarted.close() }
  })
  const now = new Date()
  const due = new Date(now.getTime() + 60_000)
  const prompt = "Check Greptile and Bugbot results for example/project#19 on the current PR head."
  try {
    const scheduled = await sessions.wakes.schedule(session, run, prompt, { delaySeconds: 60 }, now)
    assert.equal(scheduled.dueAt, due.toISOString())
    await original.updateRun(run.id, { finishedAt: now.toISOString(), status: "completed" })
    await original.updateSession(session.id, { status: "paused", sandboxId: null, sandboxEndpoint: null, sandboxBootId: null })
  } finally {
    await original.close()
  }

  const wakes = fixture(restarted).wakes
  await wakes.tick(now)
  assert.deepEqual(await restarted.listRuns(session.id, { unfinishedOnly: true }), [])
  await wakes.tick(due)
  const turns = await restarted.listRuns(session.id, { unfinishedOnly: true })
  assert.equal(turns.length, 1)
  assert.equal(turns[0].sessionId, session.id)
  assert.ok(turns[0].prompt.includes(prompt))
  assert.ok(await restarted.hasCommand({ kind: "turn", id: turns[0].id, runId: turns[0].id, sessionId: session.id }))
  assert.deepEqual(await restarted.sessionWakes({ sessionId: session.id }), [])
})

it("rejects scheduling a PR review-bot check from a participant-steered Slack turn", async () => {
  const store = new MemoryStore()
  const { sessions, session, run } = await setup(store)
  await store.appendEvent(session.id, run.id, "user_message", {
    text: "Check the review bots later",
    source: {
      kind: "slack", senderId: "U2", ownerId: "U1", linkId: randomUUID(),
      participantLinkId: randomUUID(), permissionId: randomUUID(), delivery: "thread", channel: "C1", threadTs: "1.1",
    },
  })
  await assert.rejects(
    sessions.wakes.schedule(session, run, "Check Greptile and Bugbot results for example/project#19.", { delaySeconds: 60 }),
    { message: "Only the originating account can manage scheduled tasks." },
  )
  assert.deepEqual(await store.sessionWakes({ sessionId: session.id }), [])
})

it("rejects scheduling after a participant steers an owner-started Slack turn", async () => {
  const store = new MemoryStore()
  const { sessions, session, run } = await setup(store)
  const source = { kind: "slack", senderId: "U1", linkId: randomUUID(), delivery: "thread", channel: "C1", threadTs: "1.1" }
  const ownerRun = await store.createRun({ ...run, id: randomUUID(), operationKey: randomUUID(),
    initiatorUserId: session.userId, initiatorSource: "slack" })
  await store.appendEvent(session.id, ownerRun.id, "user_message", { text: "Review the PR", source })
  await store.appendEvent(session.id, ownerRun.id, "user_message", {
    text: "Check the review bots later",
    source: { ...source, ownerId: source.senderId, senderId: "U2", ts: "1.2" },
  })
  await store.updateGatewayGrant(`slack:turn:${ownerRun.id}:participant:1.2`, async () => "test-marker")
  await assert.rejects(
    sessions.wakes.schedule(session, ownerRun, "Check review-bot results.", { delaySeconds: 60 }),
    {
      message: "Only the originating account can manage scheduled tasks.",
      errorClass: "orchestration.scope_denied",
    },
  )
  assert.deepEqual(await store.sessionWakes({ sessionId: session.id }), [])
})

it("lets the owner manage Slack tasks on web without exposing private tasks to Slack", async () => {
  const store = new MemoryStore()
  const { sessions, session, run } = await setup(store)
  const web = await store.createRun({ ...run, id: randomUUID(), operationKey: randomUUID() })
  await store.appendEvent(session.id, web.id, "user_message", { userId: session.userId, text: "My timers" })
  const source = { kind: "slack", senderId: "U1", linkId: randomUUID(), delivery: "thread", channel: "C1", threadTs: "1.1" }
  await store.appendEvent(session.id, run.id, "user_message", { text: "Check today", source })
  const { wakes } = sessions
  const repeat = { cron: "0 9 * * *" }
  const shared = await wakes.schedule(session, run, "Check today", repeat)
  const personal = await wakes.schedule(session, web, "Check today", repeat)
  assert.notEqual(personal.id, shared.id)
  for (const identity of [{ senderId: "U2" }, { linkId: randomUUID() }, { channel: "C2" }, { threadTs: "1.2" }]) {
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

it("upgrades a duplicate schedule to the owner's authority without ever downgrading it", async () => {
  const store = new MemoryStore()
  const { sessions, session, run } = await setup(store)
  const { wakes } = sessions
  const background = await store.createRun({ ...run, id: randomUUID(), operationKey: randomUUID() })
  await store.appendEvent(session.id, background.id, "user_message", { automatic: true, background: true, text: "wake" })
  const owner = await store.createRun({ ...run, id: randomUUID(), operationKey: randomUUID(),
    initiatorUserId: session.userId, initiatorSource: "web" })
  await store.appendEvent(session.id, owner.id, "user_message", { userId: session.userId, text: "schedule" })
  const repeat = { cron: "0 9 * * *" }
  // A system run with the same user message cannot authorize the timer.
  await store.appendEvent(session.id, run.id, "user_message", { userId: session.userId, text: "schedule" })
  const first = await wakes.schedule(session, background, "Check", repeat)
  await wakes.schedule(session, run, "Check", repeat)
  assert.equal((await store.sessionWakes({ sessionId: session.id }))[0].authorized, undefined)
  assert.equal((await wakes.schedule(session, owner, "Check", repeat)).id, first.id)
  assert.equal((await store.sessionWakes({ sessionId: session.id }))[0].authorized, true)
  assert.equal((await wakes.schedule(session, background, "Check", repeat)).id, first.id)
  assert.equal((await store.sessionWakes({ sessionId: session.id }))[0].authorized, true)
})

it("keeps the owner's authority only for timers chained from an owner-authorized wake", async () => {
  const store = new MemoryStore()
  const { sessions, session, run } = await setup(store)
  const owned = { initiatorUserId: session.userId, initiatorSource: "web" as const }
  const wake = { automatic: true, background: true, text: "wake" }
  const cases = [
    { name: "authorized wake", key: "session-wake:a", run: owned, event: { ...wake, interactive: true }, authorized: true },
    // GitHub watches and other restricted wakes are admitted without the interactive grant.
    { name: "restricted wake", key: "session-wake:b", run: { initiatorSource: "system" as const }, event: wake },
    { name: "wake for another principal", key: "session-wake:c", run: { ...owned, initiatorUserId: randomUUID() },
      event: { ...wake, interactive: true } },
    { name: "delegated result", key: "task-followup:d", run: owned, event: { ...wake, interactive: true } },
    { name: "delegated task", key: "session-wake:e", run: owned,
      event: { ...wake, interactive: true, taskOrigin: { sessionId: "parent" } } },
  ]
  for (const item of cases) {
    const caller = await store.createRun({ ...run, ...item.run, id: randomUUID(), operationKey: item.key })
    await store.appendEvent(session.id, caller.id, "user_message", item.event)
    const { id } = await sessions.wakes.schedule(session, caller, item.name, { delaySeconds: 60 })
    const saved = (await store.sessionWakes({ sessionId: session.id })).find(w => w.id === id)
    assert.equal(saved?.authorized, item.authorized, item.name)
  }
})

it("rechecks idle watches on a retry of the same close without waking an open PR", async () => {
  const store = new MemoryStore()
  const { session, run } = await setup(store)
  const pr = { repository: "example/project", prNumber: 19 }
  const live = { state: "open" as "open" | "closed", headSha: "a".repeat(40), mergeable: true, mergeableState: "clean" }
  let unavailable = false
  const owners: string[] = []
  const wakes = new SessionWakes(store, {
    async sessionPullRequestDetails(userId) {
      owners.push(userId)
      if (unavailable) throw new GitHubAccessError("Unavailable", 503)
      return live
    },
  }, async () => () => assert.fail("A close check must not start a turn"))
  await wakes.watch(session, run, "Review", { ...pr, event: "pr_comment", once: true })
  await wakes.watch(session, run, "Check lint", { ...pr, event: "ci_completed", checkName: "lint" })
  await wakes.watch(session, run, "Unrelated", { ...pr, prNumber: 20, event: "pr_comment" })
  await store.updateRun(run.id, { finishedAt: new Date().toISOString(), status: "completed" })
  const rows = () => store.sessionWakes({ sessionId: session.id })
  const verify = () => wakes.notify({ ...pr, event: "verify_closed", detail: "Close", deliveryId: "same-close" })
  owners.length = 0
  await verify()
  const now = new Date()
  assert.equal((await store.sessionWakes({ due: now.toISOString() })).length, 2)
  unavailable = true
  await wakes.tick(now)
  assert.deepEqual(owners, [session.userId, session.userId])
  const retry = new Date(now.getTime() + 60_000)
  assert.deepEqual((await rows()).map(row => row.dueAt), [retry.toISOString(), retry.toISOString(), null])
  unavailable = false
  await wakes.tick(retry)
  assert.deepEqual((await rows()).map(row => row.dueAt), [null, null, null])
  live.state = "closed"
  // A publish can invalidate the tracked status update but keep the same close check pending.
  await verify()
  assert.equal((await store.sessionWakes({ due: new Date().toISOString() })).length, 2)
  await wakes.tick()
  assert.deepEqual((await rows()).map(row => row.watch?.prNumber), [20])
})

it("preserves pending comments when a delayed close needs verification", async () => {
  const store = new MemoryStore()
  const { session, run } = await setup(store)
  const pr = { repository: "example/project", prNumber: 19 }
  const head = "a".repeat(40)
  const delivered: string[] = []
  const wakes = new SessionWakes(store, {
    async sessionPullRequestDetails() {
      return { state: "open", headSha: head, mergeable: true, mergeableState: "clean" }
    },
  }, async (_, __, wake) => () => { delivered.push(wake.pending![0].detail) })
  await wakes.watch(session, run, "Review", { ...pr, event: "pr_comment" })
  await wakes.notify({ ...pr, event: "pr_comment", head, detail: "Comment", deliveryId: "comment" })
  const pending = async () => (await store.sessionWakes({ sessionId: session.id }))[0].pending
  const original = await pending()
  await wakes.notify({ ...pr, event: "verify_closed", head, detail: "Close", deliveryId: "close" })
  assert.deepEqual(await pending(), original)
  await store.updateRun(run.id, { finishedAt: new Date().toISOString(), status: "completed" })
  await wakes.tick()
  assert.deepEqual(delivered, ["Comment"])
  await wakes.notify({ ...pr, event: "closed", detail: "Confirmed", deliveryId: "confirmed" })
  assert.deepEqual(await store.sessionWakes({ sessionId: session.id }), [])
})

it("retires parked watches when a later tracked check confirms closure", async () => {
  const store = new MemoryStore()
  const { session, run } = await setup(store)
  const pr = { repository: "example/project", prNumber: 19 }
  const headSha = "b".repeat(40)
  let state: "open" | "closed" = "open"
  const wakes = new SessionWakes(store, {
    async sessionPullRequestDetails() { return { state, headSha, mergeable: true, mergeableState: "clean" } },
  }, async () => () => assert.fail("Checking a close must not start a turn"))
  await wakes.watch(session, run, "Check the PR", { ...pr, event: "pr_comment" })
  await store.updateRun(run.id, { finishedAt: new Date().toISOString(), status: "completed" })
  await wakes.notify({ ...pr, event: "verify_closed", detail: "Close", deliveryId: randomUUID() })
  const now = new Date()
  const later = new Date(now.getTime() + 60_000)
  await store.upsertSessionPullRequest({
    ...pr, sessionId: session.id, branch: "feature", headSha, status: "open", closeCheckAt: later.toISOString(),
  })
  await wakes.tick(now)
  const rows = () => store.sessionWakes({ sessionId: session.id })
  assert.deepEqual((await rows()).map(w => w.dueAt), [null])
  state = "closed"
  await wakes.tick(later)
  const row = await store.getSessionPullRequest(pr.repository, pr.prNumber)
  assert.equal(row?.status, "closed")
  assert.equal(row?.closeCheckAt, null)
  await wakes.tick(later)
  assert.deepEqual(await rows(), [])
})

it("does not infer closure when the owning session or its access disappears", async () => {
  const store = new MemoryStore()
  const { session } = await setup(store)
  const repository = "example/project"
  const wakes = new SessionWakes(store, {
    async sessionPullRequestDetails() { throw new GitHubAccessError("Access revoked", 403) },
  }, async () => () => assert.fail("Unexpected wake"))
  for (const prNumber of [1, 2]) {
    await store.upsertSessionPullRequest({
      repository, prNumber, sessionId: session.id, branch: "feature", headSha: "a".repeat(40),
      status: "open", closeCheckAt: new Date().toISOString(),
    })
    if (prNumber === 2) await store.deleteSession(session.id)
    await wakes.tick()
    const row = await store.getSessionPullRequest(repository, prNumber)
    assert.equal(row?.status, "open")
    assert.equal(row?.closeCheckAt, null)
  }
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
  }, async () => () => assert.fail("Unexpected wake"))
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
  }, async (_, __, wake) => () => { if (!wake.watch) timerFired = true })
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

it("records a merge whose webhook never arrived, once per pull request", async () => {
  const store = new MemoryStore()
  const { session, run } = await setup(store)
  const headSha = "c".repeat(40)
  const merged = { repository: "example/project", prNumber: 31 }
  const open = { repository: "example/project", prNumber: 32 }
  const closed = { repository: "example/project", prNumber: 33 }
  let settled = false
  const calls: number[] = []
  const announced: number[] = []
  const wakes = new SessionWakes(store, {
    async sessionPullRequestDetails(_userId, _repository, prNumber) {
      if (settled) calls.push(prNumber)
      const state = !settled || prNumber === open.prNumber ? "open" as const : "closed" as const
      return { state, merged: settled && prNumber === merged.prNumber, headSha, mergeable: null, mergeableState: "unknown" }
    },
  }, async () => () => assert.fail("A recheck must not start a turn"), async pr => { announced.push(pr.prNumber) })
  await wakes.watch(session, run, "Check the PR", { ...merged, event: "pr_comment" })
  for (const pr of [merged, open, closed]) {
    await store.upsertSessionPullRequest({ ...pr, sessionId: session.id, branch: `feature-${pr.prNumber}`, headSha: "d".repeat(40), status: "open" })
  }
  settled = true
  // A pull request written within the last six hours is left to its webhook.
  await wakes.tick(new Date())
  assert.deepEqual(calls, [])
  const later = new Date(Date.now() + 7 * 60 * 60_000)
  await wakes.tick(later)
  assert.deepEqual(calls.sort(), [31, 32, 33])
  const row = (pr: typeof merged) => store.getSessionPullRequest(pr.repository, pr.prNumber)
  assert.equal((await row(merged))?.status, "merged")
  assert.equal((await row(merged))?.headSha, headSha)
  assert.equal((await row(open))?.status, "open")
  assert.equal((await row(closed))?.closeCheckAt, later.toISOString())
  assert.deepEqual(announced, [31])
  assert.deepEqual(await store.sessionWakes({ sessionId: session.id }), [])
  // The unmerged close goes through close verification. The merge is final and announced once.
  await wakes.tick(new Date(later.getTime() + 60_000))
  assert.equal((await row(closed))?.status, "closed")
  assert.deepEqual(announced, [31])
  assert.equal(calls.filter(n => n === 31).length, 1)
})

it("marks a verified close as merged when the provider says so", async () => {
  const store = new MemoryStore()
  const { session } = await setup(store)
  const pr = { repository: "example/project", prNumber: 41 }
  const headSha = "e".repeat(40)
  const wakes = new SessionWakes(store, {
    async sessionPullRequestDetails() { return { state: "closed", merged: true, headSha, mergeable: null, mergeableState: "unknown" } },
  }, async () => () => assert.fail("Unexpected wake"))
  await store.upsertSessionPullRequest({
    ...pr, sessionId: session.id, branch: "feature", headSha, status: "open", closeCheckAt: new Date().toISOString(),
  })
  await wakes.tick()
  const row = await store.getSessionPullRequest(pr.repository, pr.prNumber)
  assert.equal(row?.status, "merged")
  assert.equal(row?.closeCheckAt, null)
})

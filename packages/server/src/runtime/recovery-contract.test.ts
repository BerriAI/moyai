import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { createServer, type Server } from "node:http"
import { it, type TestContext } from "node:test"
import pg from "pg"
import type { Run } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { PostgresStore, type DeliveredTurn, type SessionCommand } from "../db/store.js"
import { SessionOrchestrator } from "./lifecycle.js"

// Characterization tests for what happens to a turn when its worker, runner or
// workflow dies. Each one drives a public SessionOrchestrator recovery entry
// point against PostgreSQL and a fake runner, and asserts the three promises of
// durable execution: a run is never lost, never run twice, and ends in the
// right status.
const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL
const skip = !databaseUrl

type RunnerReply = (status: number, body: unknown) => void

async function fixture(
  t: TestContext,
  runner: (request: { method: string; path: string }, reply: RunnerReply) => void,
  options: { temporal?: boolean; status?: Run["status"] } = {},
) {
  const database = `moyai_recovery_contract_${randomUUID().replaceAll("-", "")}`
  const admin = new pg.Pool({ connectionString: databaseUrl })
  const isolatedUrl = new URL(databaseUrl!)
  isolatedUrl.pathname = `/${database}`
  const pool = new pg.Pool({ connectionString: isolatedUrl.toString() })
  const store = new PostgresStore(pool)
  // Registered before anything can fail, so a setup error still releases both pools.
  t.after(async () => {
    try {
      await store.close()
    } finally {
      try {
        await admin.query(`DROP DATABASE IF EXISTS "${database}"`)
      } finally {
        await admin.end()
      }
    }
  })
  await admin.query(`CREATE DATABASE "${database}"`)
  await store.init()

  const requests: string[] = []
  const server: Server = createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0]
    requests.push(`${req.method} ${path}`)
    req.resume()
    runner({ method: req.method ?? "", path }, (status, body) => {
      res.writeHead(status, { "content-type": "application/json" })
      res.end(JSON.stringify(body) + "\n")
    })
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => { server.closeAllConnections(); server.close() })
  const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`

  const sessions = new SessionOrchestrator(
    loadConfig({ DATABASE_URL: isolatedUrl.toString(), MOYAI_TEMPORAL_ENABLED: String(options.temporal ?? true) }),
    store,
    {
      allocate: async () => assert.fail("Unexpected sandbox allocation"),
      release: async () => {},
      checkActivity: async () => ({
        activeTurns: 0, backgroundProcesses: 0, canRelease: true, canStartTurn: true,
        writerEpoch: 1, sessionId: null, turnAdmissionScope: "scope-1",
      }),
      status: () => assert.fail("Unexpected pool status probe"),
      close: async () => {},
    },
    { getUploadUrl: async () => assert.fail("Unexpected upload"), getDownloadUrl: async () => assert.fail("Unexpected download") },
    {
      login: undefined,
      runnerAccess: async () => ({ gatewayBaseUrl: `${endpoint}/v1`, gatewayApiKey: "test-key", teamId: null }),
      directModelMetadata: async () => undefined,
      buildAttributionHeaders: () => ({}),
    } as never,
    { workspaceContext: async () => ({ env: {}, workspaceFiles: {}, scopedSecrets: [] }) } as never,
  )

  const session = await sessions.createSession({ userId: `recovery-${randomUUID()}`, title: "Recovery contract" })
  await store.updateSession(session.id, { sandboxId: "sandbox-1", sandboxEndpoint: endpoint, writerEpoch: 1, status: "running" })

  async function addRun(status: Run["status"], patch: Partial<Run> = {}) {
    const run: Run = {
      id: `run-${randomUUID()}`, sessionId: session.id, operationKey: `op-${randomUUID()}`, status,
      prompt: "Recovered turn", harnessId: session.harnessId, modelId: session.modelId,
      sandboxId: "sandbox-1", writerEpoch: 1, traceId: null, error: null,
      startedAt: new Date().toISOString(), finishedAt: null, ...patch,
    }
    await store.createRun(run)
    await store.appendEvent(session.id, run.id, "user_message", { text: run.prompt, userId: session.userId })
    const turn: SessionCommand = { id: run.id, sessionId: session.id, runId: run.id, kind: "turn" }
    await store.enqueue(turn, session.userId, null)
    return { run, turn }
  }
  const { run, turn } = await addRun(options.status ?? "running")

  /** Events of one run, as `kind` or `kind:status` so a repeated terminal event is visible. */
  async function timeline(runId = run.id) {
    return (await store.listEvents(session.id)).filter(event => event.runId === runId)
      .map(event => typeof event.payload.status === "string" ? `${event.kind}:${event.payload.status}` : event.kind)
  }
  const age = (interval: string) => pool.query(`UPDATE sessions SET updated_at = now() - interval '${interval}' WHERE id = $1`, [session.id])
  return { store, sessions, session, run, turn, requests, endpoint, addRun, timeline, age }
}

const alive = new AbortController().signal
const noRunner = () => assert.fail("The runner must not be contacted")

// recoverTurn: the activity Temporal runs, and re-runs, for every queued turn.

it("a queued turn delivered twice reaches the runner once and ends completed", { skip }, async t => {
  const { store, sessions, session, run, turn, requests, timeline } = await fixture(t, (_request, reply) =>
    reply(200, { type: "complete", text: "Done." }), { status: "queued" })

  await sessions.recoverTurn(turn, alive)
  const finished = await store.getRun(run.id)
  assert.equal(finished?.status, "completed")
  assert.ok(finished.finishedAt)
  assert.equal(finished.error, null)
  assert.equal(await store.hasCommand(turn), false, "a finished turn leaves no command behind to redeliver")
  assert.equal((await store.getSession(session.id))?.status, "idle")

  // Temporal redelivers the same activity after a lost acknowledgement.
  await sessions.recoverTurn(turn, alive)
  await sessions.recoverTurn(turn, alive)
  assert.deepEqual(requests, ["POST /turns"], "the prompt was submitted exactly once")
  assert.deepEqual(await timeline(), ["user_message", "status:running", "assistant_message"])
})

it("a turn that already finished is not executed again while its command is still queued", { skip }, async t => {
  const { store, sessions, run, turn, requests, timeline } = await fixture(t, noRunner)
  const finishedAt = new Date().toISOString()
  await store.updateRun(run.id, { status: "completed", finishedAt })

  await sessions.recoverTurn(turn, alive)

  const current = await store.getRun(run.id)
  assert.equal(current?.status, "completed")
  assert.equal(current.finishedAt && Date.parse(current.finishedAt), Date.parse(finishedAt))
  assert.deepEqual(requests, [])
  assert.deepEqual(await timeline(), ["user_message"])
})

it("a command that names another session's run is ignored", { skip }, async t => {
  const { store, sessions, session, run, turn, requests } = await fixture(t, noRunner, { status: "queued" })
  const other = await sessions.createSession({ userId: session.userId, title: "Other session" })
  const forged: SessionCommand = { ...turn, sessionId: other.id }

  await sessions.recoverTurn(forged, alive)
  await sessions.failDisconnectedTurn(forged, randomUUID())
  await sessions.failInterruptedTurn(forged, true)
  await sessions.failClosedWorkflowTurn({ ...forged, workflowRunId: null }, "TERMINATED")

  const current = await store.getRun(run.id)
  assert.equal(current?.status, "queued")
  assert.equal(current.finishedAt, null)
  assert.equal(await store.hasCommand(turn), true)
  assert.deepEqual(requests, [])
})

it("the durable recovery entry points do nothing when Temporal is disabled", { skip }, async t => {
  const { store, sessions, run, turn, requests, timeline } = await fixture(t, noRunner, { temporal: false })
  const workerId = randomUUID()
  assert.ok(await store.claimTurn(run.id, workerId))
  await store.markSubmitted(run.id, "scope-1", false)

  await sessions.recoverTurn(turn, alive)
  await sessions.failDisconnectedTurn(turn, workerId)
  await sessions.failInterruptedTurn(turn, true)
  await sessions.failClosedWorkflowTurn({ ...turn, workflowRunId: null }, "TERMINATED")

  const current = await store.getRun(run.id)
  assert.equal(current?.status, "running")
  assert.equal(current.finishedAt, null)
  assert.deepEqual(requests, [])
  assert.deepEqual(await timeline(), ["user_message"])
})

it("a queued turn waits, unstarted, while the session is checkpointing", { skip }, async t => {
  const { store, sessions, session, run, turn, requests, timeline } = await fixture(t, (_request, reply) =>
    reply(200, { type: "complete", text: "Ran after the checkpoint." }), { status: "queued" })
  await store.updateSession(session.id, { status: "checkpointing", checkpointStartedAt: new Date().toISOString() })

  // The rejection makes Temporal retry the activity; nothing about the run may change meanwhile.
  await assert.rejects(sessions.recoverTurn(turn, alive), /Checkpoint in progress/)
  const waiting = await store.getRun(run.id)
  assert.equal(waiting?.status, "queued")
  assert.equal(waiting.finishedAt, null)
  assert.equal(await store.hasCommand(turn), true)
  assert.deepEqual(requests, [])
  assert.deepEqual(await timeline(), ["user_message"])

  await store.updateSession(session.id, { status: "idle", checkpointStartedAt: null })
  await sessions.recoverTurn(turn, alive)
  assert.equal((await store.getRun(run.id))?.status, "completed")
  assert.deepEqual(requests, ["POST /turns"])
})

// failDisconnectedTurn: the runner stream was lost and could not be re-attached.

it("only the worker that still owns a disconnected turn can fail it, and it fails once", { skip }, async t => {
  const { store, sessions, session, run, turn, requests, timeline } = await fixture(t, (_request, reply) => reply(200, { ok: true }))
  const lost = randomUUID()
  const owner = randomUUID()
  assert.ok(await store.claimTurn(run.id, lost))
  await store.markSubmitted(run.id, "scope-1", false)
  // Another worker picked the turn up after the first one lost its stream.
  assert.ok(await store.claimTurn(run.id, owner))

  await sessions.failDisconnectedTurn(turn, lost)
  assert.equal((await store.getRun(run.id))?.finishedAt, null, "a stale worker must not fail a turn someone else is running")
  assert.deepEqual(requests, [], "a stale worker must not fence the runner under the current owner")

  await sessions.failDisconnectedTurn(turn, owner)
  await sessions.failDisconnectedTurn(turn, owner)
  const failed = await store.getRun(run.id)
  assert.equal(failed?.status, "failed")
  assert.ok(failed.finishedAt)
  assert.match(failed.error ?? "", /runner result unavailable/i)
  assert.deepEqual(requests, [`POST /turns/${run.id}/interrupt`], "the runner was fenced once before the failure was recorded")
  assert.deepEqual(await timeline(), ["user_message", "error:failed"])
  assert.equal(await store.hasCommand(turn), false)
  assert.equal((await store.getSession(session.id))?.status, "failed")
})

it("a disconnected turn bound to a replaced sandbox fails without fencing the replacement", { skip }, async t => {
  const { store, sessions, session, run, turn, requests } = await fixture(t, noRunner)
  const workerId = randomUUID()
  assert.ok(await store.claimTurn(run.id, workerId))
  await store.markSubmitted(run.id, "scope-1", false)
  // The session moved to a new sandbox; the old runner that held this turn is gone.
  await store.updateSession(session.id, { sandboxId: "sandbox-2", writerEpoch: 2 })

  await sessions.failDisconnectedTurn(turn, workerId)

  const failed = await store.getRun(run.id)
  assert.equal(failed?.status, "failed")
  assert.match(failed.error ?? "", /runner result unavailable/i)
  assert.deepEqual(requests, [])
  const current = await store.getSession(session.id)
  assert.equal(current?.sandboxId, "sandbox-2", "the replacement binding is kept for the next turn")
  assert.equal(current.writerEpoch, 2)
})

// failInterruptedTurn: the turn activity timed out or was cancelled from outside.

it("a timed-out submitted turn is fenced on its runner and then failed once as a timeout", { skip }, async t => {
  const { store, sessions, session, run, turn, requests, timeline } = await fixture(t, (_request, reply) => reply(200, { ok: true }))
  assert.ok(await store.claimTurn(run.id, randomUUID()))
  await store.markSubmitted(run.id, "scope-1", false)

  await sessions.failInterruptedTurn(turn, true)
  await sessions.failInterruptedTurn(turn, true)

  const failed = await store.getRun(run.id)
  assert.equal(failed?.status, "failed")
  assert.ok(failed.finishedAt)
  assert.match(failed.error ?? "", /turn activity timed out/i)
  assert.deepEqual(requests, [`POST /turns/${run.id}/interrupt`])
  assert.deepEqual(await timeline(), ["user_message", "error:failed"])
  assert.equal(await store.hasCommand(turn), false)
  const current = await store.getSession(session.id)
  assert.equal(current?.status, "failed")
  assert.equal(current.sandboxId, "sandbox-1", "a runner that acknowledged the fence keeps its workspace")
})

it("a timed-out turn stays unfinished while its runner refuses the fence", { skip }, async t => {
  let healthy = false
  const { store, sessions, run, turn, timeline } = await fixture(t, (_request, reply) =>
    healthy ? reply(200, { ok: true }) : reply(503, { error: "fence unavailable" }))
  const owner = randomUUID()
  assert.ok(await store.claimTurn(run.id, owner))
  await store.markSubmitted(run.id, "scope-1", false)

  // The runner may still be executing the prompt, so the activity must retry rather than record an outcome.
  await assert.rejects(sessions.failInterruptedTurn(turn, true))
  const pending = await store.getRun(run.id)
  assert.equal(pending?.status, "running")
  assert.equal(pending.finishedAt, null)
  assert.equal(await store.hasCommand(turn), true)
  assert.deepEqual(await timeline(), ["user_message"])
  // Finalization took the turn over: the worker whose activity timed out can no longer report on it.
  assert.equal(await store.ownsTurn(run.id, owner), false)

  healthy = true
  await sessions.failInterruptedTurn(turn, true)
  assert.equal((await store.getRun(run.id))?.status, "failed")
  assert.deepEqual(await timeline(), ["user_message", "error:failed"])
})

it("a cancelled turn that never reached the runner ends interrupted without contacting it", { skip }, async t => {
  const { store, sessions, session, run, turn, requests, timeline } = await fixture(t, noRunner, { status: "queued" })

  await sessions.failInterruptedTurn(turn, false)
  await sessions.failInterruptedTurn(turn, false)

  const interrupted = await store.getRun(run.id)
  assert.equal(interrupted?.status, "interrupted")
  assert.ok(interrupted.finishedAt)
  assert.equal(interrupted.error, null, "a cancellation is not recorded as the run's error")
  assert.deepEqual(requests, [])
  assert.deepEqual(await timeline(), ["user_message", "status:interrupted"])
  const notice = (await store.listEvents(session.id)).find(event => event.runId === run.id && event.payload.status === "interrupted")
  assert.match(String(notice?.payload.message), /turn activity was cancelled/i)
  assert.equal(await store.hasCommand(turn), false)
  assert.equal((await store.getSession(session.id))?.status, "idle")
  // A late delivery of the same turn must not start it after it was cancelled.
  await sessions.recoverTurn(turn, alive)
  assert.equal((await store.getRun(run.id))?.status, "interrupted")
  assert.deepEqual(requests, [])
})

it("a turn that completed before its activity was reported lost keeps its result", { skip }, async t => {
  const { store, sessions, run, turn, requests, timeline } = await fixture(t, (_request, reply) =>
    reply(200, { type: "complete", text: "Finished in time." }), { status: "queued" })
  await sessions.recoverTurn(turn, alive)
  assert.equal((await store.getRun(run.id))?.status, "completed")
  const delivered: DeliveredTurn = { ...turn, workflowRunId: null }

  await sessions.failInterruptedTurn(turn, true)
  await sessions.failInterruptedTurn(turn, false)
  await sessions.failDisconnectedTurn(turn, randomUUID())
  await sessions.failClosedWorkflowTurn(delivered, "TERMINATED")

  const current = await store.getRun(run.id)
  assert.equal(current?.status, "completed")
  assert.equal(current.error, null)
  assert.deepEqual(requests, ["POST /turns"])
  assert.deepEqual(await timeline(), ["user_message", "status:running", "assistant_message"])
})

// failClosedWorkflowTurn: reconciliation found the session workflow closed.

it("a closed workflow's turn that was never submitted is left to be replayed, not failed", { skip }, async t => {
  const { store, sessions, run, turn, requests, timeline } = await fixture(t, noRunner, { status: "queued" })
  const workflowRunId = randomUUID()
  assert.equal(await store.dispatchCommand(turn, async () => workflowRunId), true)

  await sessions.failClosedWorkflowTurn({ ...turn, workflowRunId }, "TERMINATED")

  const current = await store.getRun(run.id)
  assert.equal(current?.status, "queued")
  assert.equal(current.finishedAt, null)
  assert.equal(await store.hasCommand(turn), true, "the command survives so a replacement workflow can run the prompt")
  assert.deepEqual(requests, [])
  assert.deepEqual(await timeline(), ["user_message"])
})

it("a closed workflow execution cannot fail a turn that a different execution now owns", { skip }, async t => {
  const { store, sessions, run, turn, requests } = await fixture(t, noRunner)
  const current = randomUUID()
  assert.equal(await store.dispatchCommand(turn, async () => current), true)
  await store.markSubmitted(run.id, "scope-1", false)

  await sessions.failClosedWorkflowTurn({ ...turn, workflowRunId: randomUUID() }, "TERMINATED")
  await sessions.failClosedWorkflowTurn({ ...turn, workflowRunId: null }, "TERMINATED")

  assert.equal((await store.getRun(run.id))?.finishedAt, null)
  assert.equal(await store.hasCommand(turn), true)
  assert.deepEqual(requests, [])
})

for (const reachable of [true, false]) {
  it(`a running turn stranded by a closed workflow fails once and its runner is told to stop (runner ${reachable ? "reachable" : "unreachable"})`,
    { skip }, async t => {
      const { store, sessions, session, run, turn, requests, timeline } = await fixture(t, (_request, reply) =>
        reachable ? reply(200, { ok: true }) : reply(503, { error: "unreachable" }))
      const workflowRunId = randomUUID()
      assert.equal(await store.dispatchCommand(turn, async () => workflowRunId), true)
      await store.markSubmitted(run.id, "scope-1", false)

      // Unlike an activity timeout, a refused fence does not block this failure: no workflow is left to retry it.
      await sessions.failClosedWorkflowTurn({ ...turn, workflowRunId }, "TIMED_OUT")
      await sessions.failClosedWorkflowTurn({ ...turn, workflowRunId }, "TIMED_OUT")

      const failed = await store.getRun(run.id)
      assert.equal(failed?.status, "failed")
      assert.ok(failed.finishedAt)
      assert.match(failed.error ?? "", /session workflow ended \(TIMED_OUT\) before the turn finished/)
      assert.deepEqual(requests, [`POST /turns/${run.id}/interrupt`])
      assert.deepEqual(await timeline(), ["user_message", "error:failed"])
      assert.equal(await store.hasCommand(turn), false)
      assert.equal((await store.getSession(session.id))?.status, "failed")
    })
}

it("a submitted turn still queued when its workflow closed fails without contacting the runner", { skip }, async t => {
  const { store, sessions, run, turn, requests, timeline } = await fixture(t, noRunner, { status: "queued" })
  const workflowRunId = randomUUID()
  assert.equal(await store.dispatchCommand(turn, async () => workflowRunId), true)
  await store.markSubmitted(run.id, null, false)

  await sessions.failClosedWorkflowTurn({ ...turn, workflowRunId }, "TERMINATED")

  assert.equal((await store.getRun(run.id))?.status, "failed")
  assert.deepEqual(requests, [])
  assert.deepEqual(await timeline(), ["user_message", "error:failed"])
})

// recoverAbandonedRuns: the restart sweep that stands in for Temporal when it is disabled.

it("the restart sweep leaves every run alone while Temporal owns recovery", { skip }, async t => {
  const { store, sessions, session, run, turn, age, timeline } = await fixture(t, noRunner)
  await age("10 minutes")

  await sessions.recoverAbandonedRuns()

  const current = await store.getRun(run.id)
  assert.equal(current?.status, "running")
  assert.equal(current.finishedAt, null)
  assert.equal(await store.hasCommand(turn), true)
  assert.equal((await store.getSession(session.id))?.status, "running")
  assert.deepEqual(await timeline(), ["user_message"])
})

it("the restart sweep does not fail a run whose session was active in the last two minutes", { skip }, async t => {
  const { store, sessions, session, run, age, timeline } = await fixture(t, noRunner, { temporal: false })
  await age("90 seconds")

  await sessions.recoverAbandonedRuns()

  assert.equal((await store.getRun(run.id))?.finishedAt, null)
  assert.equal((await store.getSession(session.id))?.status, "running")
  assert.deepEqual(await timeline(), ["user_message"])
})

it("the restart sweep fails each abandoned run once and leaves finished runs untouched", { skip }, async t => {
  const { store, sessions, session, run, addRun, age, timeline } = await fixture(t, noRunner, { temporal: false })
  const finishedAt = new Date(Date.now() - 60_000).toISOString()
  const { run: completed } = await addRun("completed", { finishedAt })
  const { run: queued } = await addRun("queued")
  await age("3 minutes")

  await sessions.recoverAbandonedRuns()
  // A second replica, or the next minute's sweep, must find nothing left to do.
  await age("3 minutes")
  await sessions.recoverAbandonedRuns()

  for (const abandoned of [run, queued]) {
    const failed = await store.getRun(abandoned.id)
    assert.equal(failed?.status, "failed")
    assert.ok(failed.finishedAt)
    assert.equal(failed.error, "Interrupted by server restart")
    assert.deepEqual(await timeline(abandoned.id), ["user_message", "error:failed"])
  }
  const kept = await store.getRun(completed.id)
  assert.equal(kept?.status, "completed")
  assert.equal(kept.error, null)
  assert.equal(kept.finishedAt && Date.parse(kept.finishedAt), Date.parse(finishedAt))
  assert.deepEqual(await timeline(completed.id), ["user_message"])
  assert.equal((await store.getSession(session.id))?.status, "failed")
  assert.equal(await store.hasUnfinishedRun(session.id), false)
})

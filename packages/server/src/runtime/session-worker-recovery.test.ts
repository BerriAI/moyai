import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { after, it, type TestContext } from "node:test"
import { RunSchema, SessionSchema } from "@moyai/shared"
import { Client, Connection } from "@temporalio/client"
import { bundleWorkflowCode } from "@temporalio/worker"
import pg from "pg"
import { loadConfig } from "../config.js"
import { PostgresStore, type SessionCommand } from "../db/store.js"
import { RunnerDisconnected, type SessionOrchestrator } from "./lifecycle.js"
import { startSessionWorker } from "./temporal.js"

// Characterization tests for the Temporal glue: the session worker and the
// session workflow it runs. A real Temporal server and the real outbox deliver
// commands queued in PostgreSQL; only the orchestrator behind the activities is
// scripted, so each test states which recovery entry point the glue calls, how
// often, and with what, when a turn's worker or runner dies.
const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL
const temporalAddress = process.env.MOYAI_TEST_TEMPORAL_ADDRESS
const skip = !(databaseUrl && temporalAddress)

let workflowBundle: Promise<string> | undefined
let workflowBundleDir: string | undefined
function prebundledWorkflows(): Promise<string> {
  return workflowBundle ??= (async () => {
    const { code } = await bundleWorkflowCode({
      workflowsPath: fileURLToPath(new URL("./session-workflow.ts", import.meta.url)),
    })
    workflowBundleDir = await mkdtemp(join(tmpdir(), "moyai-worker-recovery-"))
    const codePath = join(workflowBundleDir, "session-workflow.bundle.js")
    await writeFile(codePath, code)
    return codePath
  })()
}
after(async () => {
  await workflowBundle?.catch(() => {})
  if (workflowBundleDir) await rm(workflowBundleDir, { recursive: true, force: true })
})

async function until<T>(fn: () => Promise<T | undefined> | T | undefined, timeout = 20_000): Promise<T> {
  const end = Date.now() + timeout
  do {
    const result = await fn()
    if (result !== undefined) return result
    await delay(25)
  } while (Date.now() < end)
  return assert.fail("Timed out waiting for the session worker")
}

/** What one attempt at a turn does: return to finish it, throw to fail the attempt. */
type Attempt = (signal: AbortSignal) => Promise<void> | void
const untilCancelled: Attempt = signal => new Promise<void>((_, reject) => {
  if (signal.aborted) reject(signal.reason)
  else signal.addEventListener("abort", () => reject(signal.reason), { once: true })
})

async function fixture(t: TestContext) {
  const database = `moyai_worker_recovery_${randomUUID().replaceAll("-", "")}`
  const admin = new pg.Pool({ connectionString: databaseUrl })
  const isolatedUrl = new URL(databaseUrl!)
  isolatedUrl.pathname = `/${database}`
  const sessionIds: string[] = []
  const lifetime = new AbortController()
  let store: PostgresStore | undefined
  let connection: Connection | undefined
  let client: Client | undefined
  let stopWorker: (() => Promise<void>) | undefined
  // Registered before anything can fail, so a setup error or a failed assertion
  // still releases every resource. Aborting `lifetime` first settles any turn a
  // test left blocked; otherwise the worker could not drain.
  t.after(async () => {
    lifetime.abort(new Error("Test finished"))
    try {
      for (const id of sessionIds) await client?.workflow.getHandle(id).terminate().catch(() => {})
      await stopWorker?.()
    } finally {
      try {
        await Promise.all([store?.close(), connection?.close()])
      } finally {
        try {
          await admin.query(`DROP DATABASE IF EXISTS "${database}"`)
        } finally {
          await admin.end()
        }
      }
    }
  })
  await admin.query(`CREATE DATABASE "${database}"`)
  const db = store = new PostgresStore(isolatedUrl.toString())
  await db.init()
  connection = await Connection.connect({ address: temporalAddress })
  const temporal = client = new Client({ connection })
  const testFinished = new Promise<never>((_, reject) => {
    lifetime.signal.addEventListener("abort", () => reject(lifetime.signal.reason), { once: true })
  })
  testFinished.catch(() => {})

  const scripts = new Map<string, Attempt[]>()
  const attempts: string[] = []
  const finished: string[] = []
  const cancelledAttempts: string[] = []
  const disconnected: Array<[string, string]> = []
  const interrupted: Array<[string, boolean]> = []
  const controls: string[] = []
  let stopFinalizes = false
  let running = 0
  let mostRunning = 0
  const orchestrator = {
    async recoverTurn(command: SessionCommand, signal: AbortSignal) {
      attempts.push(command.runId)
      const attempt = scripts.get(command.runId)?.shift()
      mostRunning = Math.max(mostRunning, ++running)
      const onCancel = () => cancelledAttempts.push(command.runId)
      signal.addEventListener("abort", onCancel, { once: true })
      try {
        await Promise.race([attempt?.(signal), testFinished])
        // The real orchestrator deletes a turn's commands when it records the outcome.
        await db.finishTurn(command.runId)
        finished.push(command.runId)
      } finally {
        signal.removeEventListener("abort", onCancel)
        running--
      }
    },
    async failDisconnectedTurn(command: SessionCommand, workerId: string) {
      disconnected.push([command.runId, workerId])
      await db.finishTurn(command.runId)
    },
    async failInterruptedTurn(command: SessionCommand, timedOut: boolean) {
      interrupted.push([command.runId, timedOut])
      await db.finishTurn(command.runId)
    },
    async deliverControl(command: SessionCommand) {
      controls.push(command.id)
      if (stopFinalizes) await db.finishTurn(command.runId)
      return stopFinalizes
    },
    async failClosedWorkflowTurn() {},
  } as unknown as SessionOrchestrator

  stopWorker = await startSessionWorker(
    loadConfig({
      DATABASE_URL: isolatedUrl.toString(),
      MOYAI_TEMPORAL_ADDRESS: temporalAddress,
      MOYAI_TEMPORAL_TASK_QUEUE: `test-${randomUUID()}`,
      MOYAI_TEMPORAL_WORKFLOW_BUNDLE: await prebundledWorkflows(),
    }),
    db, orchestrator,
    { fire: async () => assert.fail("Unexpected automation") } as never,
    {} as never,
    lifetime.signal,
  )
  assert.ok(stopWorker, "the session worker started")

  const now = () => new Date().toISOString()
  async function session() {
    const id = `sess-${randomUUID()}`
    await db.createSession(SessionSchema.parse({
      id, title: "Worker recovery", userId: "owner", harnessId: "claude-code", blueprintId: "default", modelId: "test",
      status: "idle", writerEpoch: 0, createdAt: now(), updatedAt: now(), lastActiveAt: now(),
    }))
    sessionIds.push(id)
    return id
  }
  /** Queue a turn the way admission does; the outbox signals it to the session workflow. */
  async function queueTurn(sessionId: string, ...script: Attempt[]) {
    const runId = `run-${randomUUID()}`
    scripts.set(runId, script)
    await db.createRun(RunSchema.parse({
      id: runId, sessionId, operationKey: `op-${runId}`, status: "queued", prompt: "Turn",
      harnessId: "claude-code", modelId: "test", writerEpoch: 0, startedAt: now(),
    }))
    await db.enqueue({ id: runId, sessionId, runId, kind: "turn" }, "owner", null)
    return runId
  }
  async function queueStop(sessionId: string, runId: string) {
    const id = `interrupt-${runId}`
    await db.enqueue({ id, sessionId, runId, kind: "interrupt" }, "owner", null)
    return id
  }
  /** The session workflow's history as event kinds, with the activity's name where the event concerns one. */
  async function history(sessionId: string) {
    const { events } = await temporal.workflow.getHandle(sessionId).fetchHistory()
    const activities = new Map<string, string>()
    return (events ?? []).map(event => {
      const scheduled = event.activityTaskScheduledEventAttributes
      if (scheduled) {
        const name = scheduled.activityType?.name ?? "unknown"
        activities.set(String(event.eventId), name)
        return `scheduled:${name}`
      }
      const completed = event.activityTaskCompletedEventAttributes
      if (completed) return `completed:${activities.get(String(completed.scheduledEventId))}`
      const cancelRequested = event.activityTaskCancelRequestedEventAttributes
      if (cancelRequested) return `cancelRequested:${activities.get(String(cancelRequested.scheduledEventId))}`
      return event.workflowTaskCompletedEventAttributes ? "workflowTaskCompleted" : "other"
    })
  }
  return {
    client: temporal, history, attempts, finished, cancelledAttempts, disconnected, interrupted, controls, session, queueTurn, queueStop,
    mostRunning: () => mostRunning,
    finalizeOnStop: () => { stopFinalizes = true },
  }
}

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

it("runs one session's queued turns one at a time, in order, each exactly once", { skip, timeout: 60_000 }, async t => {
  const { attempts, finished, mostRunning, session, queueTurn } = await fixture(t)
  const id = await session()
  const first = gate()
  const runs = [
    await queueTurn(id, () => first.promise),
    await queueTurn(id, () => delay(50)),
    await queueTurn(id),
  ]
  await until(() => attempts.length ? true : undefined)
  // The later turns were already signalled to the workflow; they must wait for the first.
  await delay(500)
  assert.deepEqual(attempts, [runs[0]])

  first.resolve()
  await until(() => finished.length === 3 ? true : undefined)
  assert.deepEqual(attempts, runs)
  assert.deepEqual(finished, runs)
  assert.equal(mostRunning(), 1)
})

it("retries a turn whose worker attempt fails until it succeeds, and keeps the failure text out of Temporal", { skip, timeout: 60_000 }, async t => {
  const { client, attempts, finished, disconnected, interrupted, session, queueTurn } = await fixture(t)
  const id = await session()
  const crash: Attempt = () => { throw new Error("provider-secret-detail") }
  const run = await queueTurn(id, crash, crash)
  const next = await queueTurn(id)

  await until(() => finished.length === 2 ? true : undefined)
  assert.deepEqual(attempts, [run, run, run, next], "the same turn was retried, then the next one ran")
  assert.deepEqual(finished, [run, next])
  assert.deepEqual(disconnected, [])
  assert.deepEqual(interrupted, [])
  const history = JSON.stringify(await client.workflow.getHandle(id).fetchHistory())
  assert.match(history, /Session activity interrupted/)
  assert.doesNotMatch(history, /provider-secret-detail/)
})

it("re-attaches a turn whose runner stream dropped, then fails it once as disconnected for the last worker that lost it", { skip, timeout: 60_000 }, async t => {
  const { attempts, finished, disconnected, interrupted, session, queueTurn } = await fixture(t)
  const id = await session()
  const drop = (workerId: string): Attempt => () => { throw new RunnerDisconnected(workerId) }
  const run = await queueTurn(id, drop("worker-1"), drop("worker-2"), drop("worker-3"), drop("worker-4"))
  const next = await queueTurn(id)

  await until(() => finished.length ? true : undefined)
  assert.deepEqual(attempts, [run, run, run, run, next], "one submission and three re-attachments, then the next turn")
  assert.deepEqual(disconnected, [[run, "worker-4"]])
  assert.deepEqual(interrupted, [])
  assert.deepEqual(finished, [next], "a turn declared disconnected is never attempted again")
})

it("a re-attachment that recovers the stream completes the turn without declaring it disconnected", { skip, timeout: 60_000 }, async t => {
  const { attempts, finished, disconnected, session, queueTurn } = await fixture(t)
  const id = await session()
  const run = await queueTurn(id, () => { throw new RunnerDisconnected("worker-1") })

  await until(() => finished.length ? true : undefined)
  assert.deepEqual(attempts, [run, run])
  assert.deepEqual(finished, [run])
  assert.deepEqual(disconnected, [])
})

it("a re-attachment interrupted by its worker returns to ordinary retries instead of failing the turn", { skip, timeout: 60_000 }, async t => {
  const { attempts, finished, disconnected, interrupted, session, queueTurn } = await fixture(t)
  const id = await session()
  const run = await queueTurn(id,
    () => { throw new RunnerDisconnected("worker-1") },
    () => { throw new Error("worker restarted during re-attachment") },
  )

  await until(() => finished.length ? true : undefined)
  assert.deepEqual(attempts, [run, run, run])
  assert.deepEqual(finished, [run])
  assert.deepEqual(disconnected, [])
  assert.deepEqual(interrupted, [])
})

it("delivers Stop while the turn is still running and keeps the turn going when Stop did not finalize it", { skip, timeout: 60_000 }, async t => {
  const { history, attempts, finished, controls, cancelledAttempts, interrupted, session, queueTurn, queueStop } = await fixture(t)
  const id = await session()
  const release = gate()
  const run = await queueTurn(id, () => release.promise)
  await until(() => attempts.length ? true : undefined)

  const stop = await queueStop(id, run)
  // Hold the turn until the workflow has acted on Stop's result, so a wrong cancellation cannot be missed.
  const decided = await until(async () => {
    const events = await history(id)
    const delivered = events.indexOf("completed:deliverControl")
    return delivered !== -1 && events.includes("workflowTaskCompleted", delivered) ? events : undefined
  })
  assert.deepEqual(controls, [stop], "the control bypassed the turn queue")
  assert.deepEqual(finished, [], "the turn was still in flight when Stop was delivered")
  assert.deepEqual(decided.filter(event => event.startsWith("cancelRequested")), [], "the workflow did not cancel the turn")

  release.resolve()
  await until(() => finished.length ? true : undefined)
  assert.deepEqual(attempts, [run])
  assert.deepEqual(cancelledAttempts, [])
  assert.deepEqual(interrupted, [])
})

it("a Stop that finalized the turn cancels its worker attempt without reporting an interrupted activity, and the next turn runs", { skip, timeout: 60_000 }, async t => {
  const { attempts, finished, controls, cancelledAttempts, disconnected, interrupted, session, queueTurn, queueStop, finalizeOnStop } = await fixture(t)
  finalizeOnStop()
  const id = await session()
  const run = await queueTurn(id, untilCancelled)
  await until(() => attempts.length ? true : undefined)

  const stop = await queueStop(id, run)
  await until(() => cancelledAttempts.length ? true : undefined)
  const next = await queueTurn(id)
  await until(() => finished.length ? true : undefined)

  assert.deepEqual(controls, [stop])
  assert.deepEqual(cancelledAttempts, [run])
  assert.deepEqual(attempts, [run, next], "the stopped turn was not retried")
  assert.deepEqual(finished, [next])
  assert.deepEqual(interrupted, [])
  assert.deepEqual(disconnected, [])
})

it("cancelling the session workflow mid-turn records that turn once as interrupted, not timed out", { skip, timeout: 60_000 }, async t => {
  const { client, attempts, finished, cancelledAttempts, disconnected, interrupted, session, queueTurn } = await fixture(t)
  const id = await session()
  const run = await queueTurn(id, untilCancelled)
  const queued = await queueTurn(id)
  await until(() => attempts.length ? true : undefined)
  const handle = client.workflow.getHandle(id)

  await handle.cancel()
  await until(async () => (await handle.describe()).status.name === "CANCELLED" ? true : undefined)
  await until(() => cancelledAttempts.length ? true : undefined)

  assert.deepEqual(interrupted, [[run, false]])
  assert.deepEqual(disconnected, [])
  assert.deepEqual(attempts, [run], "neither the cancelled turn nor the one queued behind it ran in the cancelled workflow")
  assert.deepEqual(finished, [])
  assert.ok(queued)
})

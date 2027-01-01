import assert from "node:assert/strict"
import { fork, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer as createHttpServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { after, it, type TestContext } from "node:test"
import { createRunnerApp } from "@moyai/runner"
import { runnerBindKeys } from "./runner-bind.fixture.js"
import type { Run, RunnerTurnRequest, Session, SessionEvent } from "@moyai/shared"
import { Client, Connection, defaultPayloadConverter, WorkflowNotFoundError } from "@temporalio/client"
import { bundleWorkflowCode, NativeConnection, Worker } from "@temporalio/worker"
import pg from "pg"
import { loadConfig } from "../config.js"
import { PostgresStore, type DeliveredTurn, type SessionCommand } from "../db/store.js"
import { SessionOrchestrator } from "./lifecycle.js"

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL
const temporalAddress = process.env.MOYAI_TEST_TEMPORAL_ADDRESS
const enabled = Boolean(databaseUrl && temporalAddress)

// Webpack-bundling the workflow code on every Worker.create dominates replica
// startup; bundle it once per test process and share the file with every fork.
let workflowBundle: Promise<string> | undefined
let workflowBundleDir: string | undefined
function prebundledWorkflows(): Promise<string> {
  return workflowBundle ??= (async () => {
    const { code } = await bundleWorkflowCode({
      workflowsPath: fileURLToPath(new URL("./session-workflow.ts", import.meta.url)),
    })
    workflowBundleDir = await mkdtemp(join(tmpdir(), "moyai-workflow-bundle-"))
    const codePath = join(workflowBundleDir, "session-workflow.bundle.js")
    await writeFile(codePath, code)
    return codePath
  })()
}

after(async () => {
  await workflowBundle?.catch(() => {})
  if (workflowBundleDir) await rm(workflowBundleDir, { recursive: true, force: true })
})

async function fixture(t: TestContext, holdFirstExecution = false, loseFirstResult = false, stallFirstStream = false,
  allocationGate?: Promise<void>, address = temporalAddress,
) {
  const database = `moyai_handoff_${randomUUID().replaceAll("-", "")}`
  const isolatedUrl = new URL(databaseUrl!)
  if (isolatedUrl.protocol === "socket:") isolatedUrl.searchParams.set("db", database)
  else isolatedUrl.pathname = `/${database}`
  const connectionString = isolatedUrl.toString()
  const admin = new pg.Pool({ connectionString: databaseUrl })
  try {
    await admin.query(`CREATE DATABASE "${database}"`)
  } catch (error) {
    await admin.end()
    throw error
  }
  const pool = new pg.Pool({ connectionString })
  const store = new PostgresStore(pool)
  const replicas: Array<() => Promise<void>> = []
  let connection: Connection | undefined
  let client: Client | undefined
  const sessionIds: string[] = []
  t.after(async () => {
    try {
      await Promise.all(replicas.map(stop => stop()))
      for (const id of sessionIds) {
        await client?.workflow.getHandle(id).terminate().catch(() => {})
      }
    } finally {
      try {
        await Promise.all([store.close(), connection?.close()])
      } finally {
        try {
          await admin.query(`DROP DATABASE "${database}"`)
        } finally {
          await admin.end()
        }
      }
    }
  })
  connection = await Connection.connect({ address })
  client = new Client({ connection })
  const queue = `test-${randomUUID()}`

  const executions: string[] = []
  const gateway = createHttpServer(async (req, res) => {
    if (req.url !== "/v1/chat/completions") {
      res.writeHead(404).end()
      return
    }
    req.resume()
    executions.push(String(req.headers["x-moyai-run-id"]))
    res.writeHead(200, { "content-type": "text/event-stream" })
    if (holdFirstExecution && executions.length === 1) {
      res.write('data: {"choices":[{"delta":{"content":"interrupted output"}}]}\n\n')
      return
    }
    res.end('data: {"choices":[{"delta":{"content":"fixture result"}}]}\n\ndata: [DONE]\n\n')
  })
  await new Promise<void>(resolve => gateway.listen(0, "127.0.0.1", resolve))
  t.after(() => { gateway.closeAllConnections(); gateway.close() })
  const gatewayPort = (gateway.address() as { port: number }).port
  const workspaceDir = await mkdtemp(join(tmpdir(), "moyai-temporal-test-"))
  const { privateKey, publicKey } = runnerBindKeys()
  const runner = createRunnerApp({ workspaceDir, computer: false, bindPublicKey: publicKey })
  const admissions: string[] = []
  const reattachments: string[] = []
  let closeStalledStream: (() => void) | undefined
  runner.addHook("preHandler", async (req, reply) => {
    if (req.method === "POST" && req.routeOptions.url === "/reset") await allocationGate
    if (req.method === "POST" && req.routeOptions.url === "/turns") {
      const turn = req.body as RunnerTurnRequest
      turn.harness.command = "fixture-gateway-direct"
      admissions.push(turn.runId)
      if (stallFirstStream && admissions.length === 1) {
        reply.hijack()
        reply.raw.writeHead(200, { "content-type": "application/x-ndjson" })
        reply.raw.write("\n")
        closeStalledStream = () => reply.raw.destroy()
      }
    }
  })
  runner.addHook("preHandler", async (req, reply) => {
    if (req.method === "GET" && req.routeOptions.url === "/turns/:runId/events") {
      const { runId } = req.params as { runId: string }
      reattachments.push(runId)
      if (loseFirstResult && runId === admissions[0]) {
        return reply.type("application/x-ndjson").send("\n")
      }
    }
  })
  let runnerAddress: Promise<string> | undefined
  t.after(async () => {
    closeStalledStream?.()
    await runner.close()
    await rm(workspaceDir, { recursive: true, force: true })
  })

  async function replica(crashBeforeAdmission = false, commandSequenceEnabled = false) {
    const runnerUrl = await (runnerAddress ??= runner.listen({ host: "127.0.0.1", port: 0 }))
    const child = fork(fileURLToPath(new URL("./temporal-replica.fixture.ts", import.meta.url)), {
      execArgv: ["--import", "tsx"],
      env: {
        ...process.env,
        MOYAI_TEST_DATABASE_URL: connectionString,
        MOYAI_TEST_TASK_QUEUE: queue,
        MOYAI_TEST_TEMPORAL_ADDRESS: address,
        MOYAI_TEMPORAL_COMMAND_SEQUENCE_ENABLED: commandSequenceEnabled ? "true" : undefined,
        MOYAI_TEST_RUNNER_URL: runnerUrl,
        MOYAI_RUNNER_BIND_PRIVATE_KEY: privateKey,
        MOYAI_TEST_GATEWAY_URL: `http://127.0.0.1:${gatewayPort}/v1`,
        MOYAI_TEST_CRASH_BEFORE_ADMISSION: String(crashBeforeAdmission),
        MOYAI_TEST_WORKFLOW_BUNDLE: await prebundledWorkflows(),
      },
    })
    const exited = once(child, "exit")
    replicas.push(async () => { child.kill("SIGKILL"); await exited })
    const url = await Promise.race([
      once(child, "message", { signal: AbortSignal.timeout(15_000) }).then(([message]) => (message as { url: string }).url),
      exited.then(result => assert.fail(`Replica exited at startup: ${result}`)),
    ])
    return { url, runnerUrl, exited, stop: () => { child.kill("SIGKILL"); return exited } }
  }

  async function createTurn(url: string) {
    const response = await fetch(`${url}/api/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ harnessId: "claude-code", modelId: "fixture-model", prompt: "Test turn" }),
      signal: AbortSignal.timeout(10_000),
    })
    assert.equal(response.status, 201)
    const { session, run } = await response.json() as { session: Session; run: Run }
    sessionIds.push(session.id)
    return { session, run }
  }

  return { store, pool, client, admissions, executions, reattachments, replica, createTurn, runner }
}

async function until<T>(fn: () => Promise<T | undefined>, timeout = 30_000): Promise<T> {
  const end = Date.now() + timeout
  do {
    const result = await fn()
    if (result !== undefined) return result
    await delay(50)
  } while (Date.now() < end)
  return assert.fail("Timed out waiting for Temporal turn")
}

async function strandedTurnFixture(t: TestContext, checkpoint?: { endpoint: string; release: () => Promise<void> }) {
  const store = new PostgresStore(databaseUrl!)
  t.after(() => store.close())
  await store.init()
  const sessions = new SessionOrchestrator(
    loadConfig({ DATABASE_URL: databaseUrl, MOYAI_TEMPORAL_ENABLED: "true" }),
    store,
    checkpoint ? {
      allocate: async () => assert.fail("Unexpected sandbox allocation"),
      release: checkpoint.release,
      checkActivity: async () => ({ activeTurns: 0, backgroundProcesses: 0, canRelease: true, writerEpoch: 0, sessionId: null }),
      status: () => assert.fail("Unexpected pool status probe"),
      close: async () => {},
    } : {} as never,
    checkpoint ? {
      getUploadUrl: async () => `${checkpoint.endpoint}/upload`,
      getDownloadUrl: async () => assert.fail("Unexpected checkpoint download"),
    } : {} as never,
    {} as never,
  )
  const session = await sessions.createSession({ userId: `handoff-${randomUUID()}`, title: "Temporal handoff" })
  t.after(async () => {
    const cleanup = new PostgresStore(databaseUrl!)
    try { await cleanup.deleteSession(session.id) } finally { await cleanup.close() }
  })

  const olderRun: Run = {
    id: `run-${randomUUID()}`,
    sessionId: session.id,
    operationKey: `op-${randomUUID()}`,
    status: "queued",
    prompt: "Older turn",
    harnessId: session.harnessId,
    modelId: session.modelId,
    sandboxId: session.sandboxId,
    writerEpoch: session.writerEpoch,
    traceId: null,
    error: null,
    startedAt: new Date(Date.now() - 1_000).toISOString(),
    finishedAt: null,
  }
  const newerRun: Run = {
    ...olderRun,
    id: `run-${randomUUID()}`,
    operationKey: `op-${randomUUID()}`,
    prompt: "Newer turn",
    startedAt: new Date().toISOString(),
  }
  const workflowRunId = randomUUID()
  const olderCommand: DeliveredTurn = { id: olderRun.id, sessionId: session.id, runId: olderRun.id, kind: "turn", workflowRunId }
  const newerCommand: DeliveredTurn = { id: newerRun.id, sessionId: session.id, runId: newerRun.id, kind: "turn", workflowRunId }
  await store.withSession(session.id, async tx => {
    await tx.createRun(olderRun)
    await tx.createRun(newerRun)
    await tx.enqueue(olderCommand, session.userId, session.teamId)
    await tx.enqueue(newerCommand, session.userId, session.teamId)
    await tx.updateRun(olderRun.id, { status: "running" })
    await tx.updateSession(session.id, { status: "running" })
  })
  for (const command of [olderCommand, newerCommand]) {
    assert.equal(await store.dispatchCommand(command, async () => workflowRunId), true)
    await store.markSubmitted(command.runId, null, false)
  }

  return { store, sessions, session, olderRun, newerRun, olderCommand, newerCommand }
}

for (const newerFirst of [true, false]) {
  it(`reflects the newest outcome after reconciling both stranded runs (${newerFirst ? "newer" : "older"} first)`,
    { skip: !databaseUrl }, async t => {
      const { store, sessions, session, olderRun, newerRun, olderCommand, newerCommand } = await strandedTurnFixture(t)
      const [first, last] = newerFirst ? [newerCommand, olderCommand] : [olderCommand, newerCommand]
      await sessions.failClosedWorkflowTurn(first, "TERMINATED")
      assert.equal((await store.getRun(first.runId))?.status, "failed")
      assert.equal((await store.getRun(last.runId))?.finishedAt, null)
      assert.equal((await store.getSession(session.id))?.status, "running")
      await sessions.failClosedWorkflowTurn(last, "TERMINATED")
      assert.equal((await store.getRun(olderRun.id))?.status, "failed")
      assert.equal((await store.getRun(newerRun.id))?.status, "failed")
      assert.equal((await store.getSession(session.id))?.status, "failed")
    })
}

it("finishes a checkpoint when the last stranded turn is reconciled during upload", { skip: !databaseUrl }, async t => {
  let released = false
  const runner = createHttpServer()
  t.after(() => { runner.closeAllConnections(); runner.close() })
  runner.listen(0, "127.0.0.1")
  await once(runner, "listening")
  const endpoint = `http://127.0.0.1:${(runner.address() as { port: number }).port}`
  const { store, sessions, session, olderCommand, newerCommand } = await strandedTurnFixture(t, {
    endpoint, release: async () => { released = true },
  })
  await sessions.failClosedWorkflowTurn(olderCommand, "TERMINATED")
  await store.updateSession(session.id, { status: "idle", sandboxId: "sandbox", sandboxEndpoint: endpoint })

  const duringUpload = once(runner, "request")
  const checkpoint = sessions.checkpointAndRelease(session.id)
  const [, response] = await duringUpload
  try {
    await sessions.failClosedWorkflowTurn(newerCommand, "TERMINATED")
    assert.equal((await store.getRun(newerCommand.runId))?.status, "failed")
    assert.equal((await store.getSession(session.id))?.status, "checkpointing")
  } finally {
    response.end()
    await checkpoint
  }
  const { checkpointKey } = await checkpoint
  const finalized = await store.getSession(session.id)
  assert.equal(finalized?.status, "paused")
  assert.equal(finalized.latestCheckpointKey, checkpointKey)
  assert.equal(released, true)
})

it("fails a running turn when its Temporal workflow is terminated without a terminal event", { skip: !enabled, timeout: 65_000 }, async t => {
  const { store, client, replica, createTurn } = await fixture(t, true)
  const a = await replica()
  const b = await replica()
  const { session, run } = await createTurn(a.url)
  await until(async () => (await store.listEvents(session.id)).find(event => event.runId === run.id && event.kind === "assistant_delta"))
  const workflow = client.workflow.getHandle(session.id)
  await workflow.terminate("Test termination before end of turn")
  assert.equal((await workflow.describe()).status.name, "TERMINATED")

  const path = `${b.url}/api/sessions/${session.id}`
  const updated = await until(async () => {
    const response = await fetch(path, { signal: AbortSignal.timeout(5_000) })
    assert.equal(response.status, 200)
    const snapshot = await response.json() as { runs: Run[] }
    const updated = snapshot.runs.find(value => value.id === run.id)
    assert.ok(updated)
    if (updated.finishedAt) return updated
  }, 40_000)
  assert.equal(updated.status, "failed")
  const events = (await store.listEvents(session.id)).filter(event => event.runId === run.id)
  assert.equal(events.filter(event => event.kind === "error" && event.payload.status === "failed").length, 1)
  assert.match(updated.error ?? "", /TERMINATED/)
})

it("does not overwrite the session status when reconciling a run older than a completed turn", { skip: !enabled, timeout: 65_000 }, async t => {
  const { store, client, replica, createTurn } = await fixture(t, true)
  const { url } = await replica()
  const { session, run } = await createTurn(url)
  await until(async () => (await store.listEvents(session.id)).find(event => event.runId === run.id && event.kind === "assistant_delta"))
  await store.withSession(session.id, async tx => {
    await tx.createRun({
      ...run, id: `run-${randomUUID()}`, operationKey: `op-${randomUUID()}`, status: "completed",
      startedAt: new Date(Date.parse(run.startedAt) + 1).toISOString(),
      finishedAt: new Date().toISOString(),
    })
    await tx.updateSession(session.id, { status: "idle" })
  })
  await client.workflow.getHandle(session.id).terminate("Test old workflow termination")

  const reconciled = await until(async () => {
    const current = await store.getRun(run.id)
    if (current?.finishedAt) return current
  }, 40_000)
  assert.equal(reconciled.status, "failed")
  assert.equal((await store.getSession(session.id))?.status, "idle")
})

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

it("another worker completes a turn after its submitter dies before runner admission", { skip: !enabled, timeout: 60_000 }, async t => {
  const { store, pool, admissions, executions, replica, createTurn } = await fixture(t)
  const a = await replica(true)
  const { session, run } = await createTurn(a.url)
  assert.deepEqual(await a.exited, [null, "SIGKILL"])
  assert.deepEqual(admissions, [], "A died before the runner received the POST")
  const { rows } = await pool.query("SELECT submitted, runner_cursor FROM session_commands WHERE id = $1", [run.id])
  assert.deepEqual(rows, [{ submitted: true, runner_cursor: 0 }])
  const b = await replica()
  assert.notEqual(a.url, b.url)
  const recovered = await until(async () => {
    const current = await store.getRun(run.id)
    return current?.finishedAt ? current : undefined
  })
  assert.equal(recovered.status, "completed", recovered.error ?? undefined)
  assert.deepEqual(admissions, [run.id], "only B submitted to the runner")
  assert.deepEqual(executions, [run.id], "the runner only executed the turn once")
  const output = (await store.listEvents(session.id)).filter((event: SessionEvent) => event.runId === run.id)
  for (const kind of ["user_message", "assistant_delta", "assistant_message"]) {
    assert.equal(output.filter(event => event.kind === kind).length, 1, kind)
  }
})

it("finalizes a turn when Temporal exhausts its heartbeat timeout retries", { skip: !enabled, timeout: 60_000 }, async t => {
  const { store, client, executions, replica, createTurn } = await fixture(t, true)
  const a = await replica()
  const { session, run } = await createTurn(a.url)
  const handle = client.workflow.getHandle(session.id)
  await until(async () => executions.includes(run.id) ? true : undefined)
  const pending = (await handle.describe()).raw.pendingActivities?.find(activity => activity.activityType?.name === "executeTurn")
  assert.ok(pending?.activityId)
  await client.workflowService.updateActivityOptions({
    namespace: "default",
    execution: { workflowId: session.id },
    id: pending.activityId,
    activityOptions: { retryPolicy: { maximumAttempts: 1 } },
    updateMask: { paths: ["retry_policy.maximum_attempts"] },
  })
  a.stop()
  await a.exited
  await replica()
  const failed = await until(async () => {
    const current = await store.getRun(run.id)
    return current?.finishedAt ? current : undefined
  })
  assert.equal(failed.status, "failed")
  assert.match(failed.error ?? "", /timed out.*retry/i)
  const history = await handle.fetchHistory()
  assert.ok(history.events?.some(event => event.activityTaskTimedOutEventAttributes), "Temporal recorded a real activity timeout")
})

it("persists a retryable error if reattachment after a worker crash never returns a terminal event", { skip: !enabled, timeout: 60_000 }, async t => {
  const { store, executions, reattachments, admissions, replica, createTurn } = await fixture(t, true, true)
  const a = await replica()
  const { session, run } = await createTurn(a.url)
  await until(async () => executions.includes(run.id) ? true : undefined)
  a.stop()
  await a.exited
  const b = await replica()
  const failed = await until(async () => {
    const current = await store.getRun(run.id)
    return current?.finishedAt ? current : undefined
  })
  assert.equal(failed.status, "failed")
  assert.match(failed.error ?? "", /runner result unavailable.*retry/i)
  const errors = (await store.listEvents(session.id)).filter(event => event.runId === run.id && event.kind === "error")
  assert.deepEqual(errors.map(event => event.payload.message), [failed.error])
  assert.ok(reattachments.includes(run.id))
  assert.deepEqual(admissions, [run.id], "reattach did not execute the failed turn again")
  const response = await fetch(b.url + `/api/sessions/${session.id}/messages`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ content: "Try again" }),
  })
  assert.equal(response.status, 202)
  const { run: next } = await response.json() as { run: Run }
  const completed = await until(async () => {
    const current = await store.getRun(next.id)
    return current?.finishedAt ? current : undefined
  })
  assert.equal(completed.status, "completed", completed.error ?? undefined)
})

it("Stop finalizes a durable turn when the runner says it already ended", { skip: !enabled, timeout: 45_000 }, async t => {
  const { store, executions, replica, createTurn } = await fixture(t, true, true)
  const a = await replica()
  const { session, run } = await createTurn(a.url)
  await until(async () => executions.includes(run.id) ? true : undefined)
  a.stop()
  await a.exited
  const interrupt = () => fetch(a.runnerUrl + `/turns/${run.id}/interrupt`, { method: "POST" }).then(res => res.json())
  assert.deepEqual(await interrupt(), { ok: true })
  await until(async () => {
  const state = await fetch(a.runnerUrl + "/activity").then(res => res.json()) as { activeTurns: number }
    return state.activeTurns === 0 ? true : undefined
  })
  assert.deepEqual(await interrupt(), { ok: false })
  const b = await replica()
  const stopped = await fetch(b.url + `/api/sessions/${session.id}/interrupt`, { method: "POST" })
  assert.equal(stopped.status, 200)
  assert.deepEqual(await stopped.json(), { ok: true })
  const finished = await until(async () => {
    const current = await store.getRun(run.id)
    return current?.finishedAt ? current : undefined
  })
  assert.equal(finished.status, "interrupted")
  const events = (await store.listEvents(session.id)).filter(event => event.runId === run.id && event.payload.status === "interrupted")
  assert.equal(events.length, 1)
})

it("Stop releases a stalled stream when the runner has no active turn", { skip: !enabled, timeout: 30_000 }, async t => {
  const { store, admissions, replica, createTurn } = await fixture(t, false, false, true)
  const worker = await replica()
  const { session, run } = await createTurn(worker.url)
  await until(async () => admissions.includes(run.id) ? true : undefined)
  const path = worker.url + `/api/sessions/${session.id}`
  const stopped = await fetch(path + "/interrupt", { method: "POST", signal: AbortSignal.timeout(5_000) })
  assert.deepEqual(await stopped.json(), { ok: true })
  await until(async () => (await store.getRun(run.id))?.status === "interrupted" ? true : undefined, 5_000)

  const next = await fetch(path + "/messages", {
    method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(5_000),
    body: JSON.stringify({ content: "Follow-up" }),
  })
  assert.equal(next.status, 202)
  const { run: second } = await next.json() as { run: Run }
  await until(async () => admissions.includes(second.id) ? true : undefined, 8_000)
  const completed = await until(async () => {
    const current = await store.getRun(second.id)
    return current?.finishedAt ? current : undefined
  }, 8_000)
  assert.equal(completed.status, "completed", completed.error ?? undefined)
  assert.equal((await store.getRun(run.id))?.status, "interrupted")
})

it("Stop preserves a completed result still in flight from the runner", { skip: !enabled, timeout: 30_000 }, async t => {
  const { store, runner, replica, createTurn } = await fixture(t)
  const terminal = gate()
  const flush = gate()
  t.after(() => flush.resolve())
  runner.addHook("preHandler", async (req, reply) => {
    if (req.method !== "POST" || req.routeOptions.url !== "/turns") return
    const raw = reply.raw
    const write = raw.write.bind(raw)
    const end = raw.end.bind(raw)
    t.mock.method(raw, "write", (line: string) => {
      if (!line.includes('"type":"complete"') && !line.includes('"type":"native_session"')) return write(line)
      if (line.includes('"type":"complete"')) terminal.resolve()
      void flush.promise.then(() => write(line))
      return true
    })
    t.mock.method(raw, "end", () => {
      void flush.promise.then(() => end())
      return raw
    })
  })
  const worker = await replica()
  const { run, session } = await createTurn(worker.url)
  await terminal.promise
  const state = await fetch(worker.runnerUrl + "/activity").then(res => res.json()) as { activeTurns: number }
  assert.equal(state.activeTurns, 0)
  const stopped = await fetch(worker.url + `/api/sessions/${session.id}/interrupt`, { method: "POST" })
  assert.deepEqual(await stopped.json(), { ok: true })
  const finished = await until(async () => {
    const current = await store.getRun(run.id)
    return current?.finishedAt ? current : undefined
  }, 8_000)
  assert.equal(
    (await store.getSession(session.id))?.nativeSessionId, `native-${session.id}`,
    "Stop committed the completion without the native session id the activity had not persisted yet",
  )
  flush.resolve()
  assert.equal(finished.status, "completed")
  const results = (await store.listEvents(session.id)).filter(event => event.runId === run.id && event.kind === "assistant_message")
  assert.deepEqual(results.map(event => event.payload.text), ["fixture result"])
})

it("a timed-out activity retries a rejected runner fence before finalizing", { skip: !enabled, timeout: 60_000 }, async t => {
  const { store, client, executions, runner, replica, createTurn } = await fixture(t, true)
  let attempts = 0
  const allowFence = gate()
  t.after(() => allowFence.resolve())
  runner.addHook("preHandler", async (req, reply) => {
    if (req.routeOptions.url !== "/turns/:runId/interrupt") return
    if (++attempts === 1) return reply.code(503).send({ error: "Runner fence unavailable" })
    await allowFence.promise
  })
  const a = await replica()
  const { session, run } = await createTurn(a.url)
  await until(async () => executions.includes(run.id) ? true : undefined)
  const handle = client.workflow.getHandle(session.id)
  const pending = (await handle.describe()).raw.pendingActivities?.find(activity => activity.activityType?.name === "executeTurn")
  assert.ok(pending?.activityId)
  await client.workflowService.updateActivityOptions({
    namespace: "default",
    execution: { workflowId: session.id },
    id: pending.activityId,
    activityOptions: { retryPolicy: { maximumAttempts: 1 } },
    updateMask: { paths: ["retry_policy.maximum_attempts"] },
  })
  a.stop()
  await a.exited
  await replica()
  await until(async () => {
    const current = await store.getRun(run.id)
    if (attempts >= 2 || current?.finishedAt) return true
  })
  assert.equal((await store.getRun(run.id))?.status, "running")
  allowFence.resolve()
  const finished = await until(async () => {
    const current = await store.getRun(run.id)
    return current?.finishedAt ? current : undefined
  })
  assert.equal(finished.status, "failed")
  assert.match(finished.error ?? "", /timed out/)
})

it("a delivered Stop retries against a replacement binding", { skip: !enabled, timeout: 30_000 }, async t => {
  const { store, runner, admissions, replica, createTurn } = await fixture(t, false, false, true)
  let attempts = 0
  runner.addHook("preHandler", async req => {
    if (req.routeOptions.url !== "/turns/:runId/interrupt" || ++attempts !== 1) return
    await store.withSession(session.id, async (tx, current) => {
      const writerEpoch = current.writerEpoch + 1
      await tx.updateSession(session.id, { writerEpoch })
      await tx.updateRun(run.id, { writerEpoch })
    })
  })
  const worker = await replica()
  const { session, run } = await createTurn(worker.url)
  await until(async () => admissions.includes(run.id) ? true : undefined)
  const stopped = await fetch(worker.url + `/api/sessions/${session.id}/interrupt`, { method: "POST" })
  assert.deepEqual(await stopped.json(), { ok: true })
  await until(async () => attempts >= 2 ? true : undefined, 8_000)
  await until(async () => (await store.getRun(run.id))?.status === "interrupted" ? true : undefined, 8_000)
})

it("a Stop fenced before admission is not mistaken for a runner disconnection", { skip: !enabled, timeout: 30_000 }, async t => {
  const { store, runner, admissions, reattachments, executions, replica, createTurn } = await fixture(t)
  const admit = gate()
  const acknowledge = gate()
  t.after(() => { admit.resolve(); acknowledge.resolve() })
  runner.addHook("preHandler", async req => {
    if (req.method === "POST" && req.routeOptions.url === "/turns") await admit.promise
  })
  runner.addHook("onSend", async (req, _reply, payload) => {
    if (req.routeOptions.url === "/turns/:runId/interrupt") {
      admit.resolve()
      await acknowledge.promise
    }
    return payload
  })
  const worker = await replica()
  const { session, run } = await createTurn(worker.url)
  await until(async () => admissions.includes(run.id) ? true : undefined)
  const stopped = await fetch(worker.url + `/api/sessions/${session.id}/interrupt`, { method: "POST" })
  assert.deepEqual(await stopped.json(), { ok: true })
  const finished = await until(async () => {
    const current = await store.getRun(run.id)
    return current?.finishedAt ? current : undefined
  }, 8_000)
  acknowledge.resolve()
  assert.equal(finished.status, "interrupted")
  assert.deepEqual(reattachments, [])
  assert.deepEqual(executions, [])
})

async function freePort() {
  const reserver = createHttpServer().listen(0, "127.0.0.1")
  await once(reserver, "listening")
  const { port } = reserver.address() as { port: number }
  await new Promise<void>((resolve, reject) => reserver.close(error => error ? reject(error) : resolve()))
  return port
}

// Starts a private Temporal dev server and returns it running. A port can only
// be probed, not held, for the server: another process may take it between the
// probe and the server's bind, and the dev server picks its internal ports the
// same way. Both races end in an immediate exit, so a start that exits is
// retried: on a fresh port before any client knows the address, on the same
// port for a restart.
async function disposableTemporal(t: TestContext, ...options: string[]) {
  const binary = process.env.RUNNER_TEMP ? join(process.env.RUNNER_TEMP, "temporal") : "temporal"
  async function attempt(port: number) {
    const child = spawn(binary, ["server", "start-dev", "--headless", "--port", String(port), ...options], { stdio: ["ignore", "ignore", "pipe"] })
    let stderr = ""
    child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-2_000) })
    const exited = once(child, "exit")
    // "close" follows "exit" once the stderr pipe has drained.
    const closed = once(child, "close")
    const stop = () => { child.kill("SIGKILL"); return exited }
    t.after(stop)
    const started = await Promise.race([
      until(async () => {
        const connection = await Connection.connect({ address: `127.0.0.1:${port}`, connectTimeout: 200 }).catch(() => undefined)
        if (connection) {
          await connection.close()
          return true
        }
      }, 8_000),
      exited.then(() => false),
    ])
    return started ? { stop } : { failure: `Temporal exited at startup: ${await closed}\n${stderr}` }
  }
  async function start(choosePort: () => number | Promise<number>) {
    let failure = ""
    for (let tries = 0; tries < 5; tries++) {
      const port = await choosePort()
      const result = await attempt(port)
      if (result.stop) return { port, stop: result.stop }
      failure = result.failure
      await delay(100 * tries)
    }
    return assert.fail(failure)
  }
  const { port, stop: stopTemporal } = await start(freePort)
  const startTemporal = async () => (await start(() => port)).stop
  return { address: `127.0.0.1:${port}`, stopTemporal, startTemporal }
}

it("recovers the same allocating turn after its Temporal workflow is lost", { skip: !enabled, timeout: 60_000 }, async t => {
  const { address, stopTemporal, startTemporal } = await disposableTemporal(t)
  let freeCapacity!: () => void
  const capacity = new Promise<void>(resolve => { freeCapacity = resolve })
  t.after(() => freeCapacity())
  const { store, pool, client, admissions, executions, replica, createTurn } = await fixture(t, false, false, false, capacity, address)
  const a = await replica()
  const { session, run } = await createTurn(a.url)
  await until(async () => {
    const { rows: [state] } = await pool.query(
      `SELECT c.delivered, c.submitted, s.status FROM session_commands c
       JOIN sessions s ON s.id = c.session_id WHERE c.id = $1`, [run.id],
    )
    return state?.delivered && !state.submitted && state.status === "allocating" ? state : undefined
  }, 4_000)
  const handle = client.workflow.getHandle(session.id)
  const original = await handle.describe()
  await a.stop()
  await stopTemporal()
  await startTemporal()
  await assert.rejects(handle.describe(), WorkflowNotFoundError)
  await Promise.all([replica(), replica()])
  freeCapacity()
  const recovered = await until(async () => {
    const current = await store.getRun(run.id)
    return current?.finishedAt ? current : undefined
  }, 20_000)
  assert.equal(recovered.status, "completed", recovered.error ?? undefined)
  assert.deepEqual(admissions, [run.id])
  assert.deepEqual(executions, [run.id])
  assert.notEqual((await handle.describe()).runId, original.runId)
  const history = await handle.fetchHistory()
  assert.equal(history.events?.filter(event => event.workflowExecutionSignaledEventAttributes?.signalName === "sessionCommand").length, 1)
})

it("replays a closed workflow's unsubmitted turn without failing it", { skip: !enabled, timeout: 60_000 }, async t => {
  let freeCapacity!: () => void
  const capacity = new Promise<void>(resolve => { freeCapacity = resolve })
  t.after(() => freeCapacity())
  const { store, pool, client, admissions, executions, replica, createTurn } = await fixture(t, false, false, false, capacity)
  const a = await replica()
  const { session, run } = await createTurn(a.url)
  await until(async () => {
    const { rows: [state] } = await pool.query(
      `SELECT c.delivered, c.submitted, s.status FROM session_commands c
       JOIN sessions s ON s.id = c.session_id WHERE c.id = $1`, [run.id],
    )
    return state?.delivered && !state.submitted && state.status === "allocating" ? state : undefined
  }, 4_000)
  const handle = client.workflow.getHandle(session.id)
  const original = await handle.describe()
  assert.equal(original.status.name, "RUNNING")
  await a.stop()
  await client.workflow.getHandle(session.id, original.runId).terminate()
  assert.equal((await handle.describe()).status.name, "TERMINATED")
  await replica()
  freeCapacity()
  const recovered = await until(async () => {
    const current = await store.getRun(run.id)
    return current?.finishedAt ? current : undefined
  }, 20_000)
  assert.equal(recovered.status, "completed", recovered.error ?? undefined)
  assert.deepEqual(admissions, [run.id])
  assert.deepEqual(executions, [run.id])
  const replacement = await handle.describe()
  assert.equal((await store.listEvents(session.id)).some(event =>
    event.runId === run.id && event.kind === "error" && event.payload.status === "failed"), false)
  assert.notEqual(replacement.runId, original.runId)
  assert.equal(replacement.status.name, "RUNNING")
})

it("replays a closed workflow's unsubmitted turn before a newer turn", { skip: !enabled, timeout: 60_000 }, async t => {
  const capacity = gate()
  t.after(() => capacity.resolve())
  const { store, pool, client, admissions, executions, replica, createTurn } = await fixture(t, false, false, false, capacity.promise)
  const a = await replica()
  const { session, run: first } = await createTurn(a.url)
  await until(async () => {
    const { rows: [state] } = await pool.query(
      `SELECT c.delivered, c.submitted, s.status FROM session_commands c
       JOIN sessions s ON s.id = c.session_id WHERE c.id = $1`, [first.id],
    )
    return state?.delivered && !state.submitted && state.status === "allocating" ? state : undefined
  }, 4_000)
  const handle = client.workflow.getHandle(session.id)
  const original = await handle.describe()
  await a.stop()
  await client.workflow.getHandle(session.id, original.runId).terminate()
  assert.equal((await handle.describe()).status.name, "TERMINATED")
  await pool.query("UPDATE session_commands SET delivered_at = now() WHERE id = $1", [first.id])
  const b = await replica(false, true)
  const response = await fetch(`${b.url}/api/sessions/${session.id}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ content: "Second turn" }),
    signal: AbortSignal.timeout(10_000),
  })
  assert.equal(response.status, 202)
  const { run: second } = await response.json() as { run: Run }
  const firstSignal = await until(async () => {
    const replacement = await handle.describe()
    if (replacement.runId === original.runId) return undefined
    const history = await client.workflow.getHandle(session.id, replacement.runId).fetchHistory()
    const signal = history.events?.find(event =>
      event.workflowExecutionSignaledEventAttributes?.signalName === "sessionCommand")
    const payloads = signal?.workflowExecutionSignaledEventAttributes?.input?.payloads
    if (!payloads?.[0]) return
    assert.equal(payloads.length, 2)
    return defaultPayloadConverter.fromPayload<SessionCommand>(payloads[0])
  }, 20_000)
  assert.equal(firstSignal.runId, first.id, "the replacement workflow must receive the original turn first")
  const replacement = await handle.describe()
  const secondDelivery = await until(async () => {
    const { rows: [state] } = await pool.query(
      `SELECT second.workflow_run_id, first.submitted AS first_submitted
       FROM session_commands second JOIN session_commands first ON first.id = $1
       WHERE second.id = $2 AND second.delivered`, [first.id, second.id],
    )
    return state
  }, 10_000)
  assert.equal(secondDelivery.workflow_run_id, replacement.runId)
  assert.equal(secondDelivery.first_submitted, false)
  capacity.resolve()
  for (const run of [first, second]) {
    const finished = await until(async () => {
      const current = await store.getRun(run.id)
      return current?.finishedAt ? current : undefined
    }, 20_000)
    assert.equal(finished.status, "completed", finished.error ?? undefined)
  }
  assert.deepEqual(admissions, [first.id, second.id])
  assert.deepEqual(executions, [first.id, second.id])
})

it("replays a delivered Stop with the unsubmitted turn from a closed workflow", { skip: !enabled, timeout: 60_000 }, async t => {
  const capacity = gate()
  t.after(() => capacity.resolve())
  const { store, pool, client, replica, createTurn } = await fixture(t, true, false, false, capacity.promise)
  const a = await replica()
  const { session, run } = await createTurn(a.url)
  await until(async () => {
    const { rows: [state] } = await pool.query(
      `SELECT c.delivered, c.submitted, s.status FROM session_commands c
       JOIN sessions s ON s.id = c.session_id WHERE c.id = $1`, [run.id],
    )
    return state?.delivered && !state.submitted && state.status === "allocating" ? state : undefined
  }, 4_000)
  const stopped = await fetch(`${a.url}/api/sessions/${session.id}/interrupt`, {
    method: "POST",
    signal: AbortSignal.timeout(10_000),
  })
  assert.equal(stopped.status, 200)
  assert.deepEqual(await stopped.json(), { ok: true })
  const handle = client.workflow.getHandle(session.id)
  const original = await handle.describe()
  const stopId = `interrupt-${run.id}`
  const delivery = await until(async () => {
    const { rows: [state] } = await pool.query(
      "SELECT workflow_run_id FROM session_commands WHERE id = $1 AND delivered", [stopId],
    )
    return state
  }, 4_000)
  assert.equal(delivery.workflow_run_id, original.runId)
  await a.stop()
  await client.workflow.getHandle(session.id, original.runId).terminate()
  await pool.query("UPDATE session_commands SET delivered_at = now() - interval '10 seconds' WHERE id = $1", [run.id])
  await replica()
  capacity.resolve()
  const finished = await until(async () => {
    const current = await store.getRun(run.id)
    return current?.finishedAt ? current : undefined
  }, 15_000)
  assert.equal(finished.status, "interrupted")
  const replacement = await handle.describe()
  assert.notEqual(replacement.runId, original.runId)
  const history = await client.workflow.getHandle(session.id, replacement.runId).fetchHistory()
  const commands = (history.events ?? []).flatMap(event => {
    const signal = event.workflowExecutionSignaledEventAttributes
    const payload = signal?.input?.payloads?.[0]
    return signal?.signalName === "sessionCommand" && payload
      ? [defaultPayloadConverter.fromPayload<SessionCommand>(payload).id] : []
  })
  assert.deepEqual(commands, [run.id, stopId])
})

async function replaySignalRetryAfterContinueAsNew(t: TestContext, deduplicate: boolean, sequenceOnRetry = false) {
  const { address } = await disposableTemporal(t, "--dynamic-config-value", "limit.historyCount.suggestContinueAsNew=20")
  const connection = await Connection.connect({ address })
  const native = await NativeConnection.connect({ address })
  const finishedFirst = gate()
  const finishedSecond = gate()
  const executed: string[] = []
  const taskQueue = `test-${randomUUID()}`
  const workflowId = `sess-${randomUUID()}`
  const command = (id: string): SessionCommand => ({ id, sessionId: workflowId, runId: id, kind: "turn" })
  const workflowsPath = fileURLToPath(new URL("./session-workflow.ts", import.meta.url))
  const worker = await Worker.create({
    connection: native,
    taskQueue,
    workflowBundle: { codePath: await prebundledWorkflows() },
    patchActivationCallback: deduplicate ? undefined : () => false,
    activities: {
      async executeTurn(turn: SessionCommand) {
        executed.push(turn.id)
        if (turn.id === "first") await finishedFirst.promise
        if (turn.id === "second") await finishedSecond.promise
      },
    },
  })
  const client = new Client({ connection })
  const handle = client.workflow.getHandle(workflowId)
  let sequenceEnabled = !sequenceOnRetry
  const signal = (turn: SessionCommand, seq: string) => ({
    namespace: "default",
    requestId: turn.id,
    signalName: "sessionCommand",
    input: { payloads: sequenceEnabled
      ? [defaultPayloadConverter.toPayload(turn), defaultPayloadConverter.toPayload(seq)]
      : [defaultPayloadConverter.toPayload(turn)] },
  })
  try {
    await worker.runUntil(async () => {
      try {
        const { input: signalInput, ...first } = signal(command("first"), "1")
        const { runId: original } = await client.workflowService.signalWithStartWorkflowExecution({
          ...first, signalInput, workflowId, taskQueue: { name: taskQueue }, workflowType: { name: "sessionWorkflow" },
        })
        await until(async () => executed.includes("first") ? true : undefined, 5_000)
        const sendSecond = async () => {
          await client.workflowService.signalWorkflowExecution({
            ...signal(command("second"), "2"), workflowExecution: { workflowId, runId: original },
          })
          if (sequenceOnRetry) throw new Error("Lost acknowledgement after Temporal accepted the signal")
        }
        if (sequenceOnRetry) await assert.rejects(sendSecond, /Lost acknowledgement/)
        else await sendSecond()
        for (let i = 0; i < 20; i++) {
          await client.workflowService.signalWorkflowExecution({
            ...signal({ ...command(`filler-${i}`), sessionId: "other-session" }, "3"),
            workflowExecution: { workflowId, runId: original },
          })
        }
        finishedFirst.resolve()
        const successor = await until(async () => {
          const { runId } = await handle.describe()
          return runId === original ? undefined : runId
        }, 10_000)
        sequenceEnabled = true
        await client.workflowService.signalWorkflowExecution({
          ...signal(command("second"), "2"), workflowExecution: { workflowId, runId: successor },
        })
        await client.workflowService.signalWorkflowExecution({
          ...signal(command("third"), "3"), workflowExecution: { workflowId, runId: successor },
        })
        finishedSecond.resolve()
        await until(async () => executed.includes("third") ? true : undefined, 10_000)
        assert.deepEqual(executed, deduplicate ? ["first", "second", "third"] : ["first", "second", "second", "third"])
        const successorHandle = client.workflow.getHandle(workflowId, successor)
        const history = await until(async () => {
          const history = await successorHandle.fetchHistory()
          if (history.events?.some(event => event.timerStartedEventAttributes || event.workflowExecutionContinuedAsNewEventAttributes)) {
            return history
          }
        }, 10_000)
        await Worker.runReplayHistory({ workflowsPath }, history, workflowId)
      } finally {
        finishedFirst.resolve()
        finishedSecond.resolve()
      }
    })
  } finally {
    await handle.terminate().catch(() => {})
    await connection.close()
    await native.close()
  }
}

it("does not execute a queued command twice when its signal is retried after continue-as-new", { skip: !enabled, timeout: 45_000 },
  t => replaySignalRetryAfterContinueAsNew(t, true))

it("replays a history that scheduled a duplicate before the deduplication patch", { skip: !enabled, timeout: 45_000 },
  t => replaySignalRetryAfterContinueAsNew(t, false))

it("deduplicates a sequenced retry of a legacy signal across continue-as-new", { skip: !enabled, timeout: 45_000 },
  t => replaySignalRetryAfterContinueAsNew(t, true, true))

it("replays a history that accepted a sequenced retry of a legacy signal before the patch", { skip: !enabled, timeout: 45_000 },
  t => replaySignalRetryAfterContinueAsNew(t, false, true))

it("a running worker reconnects and executes turns after Temporal restarts", { skip: !enabled, timeout: 60_000 }, async t => {
  const { address, stopTemporal, startTemporal } = await disposableTemporal(t)
  const { store, client, replica, createTurn } = await fixture(t, false, false, false, undefined, address)
  const a = await replica()
  await stopTemporal()
  const during = await createTurn(a.url)
  await startTemporal()
  const recovered = await until(async () => {
    const current = await store.getRun(during.run.id)
    return current?.finishedAt ? current : undefined
  })
  assert.equal(recovered.status, "completed", recovered.error ?? undefined)
  assert.equal((await client.workflow.getHandle(during.session.id).describe()).status.name, "RUNNING")
})
it("two replicas share turn and interrupt signals in order and stream the committed events", { skip: !enabled, timeout: 45_000 }, async t => {
  const { client, admissions, executions, replica, createTurn } = await fixture(t, true)
  const a = await replica()
  const b = await replica()
  const { session, run } = await createTurn(a.url)
  const path = `/api/sessions/${session.id}`
  const abort = new AbortController()
  t.after(() => abort.abort())
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(20_000)])
  const response = await fetch(b.url + path + "/events", { signal })
  assert.equal(response.status, 200)
  const events: SessionEvent[] = []
  const streamed = (async () => {
    let buffer = ""
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
    try {
      for (;;) {
        const frame = await reader.read()
        if (frame.done) return
        buffer += frame.value
        let end: number
        while ((end = buffer.indexOf("\n\n")) !== -1) {
          const data = buffer.slice(0, end).split("\n").find(line => line.startsWith("data: "))
          buffer = buffer.slice(end + 2)
          if (data) events.push(JSON.parse(data.slice(6)) as SessionEvent)
        }
      }
    } finally {
      reader.releaseLock()
    }
  })()
  void streamed.catch(() => {})

  try {
    await until(async () => events.find(event => event.runId === run.id && event.kind === "assistant_delta"), 10_000)
    const interrupt = await fetch(b.url + path + "/interrupt", { method: "POST", signal })
    assert.equal(interrupt.status, 200)
    assert.deepEqual(await interrupt.json(), { ok: true })
    const next = await fetch(a.url + path + "/messages", {
      method: "POST", headers: { "content-type": "application/json" }, signal,
      body: JSON.stringify({ content: "Second turn" }),
    })
    assert.equal(next.status, 202)
    const { run: second } = await next.json() as { run: Run }
    await until(async () => events.find(event => event.runId === second.id && event.kind === "assistant_message"), 10_000)
    assert.equal(events.filter(event => event.runId === run.id && event.payload.status === "interrupted").length, 1)
    assert.equal(events.filter(event => event.runId === second.id && event.kind === "assistant_message").length, 1)
    assert.ok(events.every((event, i) => i === 0 || event.seq > events[i - 1].seq), "SSE sequences advance without duplicates")
    assert.deepEqual(admissions, [run.id, second.id])
    assert.deepEqual(executions, [run.id, second.id])
    const history = await client.workflow.getHandle(session.id).fetchHistory()
    const commands = (history.events ?? []).flatMap(event => {
      const attributes = event.workflowExecutionSignaledEventAttributes
      const payload = attributes?.input?.payloads?.[0]
      if (attributes?.signalName !== "sessionCommand" || !payload) return []
      assert.equal(attributes.input?.payloads?.length, 1)
      return [defaultPayloadConverter.fromPayload<SessionCommand>(payload)]
    })
    assert.deepEqual(commands, [
      { id: run.id, sessionId: session.id, runId: run.id, kind: "turn" },
      { id: `interrupt-${run.id}`, sessionId: session.id, runId: run.id, kind: "interrupt" },
      { id: second.id, sessionId: session.id, runId: second.id, kind: "turn" },
    ])
  } finally {
    abort.abort()
    await streamed.catch(() => {})
  }
})

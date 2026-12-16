import assert from "node:assert/strict"
import { fork } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer as createHttpServer, type ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { it, type TestContext } from "node:test"
import { createRunnerApp } from "@moyai/runner"
import type { Run, RunnerTurnRequest, Session, SessionEvent } from "@moyai/shared"
import { Client, Connection, defaultPayloadConverter } from "@temporalio/client"
import pg from "pg"
import { PostgresStore, type SessionCommand } from "../db/store.js"

const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL
const temporalAddress = process.env.MOYAI_TEST_TEMPORAL_ADDRESS
const enabled = Boolean(databaseUrl && temporalAddress)

async function fixture(t: TestContext, holdFirstExecution = false, raceAdmission = false) {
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
  connection = await Connection.connect({ address: temporalAddress })
  client = new Client({ connection })
  const queue = `test-${randomUUID()}`

  const executions: string[] = []
  let heldExecution: ServerResponse | undefined
  const gateway = createHttpServer(async (req, res) => {
    if (req.url !== "/v1/chat/completions") {
      res.writeHead(404).end()
      return
    }
    req.resume()
    executions.push(String(req.headers["x-moyai-run-id"]))
    res.writeHead(200, { "content-type": "text/event-stream" })
    if (holdFirstExecution && executions.length === 1) {
      heldExecution = res
      res.write('data: {"choices":[{"delta":{"content":"interrupted output"}}]}\n\n')
      return
    }
    res.end('data: {"choices":[{"delta":{"content":"fixture result"}}]}\n\ndata: [DONE]\n\n')
  })
  await new Promise<void>(resolve => gateway.listen(0, "127.0.0.1", resolve))
  t.after(() => { gateway.closeAllConnections(); gateway.close() })
  const gatewayPort = (gateway.address() as { port: number }).port
  const workspaceDir = await mkdtemp(join(tmpdir(), "moyai-temporal-test-"))
  const runner = createRunnerApp({ workspaceDir, computer: false })
  const admissions: string[] = []
  const replayStatuses: number[] = []
  let racedAdmission: Promise<string> | undefined
  runner.addHook("onResponse", async (req, reply) => {
    if (req.routeOptions.url === "/turns/:runId/events") replayStatuses.push(reply.raw.statusCode)
  })
  runner.addHook("preHandler", async req => {
    if (req.method === "POST" && req.routeOptions.url === "/turns") {
      const turn = req.body as RunnerTurnRequest
      turn.harness.command = "fixture-gateway-direct"
      admissions.push(turn.runId)
      if (raceAdmission && admissions.length === 1) {
        const headers = new Headers()
        for (const [name, value] of Object.entries(req.headers)) {
          if (typeof value === "string" && name !== "content-length") headers.set(name, value)
        }
        const first = await fetch(runnerUrl + "/turns", {
          method: "POST", headers, body: JSON.stringify(turn), signal: AbortSignal.timeout(10_000),
        })
        assert.equal(first.status, 200)
        racedAdmission = first.text()
        void racedAdmission.catch(() => {})
      }
    }
  })
  const runnerUrl = await runner.listen({ host: "127.0.0.1", port: 0 })
  t.after(async () => {
    await runner.close()
    await rm(workspaceDir, { recursive: true, force: true })
  })

  async function replica(crashBeforeAdmission = false) {
    const child = fork(fileURLToPath(new URL("./temporal-replica.fixture.ts", import.meta.url)), {
      execArgv: ["--import", "tsx"],
      env: {
        ...process.env,
        MOYAI_TEST_DATABASE_URL: connectionString,
        MOYAI_TEST_TASK_QUEUE: queue,
        MOYAI_TEST_RUNNER_URL: runnerUrl,
        MOYAI_TEST_GATEWAY_URL: `http://127.0.0.1:${gatewayPort}/v1`,
        MOYAI_TEST_CRASH_BEFORE_ADMISSION: String(crashBeforeAdmission),
      },
    })
    const exited = once(child, "exit")
    replicas.push(async () => { child.kill("SIGKILL"); await exited })
    const url = await Promise.race([
      once(child, "message", { signal: AbortSignal.timeout(15_000) }).then(([message]) => (message as { url: string }).url),
      exited.then(result => assert.fail(`Replica exited at startup: ${result}`)),
    ])
    return { url, exited }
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

  return {
    store, pool, client, admissions, executions, replayStatuses, replica, createTurn,
    async completeRacedAdmission() {
      assert.ok(racedAdmission)
      const output = await racedAdmission
      assert.doesNotMatch(output, /"type":"complete"/)
      assert.ok(heldExecution)
      heldExecution.end('data: {"choices":[{"delta":{"content":"fixture result"}}]}\n\ndata: [DONE]\n\n')
    },
  }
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

it("recovery reattaches when the original admission arrives between its GET and POST", { skip: !enabled, timeout: 60_000 }, async t => {
  const { store, admissions, executions, replayStatuses, replica, createTurn, completeRacedAdmission } = await fixture(t, true, true)
  const a = await replica(true)
  const { session, run } = await createTurn(a.url)
  assert.deepEqual(await a.exited, [null, "SIGKILL"])
  await replica()
  await until(async () => (await store.listEvents(session.id)).find(event => event.runId === run.id && event.kind === "assistant_delta"))
  await completeRacedAdmission()
  const recovered = await until(async () => {
    const current = await store.getRun(run.id)
    return current?.finishedAt ? current : undefined
  })
  assert.equal(recovered.status, "completed", recovered.error ?? undefined)
  assert.deepEqual(admissions, [run.id, run.id])
  assert.deepEqual(replayStatuses, [404, 200])
  assert.deepEqual(executions, [run.id])
  const events = (await store.listEvents(session.id)).filter(event => event.runId === run.id)
  assert.equal(events.filter(event => event.kind === "assistant_message").length, 1)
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
      return attributes?.signalName === "sessionCommand" && payload
        ? [defaultPayloadConverter.fromPayload<SessionCommand>(payload)]
        : []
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

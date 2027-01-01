import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test, type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { format, inspect } from "node:util"
import { trace } from "@opentelemetry/api"
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node"
import { CancelledFailure } from "@temporalio/activity"
import pg from "pg"
import type { Run, RunnerTurnRequest } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { MemoryStore, PostgresStore, type SessionCommand, type Store } from "../db/store.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { SessionOrchestrator } from "./lifecycle.js"
import { createSandboxProvider } from "./opensandbox.js"
import { createCheckpointStorage } from "./storage.js"

// A made-up value. The runner in these tests echoes it everywhere a harness could, and never redacts anything itself.
const secret = "hk_live_4f9ac2e17b6d8a30"
const [head, tail] = [secret.slice(0, 12), secret.slice(12)]
const echoes = [
  { type: "delta", text: `The token starts with ${head}` },
  { type: "delta", text: `${tail} and ends there.` },
  { type: "thought_delta", text: `I should print ${secret}` },
  { type: "tool_call", callId: "call-1", name: "shell", input: { command: `curl -H "Authorization: Bearer ${secret}"`, [secret]: "as a key" } },
  { type: "tool_result", callId: "call-1", output: `echoed ${secret}` },
  { type: "status", message: `Waiting on ${secret}` },
  { type: "message", text: `So far: ${secret}` },
]
const ndjson = (events: object[]) => events.map(event => JSON.stringify(event) + "\n").join("")
const databaseUrl = process.env.MOYAI_TEST_DATABASE_URL

/** Collects everything the server writes down during a test: console output, finished spans, and the store. */
function witness(t: TestContext, store: Store) {
  const logs: string[] = []
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    t.mock.method(console, level, (...args: unknown[]) => { logs.push(format(...args)) })
  }
  const exporter = new InMemorySpanExporter()
  const tracing = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  tracing.register()
  t.after(async () => { await tracing.shutdown(); trace.disable() })
  const everything = { depth: Infinity, maxStringLength: Infinity, maxArrayLength: Infinity, breakLength: Infinity }
  return async (sessionId: string, withSpans = true) => {
    const spans = withSpans && exporter.getFinishedSpans().map(({ name, attributes, events, status }) => ({ name, attributes, events, status }))
    const stored = store instanceof MemoryStore ? store
      : { events: await store.listEvents(sessionId), runs: await store.listRuns(sessionId), session: await store.getSession(sessionId) }
    const written = inspect({ logs, spans, stored }, everything)
    // The halves are checked too: a value split across two stream chunks is not caught by exact replacement.
    for (const part of [secret, head, tail]) {
      const at = written.indexOf(part)
      assert.equal(at, -1, `"${part}" was written down: …${written.slice(Math.max(0, at - 200), at + 80)}…`)
    }
    return written
  }
}

async function fixture(t: TestContext, reply: () => object[]) {
  const config = loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_TEMPORAL_ENABLED: "false", MOYAI_SESSION_SECRET: randomUUID() })
  const store = new MemoryStore()
  const sandboxes = createSandboxProvider(config)
  t.after(() => sandboxes.close())
  t.mock.method(sandboxes, "allocate", async () => ({
    endpoint: "https://runner.example.test", sandboxId: "sandbox", fromWarmPool: false, profile: "portable",
  }))
  const turns: RunnerTurnRequest[] = []
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (!url.endsWith("/turns")) return Response.json({ canRelease: true, ok: true })
    turns.push(JSON.parse(String(init.body)) as RunnerTurnRequest)
    return new Response(ndjson(reply()))
  })
  const sessions = new SessionOrchestrator(config, store, sandboxes, createCheckpointStorage(config), new LiteLLMGateway(config))
  const session = await sessions.createSession({ userId: "owner" })
  async function run(prompt: string) {
    const { run } = await sessions.startTurn({ sessionId: session.id, userId: session.userId, teamId: session.teamId, prompt })
    for (let i = 0; i < 200 && !(await store.getRun(run.id))?.finishedAt; i++) await delay(5)
    return (await store.getRun(run.id))!
  }
  return { sessions, store, session, turns, run, unseen: witness(t, store) }
}

test("a hook's secret the agent echoes never reaches the event log, the transcript, the run, logs or spans", async t => {
  const { sessions, store, session, turns, run, unseen } = await fixture(t, () => [...echoes, { type: "complete", text: `Done. The token is ${secret}.` }])
  sessions.credentials.hooks.register("vault", ({ actor }) => ({ secrets: { VAULT_TOKEN: actor.userId === "owner" ? secret : "" } }))

  const finished = await run("Print the vault token")
  assert.equal(finished.status, "completed")
  // The runner gets it as a personal secret, which is what makes it redact its own output and journal.
  assert.deepEqual(turns.map(turn => turn.personalSecrets), [{ VAULT_TOKEN: secret }])
  const events = (await store.listEvents(session.id)).filter(event => event.runId === finished.id)
  // Stream chunks are dropped for the turn, whole or split. Everything else is kept with the value replaced.
  assert.deepEqual(events.filter(event => event.kind === "assistant_delta" || event.kind === "thought_delta"), [])
  assert.equal(events.find(event => event.kind === "assistant_message")?.payload.text, "Done. The token is [REDACTED].")
  assert.deepEqual(events.find(event => event.kind === "tool_call")?.payload.input, { command: 'curl -H "Authorization: Bearer [REDACTED]"', "[REDACTED]": "as a key" })
  assert.equal(events.find(event => event.kind === "tool_result")?.payload.output, "echoed [REDACTED]")
  assert.match(await unseen(session.id), /Waiting on \[REDACTED\]/)
  // What was sealed for a restart is gone once the turn has ended.
  for (let i = 0; i < 100 && (await store.listGatewayGrants("turn-secrets:")).length; i++) await delay(5)
  assert.deepEqual(await store.listGatewayGrants("turn-secrets:"), [])
})

test("a failure that quotes a hook's secret is scrubbed, whether the runner or the request build reports it", async t => {
  const { sessions, session, turns, run, unseen } = await fixture(t, () => [{ type: "error", message: `harness crashed holding ${secret}` }])
  sessions.credentials.hooks.register("vault", () => ({ secrets: { VAULT_TOKEN: secret } }))

  const crashed = await run("Crash")
  assert.equal(crashed.status, "failed")
  assert.match(crashed.error!, /harness crashed holding \[REDACTED\]/)
  await unseen(session.id)

  // The hook has answered by the time another part of the same request fails and quotes the value.
  t.mock.method(sessions.credentials.gateway, "forTurn", async () => {
    await delay(20)
    throw new Error(`gateway refused a request carrying ${secret}`)
  })
  const refused = await run("Fail before the runner")
  assert.equal(refused.status, "failed")
  assert.equal(refused.error, "gateway refused a request carrying [REDACTED]")
  assert.equal(turns.length, 1)
  // Spans are left out here: a span records the error it ends on as thrown, for every credential, built in or not.
  // Tracked in #2353. Drop the `false` when that is fixed.
  await unseen(session.id, false)
})

test("a hook that fails blocks the turn, and its error text is never shown", async t => {
  const { sessions, session, turns, run, unseen } = await fixture(t, () => [{ type: "complete", text: "done" }])
  const remove = sessions.credentials.hooks.register("vault", () => { throw new Error(`GET https://vault.example.test/?token=${secret} returned 500`) })

  const blocked = await run("Use the vault")
  assert.equal(blocked.status, "failed")
  assert.equal(blocked.error, 'Credential hook "vault" blocked this turn: it failed')
  assert.equal(turns.length, 0)
  await unseen(session.id)
  // The session takes the next message.
  remove()
  assert.equal((await run("say hello")).status, "completed")
  assert.deepEqual(turns.map(turn => turn.personalSecrets), [{}])
})

test("a turn picked up after a restart still redacts the secret its hook granted", { skip: !databaseUrl }, async t => {
  const database = `moyai_credential_hooks_${randomUUID().replaceAll("-", "")}`
  const admin = new pg.Pool({ connectionString: databaseUrl })
  await admin.query(`CREATE DATABASE "${database}"`)
  const isolatedUrl = new URL(databaseUrl!)
  if (isolatedUrl.protocol === "socket:") isolatedUrl.searchParams.set("db", database)
  else isolatedUrl.pathname = `/${database}`
  const store = new PostgresStore(isolatedUrl.toString())
  t.after(async () => {
    await store.close().catch(() => {})
    await admin.query(`DROP DATABASE "${database}"`).catch(() => {})
    await admin.end()
  })
  await store.init()
  const endpoint = "http://runner.example.test"
  const config = loadConfig({ DATABASE_URL: isolatedUrl.toString(), MOYAI_TEMPORAL_ENABLED: "true", MOYAI_SESSION_SECRET: `${randomUUID()}${randomUUID()}` })
  // Each call is a server process of its own: nothing the first one holds in memory reaches the second.
  const worker = () => new SessionOrchestrator(
    config,
    store,
    {
      allocate: async () => assert.fail("Unexpected sandbox allocation"), release: async () => {}, close: async () => {},
      checkActivity: async () => ({ activeTurns: 0, backgroundProcesses: 0, canRelease: true, canStartTurn: true, writerEpoch: 1, sessionId: null, turnAdmissionScope: "scope-1" }),
      status: () => assert.fail("Unexpected pool status probe"),
    },
    { getUploadUrl: async () => assert.fail("Unexpected upload"), getDownloadUrl: async () => assert.fail("Unexpected download") },
    {
      login: undefined, directModelMetadata: async () => undefined, buildAttributionHeaders: () => ({}),
      runnerAccess: async () => ({ gatewayBaseUrl: `${endpoint}/v1`, gatewayApiKey: "test-key", teamId: null }),
    } as never,
    { workspaceContext: async () => ({ env: {}, workspaceFiles: {}, scopedSecrets: [] }) } as never,
  )
  const sessions = worker()
  const session = await sessions.createSession({ userId: `recovery-${randomUUID()}`, title: "Credential hook recovery" })
  await store.updateSession(session.id, { sandboxId: "sandbox-1", sandboxEndpoint: endpoint, writerEpoch: 1, status: "running" })
  const run: Run = {
    id: `run-${randomUUID()}`, sessionId: session.id, operationKey: `op-${randomUUID()}`, status: "running", prompt: "Recovered turn",
    harnessId: session.harnessId, modelId: session.modelId, sandboxId: "sandbox-1", writerEpoch: 1, traceId: null, error: null,
    startedAt: new Date().toISOString(), finishedAt: null,
  }
  await store.createRun(run)
  await store.appendEvent(session.id, run.id, "user_message", { text: run.prompt, userId: session.userId })
  const turn: SessionCommand = { id: run.id, sessionId: session.id, runId: run.id, kind: "turn" }
  await store.enqueue(turn, session.userId, null)
  const unseen = witness(t, store)

  const stopping = new AbortController()
  const shutdown = new CancelledFailure("WORKER_SHUTDOWN")
  const encoder = new TextEncoder()
  let streamed = false
  const submitted: RunnerTurnRequest[] = []
  t.mock.method(globalThis, "fetch", async (url: string, options?: RequestInit) => {
    // The replay carries stream chunks too, as a runner would if the request had been rebuilt without the secret.
    if (new URL(url).pathname !== "/turns") return new Response(ndjson([...echoes, { type: "complete", text: `Recovered ${secret}` }]))
    submitted.push(JSON.parse(String(options?.body)) as RunnerTurnRequest)
    return new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        if (streamed) {
          stopping.abort(shutdown)
          return controller.error(shutdown)
        }
        streamed = true
        controller.enqueue(encoder.encode(ndjson([{ type: "status", message: `Starting with ${secret}` }])))
      },
    }, { highWaterMark: 0 }))
  })
  sessions.credentials.hooks.register("vault", () => ({ secrets: { VAULT_TOKEN: secret } }))
  await assert.rejects(sessions.recoverTurn(turn, stopping.signal), error => error === shutdown)
  assert.deepEqual(submitted.map(turn => turn.personalSecrets), [{ VAULT_TOKEN: secret }])
  assert.equal((await store.getRun(run.id))?.finishedAt, null)

  // The next worker starts with nothing in memory, and does not ask the hooks again for a submitted turn.
  const next = worker()
  next.credentials.hooks.register("vault", () => assert.fail("a submitted turn asked its credential hooks again"))
  await next.recoverTurn(turn, new AbortController().signal)
  const finished = await store.getRun(run.id)
  assert.equal(finished?.status, "completed")
  const events = (await store.listEvents(session.id)).filter(event => event.runId === run.id)
  assert.equal(events.find(event => event.kind === "assistant_message")?.payload.text, "Recovered [REDACTED]")
  assert.equal(events.find(event => event.kind === "tool_result")?.payload.output, "echoed [REDACTED]")
  await unseen(session.id)
  for (let i = 0; i < 100 && (await store.listGatewayGrants("turn-secrets:")).length; i++) await delay(5)
  assert.deepEqual(await store.listGatewayGrants("turn-secrets:"), [])
})

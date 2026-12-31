import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it, before, after, beforeEach } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import Fastify from "fastify"
import { context, metrics, SpanStatusCode, trace } from "@opentelemetry/api"
import { DataPointType, MeterProvider, MetricReader } from "@opentelemetry/sdk-metrics"
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node"
import { createRunnerApp } from "@moyai/runner"
import { runnerBindKeys } from "./runtime/runner-bind.fixture.js"
import { createServer as createMoyaiServer } from "./index.js"
import { loadConfig } from "./config.js"
import { manageGateway } from "./gateway/management.js"
import { clearSandboxTransportError, getMoyaiMetrics, observePostgresPool, recordSandboxTransportError, registerHttpTelemetry, withSpan } from "./telemetry.js"

it("reuses instruments for each meter provider without retaining no-op instruments after registration", async t => {
  const noop = getMoyaiMetrics()
  const reader = new class extends MetricReader {
    protected async onForceFlush() {}
    protected async onShutdown() {}
  }()
  const provider = new MeterProvider({ readers: [reader] })
  assert.equal(metrics.setGlobalMeterProvider(provider), true)
  t.after(async () => {
    metrics.disable()
    await provider.shutdown()
  })

  const instruments = getMoyaiMetrics()
  assert.notEqual(instruments.runOutcomes, noop.runOutcomes)
  assert.equal(getMoyaiMetrics().runOutcomes, instruments.runOutcomes)
  assert.equal(getMoyaiMetrics().runFailures, instruments.runFailures)
  instruments.runOutcomes.add(1, { outcome: "success" })
  instruments.timeToFirstOutputMs.record(29_800)
  instruments.resumedTimeToFirstOutputMs.record(29_800)
  const { resourceMetrics } = await reader.collect()
  const outcome = resourceMetrics.scopeMetrics.flatMap(scope => scope.metrics)
    .find(metric => metric.descriptor.name === "moyai.run.outcomes")
  assert.deepEqual(outcome?.dataPoints.map(point => ({ ...point.attributes, value: point.value })), [
    { outcome: "success", value: 1 },
  ])
  for (const name of ["moyai.run.time_to_first_output_ms", "moyai.run.resumed_time_to_first_output_ms"]) {
    const histogram = resourceMetrics.scopeMetrics.flatMap(scope => scope.metrics)
      .find(metric => metric.descriptor.name === name)
    assert.equal(histogram?.dataPointType, DataPointType.HISTOGRAM)
    const { boundaries, counts } = histogram.dataPoints[0].value.buckets
    assert.ok(boundaries.includes(30_000))
    assert.equal(counts[boundaries.indexOf(30_000)], 1)
  }
})

it("exports distinct run outcome counter series for each server process", async t => {
  type Attribute = { key: string; value: { stringValue: string } }
  const exports: Array<{
    resourceMetrics: Array<{
      resource: { attributes: Attribute[] }
      scopeMetrics: Array<{
        metrics: Array<{ name: string; sum: { dataPoints: Array<{ attributes: Attribute[]; asDouble: number }> } }>
      }>
    }>
  }> = []
  const receiver = createServer(async (req, res) => {
    if (req.url !== "/v1/metrics") {
      res.writeHead(404).end()
      return
    }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    exports.push(JSON.parse(Buffer.concat(chunks).toString("utf8")))
    res.writeHead(200, { "content-type": "application/json" }).end("{}")
  })
  await new Promise<void>(resolve => receiver.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise<void>(resolve => receiver.close(() => resolve())))
  const address = receiver.address()
  assert.ok(address && typeof address === "object")
  const runServerProcess = (count: number) => promisify(execFile)(process.execPath, [
    "--import", "tsx", "--input-type=module", "-e", `
      import { loadConfig } from "./config.ts"
      import { getMoyaiMetrics, initTelemetry, shutdownTelemetry } from "./telemetry.ts"
      initTelemetry(loadConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:${address.port}" }))
      for (let i = 0; i < ${count}; i++) {
        getMoyaiMetrics().runOutcomes.add(1, { harness: "codex", outcome: "success" })
      }
      await shutdownTelemetry()
    `,
  ], { cwd: new URL(".", import.meta.url), timeout: 10_000 })

  await runServerProcess(2)
  await runServerProcess(1)
  assert.equal(exports.length, 2)
  const instanceIds = exports.map(({ resourceMetrics }, i) => {
    const [resource] = resourceMetrics
    const outcome = resource.scopeMetrics.flatMap(scope => scope.metrics)
      .find(metric => metric.name === "moyai.run.outcomes")
    assert.deepEqual(outcome?.sum.dataPoints.map(point => point.asDouble), [2 - i])
    assert.deepEqual(outcome?.sum.dataPoints.map(point => Object.fromEntries(
      point.attributes.map(({ key, value }) => [key, value.stringValue]),
    )), [{ harness: "codex", outcome: "success" }])
    const id = resource.resource.attributes.find(({ key }) => key === "service.instance.id")?.value.stringValue
    assert.ok(id, "run outcome metrics must carry a service.instance.id resource attribute")
    return id
  })
  assert.notEqual(instanceIds[0], instanceIds[1])
})

it("observes current PostgreSQL pool utilization and acquire waiters by pool", async t => {
  const reader = new class extends MetricReader {
    protected async onForceFlush() {}
    protected async onShutdown() {}
  }()
  const provider = new MeterProvider({ readers: [reader] })
  assert.equal(metrics.setGlobalMeterProvider(provider), true)
  t.after(async () => {
    metrics.disable()
    await provider.shutdown()
  })
  const main = { totalCount: 10, idleCount: 0, waitingCount: 3 }
  const stopMain = observePostgresPool(main, "main")
  observePostgresPool({ totalCount: 5, idleCount: 2, waitingCount: 0 }, "checkpoint")
  const collect = async (name: string) => {
    const { resourceMetrics } = await reader.collect()
    return resourceMetrics.scopeMetrics.flatMap(scope => scope.metrics)
      .find(metric => metric.descriptor.name === "moyai.postgres.pool." + name)?.dataPoints
      .map(point => ({ ...point.attributes, value: point.value }))
  }
  assert.deepEqual(await collect("waiting"), [{ pool: "main", value: 3 }, { pool: "checkpoint", value: 0 }])
  assert.deepEqual(await collect("connections"), [
    { pool: "main", state: "in_use", value: 10 }, { pool: "main", state: "idle", value: 0 },
    { pool: "checkpoint", state: "in_use", value: 3 }, { pool: "checkpoint", state: "idle", value: 2 },
  ])
  main.waitingCount = 1
  assert.deepEqual(await collect("waiting"), [{ pool: "main", value: 1 }, { pool: "checkpoint", value: 0 }])
  stopMain()
  Object.defineProperty(main, "waitingCount", { get: () => { throw new Error("closed pool read") } })
  assert.deepEqual((await reader.collect()).errors, [])
})

describe("@moyai/server end-to-end OTel traces", () => {
  const exporter = new InMemorySpanExporter()
  const provider = new NodeTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  })

  before(() => {
    provider.register()
  })

  after(async () => {
    await provider.shutdown()
    trace.disable()
  })

  beforeEach(() => {
    exporter.reset()
  })

  async function waitForSpans(requiredNames: string[], timeoutMs = 5_000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const spans = exporter.getFinishedSpans()
      if (requiredNames.every((name) => spans.some((s) => s.name === name))) {
        return spans
      }
      await new Promise((r) => setTimeout(r, 20))
    }
    return exporter.getFinishedSpans()
  }

  it("links one turn into a single trace across server, runner, and LiteLLM", async () => {
    const workspaceDir = await mkdtemp(join(tmpdir(), "moyai-e2e-otel-"))
    const cpDir = await mkdtemp(join(tmpdir(), "moyai-e2e-otel-cp-"))
    const gatewayRequests: Array<{ url: string; traceparent?: string; tracestate?: string }> = []
    let onGatewayStarted!: () => void
    let finishGateway!: () => void
    const gatewayStarted = new Promise<void>(resolve => { onGatewayStarted = resolve })
    const gatewayFinished = new Promise<void>(resolve => { finishGateway = resolve })

    const fakeGateway = createServer((req, res) => {
      gatewayRequests.push({
        url: req.url ?? "",
        traceparent: typeof req.headers.traceparent === "string" ? req.headers.traceparent : undefined,
        tracestate: typeof req.headers.tracestate === "string" ? req.headers.tracestate : undefined,
      })
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ data: [{ id: "gpt-4o" }] }))
        return
      }
      if (req.url === "/v1/chat/completions") {
        res.writeHead(200, { "content-type": "text/event-stream" })
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "single trace response" } }] })}\n\n`)
        onGatewayStarted()
        void gatewayFinished.then(() => res.end("data: [DONE]\n\n"))
        return
      }
      res.writeHead(404).end()
    })
    await new Promise<void>((resolve) => fakeGateway.listen(0, "127.0.0.1", resolve))
    const gwAddr = fakeGateway.address()
    const gwPort = typeof gwAddr === "object" && gwAddr ? gwAddr.port : 0

    // Real runner server
    const { privateKey, publicKey } = runnerBindKeys()
    const runner = createRunnerApp({ workspaceDir, bindPublicKey: publicKey })
    const runnerUrl = await runner.listen({ host: "127.0.0.1", port: 0 })

    // Real control-plane server pointed at the real runner + fake gateway
    const config = loadConfig({
      MOYAI_CHECKPOINT_STORAGE: "local",
      PORT: "0",
      MOYAI_AUTH_MODE: "dev",
      MOYAI_TEMPORAL_ENABLED: "false",
      MOYAI_SANDBOX_ENDPOINTS: runnerUrl,
      MOYAI_RUNNER_BIND_PRIVATE_KEY: privateKey,
      LITELLM_API_BASE: `http://127.0.0.1:${gwPort}/v1`,
      LITELLM_API_KEY: "test-local-key",
      MOYAI_LOCAL_CHECKPOINT_DIR: cpDir,
    })
    const { app, store, orchestrator } = await createMoyaiServer({ config })

    // Register a non-ACP direct harness so the real runner calls fakeGateway directly
    ;(orchestrator as unknown as { harnesses: Map<string, unknown> }).harnesses.set("direct-test", {
      id: "direct-test",
      slug: "direct-test",
      name: "Direct Test",
      version: "1.0.0",
      adapterType: "native",
      command: "false",
      args: [],
      nativeStatePaths: [],
      capabilities: {
        acpVersion: "1",
        supportsLoadSession: false,
        supportsResume: false,
        supportsInterrupt: true,
        supportsPermissions: false,
        supportsStreaming: true,
        supportsComputerUse: false,
      },
      certified: false,
      description: "Direct gateway test harness",
    })

    const serverUrl = await app.listen({ host: "127.0.0.1", port: 0 })
    const turnTraceId = "abcdef0123456789abcdef0123456789"
    const turnParentId = "1234567890abcdef"
    const incomingTraceparent = `00-${turnTraceId}-${turnParentId}-01`

    try {
      // 1. Create session
      const createRes = await fetch(`${serverUrl}/api/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "OTel E2E", harnessId: "direct-test", modelId: "gpt-4o" }),
      })
      assert.equal(createRes.status, 201)
      const { session } = (await createRes.json()) as { session: { id: string } }

      exporter.reset()
      gatewayRequests.length = 0

      // 2. Start turn with incoming W3C traceparent + tracestate
      const turnRes = await fetch(`${serverUrl}/api/sessions/${session.id}/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          traceparent: incomingTraceparent,
          tracestate: "vendor=moyai",
        },
        body: JSON.stringify({ content: "verify single trace" }),
      })
      assert.equal(turnRes.status, 202)
      const { run } = (await turnRes.json()) as { run: { id: string } }

      await Promise.race([
        gatewayStarted,
        delay(5_000, undefined, { ref: false }).then(() => { throw new Error("Gateway was not reached") }),
      ])
      const pendingSpans = await waitForSpans(["POST /api/sessions/:id/messages", "moyai.session.admission"])
      assert.ok(!pendingSpans.some(span => span.name === "moyai.session.run"))
      const byId = new Map(pendingSpans.map(span => [span.spanContext().spanId, span]))
      const assertExportedParents = (initial: string | undefined) => {
        let id = initial
        const visited = new Set<string>()
        while (id !== turnParentId) {
          assert.ok(id && !visited.has(id), "span ancestry did not reach the incoming parent")
          visited.add(id)
          const parent = byId.get(id)
          assert.ok(parent, "a live turn referenced a parent that had not ended")
          id = parent.parentSpanId
        }
      }
      assertExportedParents(pendingSpans.find(span => span.name === "moyai.session.admission")?.parentSpanId)
      assertExportedParents(gatewayRequests.find(req => req.url === "/v1/chat/completions")?.traceparent?.split("-")[2])
      finishGateway()

      // Wait for background run to finish
      let finishedRun = await store.getRun(run.id)
      const deadline = Date.now() + 5_000
      while (finishedRun && finishedRun.status !== "completed" && finishedRun.status !== "failed" && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30))
        finishedRun = await store.getRun(run.id)
      }
      assert.equal(finishedRun?.status, "completed", `run failed: ${finishedRun?.error}`)
      assert.equal(finishedRun?.traceId, turnTraceId)

      const spans = await waitForSpans([
        "POST /api/sessions/:id/messages",
        "moyai.session.run",
        "moyai.session.admission",
        "moyai.sandbox.allocate",
        "moyai.sandbox.turn",
        "POST /turns",
        "moyai.runner.turn",
        "moyai.runner.gateway_direct",
      ])
      const byName = (name: string) => spans.find((s) => s.name === name)

      const httpServerSpan = byName("POST /api/sessions/:id/messages")
      const runSpan = byName("moyai.session.run")
      const admissionSpan = byName("moyai.session.admission")
      const allocSpan = byName("moyai.sandbox.allocate")
      const sandboxTurnSpan = byName("moyai.sandbox.turn")
      const runnerHttpSpan = byName("POST /turns")
      const runnerTurnSpan = byName("moyai.runner.turn")
      const runnerGatewaySpan = byName("moyai.runner.gateway_direct")
      const runStart = byName("moyai.session.run.start")
      const sandboxTurnStart = byName("moyai.sandbox.turn.start")
      const runnerHttpStart = byName("POST /turns.start")
      const runnerTurnStart = byName("moyai.runner.turn.start")
      const runnerGatewayStart = byName("moyai.runner.gateway_direct.start")

      assert.ok(httpServerSpan, "missing POST /api/sessions/:id/messages span")
      assert.ok(runSpan, "missing moyai.session.run span")
      assert.ok(admissionSpan, "missing moyai.session.admission span")
      assert.ok(allocSpan, "missing moyai.sandbox.allocate span")
      assert.ok(sandboxTurnSpan, "missing moyai.sandbox.turn span")
      assert.ok(runnerHttpSpan, "missing runner POST /turns span")
      assert.ok(runnerTurnSpan, "missing moyai.runner.turn span")
      assert.ok(runnerGatewaySpan, "missing moyai.runner.gateway_direct span")
      assert.ok(runStart && sandboxTurnStart && runnerHttpStart && runnerTurnStart && runnerGatewayStart)

      // Every single span across server and runner shares the exact same traceId
      for (const s of [
        httpServerSpan,
        runSpan,
        admissionSpan,
        allocSpan,
        sandboxTurnSpan,
        runnerHttpSpan,
        runnerTurnSpan,
        runnerGatewaySpan,
      ]) {
        assert.equal(s.spanContext().traceId, turnTraceId, `span ${s.name} has wrong traceId`)
      }

      // Verify parent-child hierarchy across the network hop
      assert.equal(httpServerSpan.parentSpanId, turnParentId)
      assert.equal(runStart.parentSpanId, httpServerSpan.spanContext().spanId)
      assert.equal(runSpan.parentSpanId, runStart.spanContext().spanId)
      assert.equal(admissionSpan.parentSpanId, runStart.spanContext().spanId)
      assert.equal(allocSpan.parentSpanId, admissionSpan.spanContext().spanId)
      assert.equal(sandboxTurnStart.parentSpanId, runStart.spanContext().spanId)
      assert.equal(sandboxTurnSpan.parentSpanId, sandboxTurnStart.spanContext().spanId)
      assert.ok(spans.indexOf(admissionSpan) < spans.indexOf(sandboxTurnSpan))
      assert.equal(admissionSpan.attributes["moyai.admission.mode"], "fresh")
      assert.equal(admissionSpan.attributes["moyai.admission.freshly_bound"], true)
      assert.equal(admissionSpan.attributes["moyai.admission.restore"], false)
      assert.equal(admissionSpan.attributes["moyai.sandbox.id"], runSpan.attributes["moyai.sandbox.id"])
      assert.equal(runSpan.attributes["moyai.run.stream_mode"], "fresh")
      assert.equal(runnerHttpStart.parentSpanId, sandboxTurnStart.spanContext().spanId)
      assert.equal(runnerHttpSpan.parentSpanId, runnerHttpStart.spanContext().spanId)
      assert.equal(runnerTurnStart.parentSpanId, runnerHttpStart.spanContext().spanId)
      assert.equal(runnerTurnSpan.parentSpanId, runnerTurnStart.spanContext().spanId)
      assert.equal(runnerGatewayStart.parentSpanId, runnerTurnStart.spanContext().spanId)
      assert.equal(runnerGatewaySpan.parentSpanId, runnerGatewayStart.spanContext().spanId)

      // Verify LiteLLM received the traceparent with the same traceId and tracestate
      const completionReq = gatewayRequests.find((r) => r.url === "/v1/chat/completions")
      assert.ok(completionReq, "expected LiteLLM /v1/chat/completions call")
      assert.equal(
        completionReq.traceparent,
        `00-${turnTraceId}-${runnerGatewayStart.spanContext().spanId}-01`,
      )
      assert.equal(completionReq.tracestate, "vendor=moyai")

      // 3. Verify checkpoint propagates trace context into runner
      exporter.reset()
      const ckptTraceId = "fedcba9876543210fedcba9876543210"
      const ckptParentId = "0123456789abcdef"
      const ckptRes = await fetch(`${serverUrl}/api/sessions/${session.id}/checkpoint`, {
        method: "POST",
        headers: {
          traceparent: `00-${ckptTraceId}-${ckptParentId}-01`,
        },
      })
      assert.equal(ckptRes.status, 200)

      const ckptSpans = exporter.getFinishedSpans()
      const serverCkpt = ckptSpans.find((s) => s.name === "moyai.sandbox.checkpoint")
      const runnerCkptHttp = ckptSpans.find((s) => s.name === "POST /checkpoint")
      const runnerCkpt = ckptSpans.find((s) => s.name === "moyai.runner.checkpoint")
      const releaseSpan = ckptSpans.find((s) => s.name === "moyai.sandbox.release")

      assert.ok(serverCkpt, "missing moyai.sandbox.checkpoint")
      assert.ok(runnerCkptHttp, "missing runner POST /checkpoint")
      assert.ok(runnerCkpt, "missing moyai.runner.checkpoint")
      assert.ok(releaseSpan, "missing moyai.sandbox.release")

      for (const s of [serverCkpt, runnerCkptHttp, runnerCkpt, releaseSpan]) {
        assert.equal(s.spanContext().traceId, ckptTraceId, `span ${s.name} has wrong checkpoint traceId`)
      }

      // 4. An expected refusal is a skip with a reason, not a failed checkpoint
      exporter.reset()
      const skipped = await fetch(`${serverUrl}/api/sessions/${session.id}/checkpoint`, { method: "POST" })
      assert.equal(skipped.status, 500)
      const skipSpan = exporter.getFinishedSpans().find((s) => s.name === "moyai.sandbox.checkpoint")
      assert.equal(skipSpan?.status.code, SpanStatusCode.UNSET)
      assert.equal(skipSpan?.attributes["moyai.skip_reason"], "no_active_sandbox")
      assert.deepEqual(skipSpan?.events, [])
    } finally {
      finishGateway()
      await app.close()
      await runner.close()
      await new Promise<void>((resolve) => fakeGateway.close(() => resolve()))
      await rm(workspaceDir, { recursive: true, force: true })
      await rm(cpDir, { recursive: true, force: true })
    }
  })

  it("records the transport cause when a runner stream disconnects", async () => {
    const runner = createServer((req, res) => {
      if (req.url === "/turns") {
        res.writeHead(200, { "content-type": "application/x-ndjson" })
        res.write("\n")
        res.setTimeout(50, () => res.destroy())
      } else {
        res.writeHead(200).end()
      }
    })
    await new Promise<void>(resolve => runner.listen(0, "127.0.0.1", resolve))
    const address = runner.address()
    assert.ok(address && typeof address === "object")
    const { app, store } = await createMoyaiServer({ config: loadConfig({
      MOYAI_CHECKPOINT_STORAGE: "local",
      MOYAI_AUTH_MODE: "dev",
      MOYAI_TEMPORAL_ENABLED: "false",
      MOYAI_SANDBOX_ENDPOINTS: `http://127.0.0.1:${address.port}`,
    }) })
    try {
      const response = await app.inject({
        method: "POST", url: "/api/sessions", payload: { title: "Runner disconnect", prompt: "test" },
      })
      assert.equal(response.statusCode, 201)
      const { run } = response.json()
      const spans = await waitForSpans(["moyai.session.run"])
      const span = spans.find(span => span.name === "moyai.session.run")
      assert.equal(span?.attributes["moyai.runner.disconnect.cause_code"], "UND_ERR_SOCKET")
      assert.ok(!span?.events.some(event => event.name === "first_token"))
      assert.equal((await store.getRun(run.id))?.status, "failed")
      assert.ok(!spans.some(span => span.name === "moyai.run.terminal_failure"))
    } finally {
      await app.close()
      runner.closeAllConnections()
      await new Promise<void>(resolve => runner.close(() => resolve()))
    }
  })

  it("links automation trigger, session creation, and run into a single trace", async () => {
    const workspaceDir = await mkdtemp(join(tmpdir(), "moyai-auto-otel-"))
    const fakeGateway = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "auto ok" } }] })}\n\n`)
      res.write("data: [DONE]\n\n")
      res.end()
    })
    await new Promise<void>((resolve) => fakeGateway.listen(0, "127.0.0.1", resolve))
    const gwAddr = fakeGateway.address()
    const gwPort = typeof gwAddr === "object" && gwAddr ? gwAddr.port : 0

    const { privateKey, publicKey } = runnerBindKeys()
    const runner = createRunnerApp({ workspaceDir, bindPublicKey: publicKey })
    const runnerUrl = await runner.listen({ host: "127.0.0.1", port: 0 })

    const config = loadConfig({
      MOYAI_CHECKPOINT_STORAGE: "local",
      PORT: "0",
      MOYAI_AUTH_MODE: "dev",
      MOYAI_TEMPORAL_ENABLED: "false",
      MOYAI_SANDBOX_ENDPOINTS: runnerUrl,
      MOYAI_RUNNER_BIND_PRIVATE_KEY: privateKey,
      LITELLM_API_BASE: `http://127.0.0.1:${gwPort}/v1`,
      LITELLM_API_KEY: "test-local-key",
    })
    const { app, store, orchestrator, scheduler } = await createMoyaiServer({ config })
    ;(orchestrator as unknown as { harnesses: Map<string, unknown> }).harnesses.set("direct-test", {
      id: "direct-test",
      slug: "direct-test",
      name: "Direct Test",
      version: "1.0.0",
      adapterType: "native",
      command: "false",
      args: [],
      nativeStatePaths: [],
      capabilities: {
        acpVersion: "1",
        supportsLoadSession: false,
        supportsResume: false,
        supportsInterrupt: true,
        supportsPermissions: false,
        supportsStreaming: true,
        supportsComputerUse: false,
      },
      certified: false,
      description: "Direct gateway test harness",
    })

    try {
      const now = new Date().toISOString()
      const auto = {
        id: "auto-otel-1",
        name: "OTel test automation",
        ownerId: "dev-user",
        visibility: "private" as const,
        teamIds: [],
        organizationId: null,
        sharedBy: null, editedBy: null,
        botId: null,
        triggerType: "cron" as const,
        cronExpression: "0 * * * *",
        timezone: "UTC",
        webhookProvider: null,
        triggerFilter: null,
        webhookToken: null,
        prompt: "run automated check",
        conditionScript: null,
        harnessId: "direct-test",
        modelId: null,
        reasoningEffort: null,
        blueprintId: "portable-default",
        maxConcurrency: 1,
        enabled: true,
        lastRunAt: null,
        lastRunSessionId: null,
        lastRunStatus: null,
        lastRunError: null,
        lastStartError: null,
        createdAt: now,
        updatedAt: now,
      }
      await store.upsertAutomation(auto)
      const sessionId = await scheduler.trigger(auto)
      assert.ok(sessionId)

      const deadline = Date.now() + 5_000
      let runs = await store.listRuns(sessionId)
      while (runs.length > 0 && runs[0].status !== "completed" && runs[0].status !== "failed" && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30))
        runs = await store.listRuns(sessionId)
      }
      assert.equal(runs[0]?.status, "completed", `automation run failed: ${runs[0]?.error}`)

      const spans = await waitForSpans([
        "moyai.automation.trigger",
        "moyai.session.create",
        "moyai.session.run",
        "moyai.runner.turn",
      ])
      const autoSpan = spans.find((s) => s.name === "moyai.automation.trigger")
      const createSpan = spans.find((s) => s.name === "moyai.session.create")
      const runSpan = spans.find((s) => s.name === "moyai.session.run")
      const runnerTurnSpan = spans.find((s) => s.name === "moyai.runner.turn")

      assert.ok(autoSpan, "missing moyai.automation.trigger")
      assert.ok(createSpan, "missing moyai.session.create")
      assert.ok(runSpan, "missing moyai.session.run")
      assert.ok(runnerTurnSpan, "missing moyai.runner.turn")

      const autoTraceId = autoSpan.spanContext().traceId
      assert.equal(createSpan.spanContext().traceId, autoTraceId)
      assert.equal(runSpan.spanContext().traceId, autoTraceId)
      assert.equal(runnerTurnSpan.spanContext().traceId, autoTraceId)
      assert.equal(runs[0].traceId, autoTraceId)
    } finally {
      await app.close()
      await runner.close()
      await new Promise<void>((resolve) => fakeGateway.close(() => resolve()))
      await rm(workspaceDir, { recursive: true, force: true })
    }
  })

  it("nests route child spans under the HTTP server span with incoming and fallback traceparent", async () => {
    const sealedTraceId = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    const sealedParentId = "1111111111111111"
    const sealedTraceparent = `00-${sealedTraceId}-${sealedParentId}-01`

    const incomingTraceId = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    const incomingParentId = "2222222222222222"
    const incomingTraceparent = `00-${incomingTraceId}-${incomingParentId}-01`

    const app = Fastify({ logger: false })
    registerHttpTelemetry(app, {
      resolveFallbackTraceparent: () => sealedTraceparent,
    })
    app.post("/api/internal/gateway/v1/chat/completions", async () => {
      await withSpan("moyai.gateway.model_request", {}, async () => "ok", {
        parentContext: context.active(),
      })
      return { ok: true }
    })

    try {
      const fallbackRes = await app.inject({
        method: "POST",
        url: "/api/internal/gateway/v1/chat/completions",
      })
      assert.equal(fallbackRes.statusCode, 200)

      let spans = exporter.getFinishedSpans()
      const fallbackHttp = spans.find((s) => s.name === "POST /api/internal/gateway/v1/chat/completions")
      const fallbackChild = spans.find((s) => s.name === "moyai.gateway.model_request")
      assert.ok(fallbackHttp)
      assert.ok(fallbackChild)
      assert.equal(fallbackHttp.spanContext().traceId, sealedTraceId)
      assert.equal(fallbackHttp.parentSpanId, sealedParentId)
      assert.equal(fallbackChild.spanContext().traceId, sealedTraceId)
      assert.equal(fallbackChild.parentSpanId, fallbackHttp.spanContext().spanId)

      exporter.reset()

      const headerRes = await app.inject({
        method: "POST",
        url: "/api/internal/gateway/v1/chat/completions",
        headers: { traceparent: incomingTraceparent },
      })
      assert.equal(headerRes.statusCode, 200)

      spans = exporter.getFinishedSpans()
      const headerHttp = spans.find((s) => s.name === "POST /api/internal/gateway/v1/chat/completions")
      const headerChild = spans.find((s) => s.name === "moyai.gateway.model_request")
      assert.ok(headerHttp)
      assert.ok(headerChild)
      assert.equal(headerHttp.spanContext().traceId, incomingTraceId)
      assert.equal(headerHttp.parentSpanId, incomingParentId)
      assert.equal(headerChild.spanContext().traceId, incomingTraceId)
      assert.equal(headerChild.parentSpanId, headerHttp.spanContext().spanId)
    } finally {
      await app.close()
    }
  })

  it("records the public management error detail on the HTTP span", async t => {
    const app = Fastify()
    t.after(() => app.close())
    registerHttpTelemetry(app)
    const url = "/api/internal/gateway/v1/management"
    let status = 503
    app.post(url, (request, reply) => manageGateway(request.body, async path =>
      path === "/user/info?admin_mcp=true"
        ? Response.json({ user_info: { user_role: "proxy_admin", user_id: "alice" } })
        : Response.json({ detail: status === 503 ? "Security scanning is not configured" : "Reload the latest revision" }, { status }),
    reply, async () => true, { enabled: true, team: false, personalKey: false, tools: async () => [] }))
    const scan = () => app.inject({
      method: "POST", url,
      payload: { group: "skills", operation: { action: "scan_submission", submission_id: "pending" } },
    })
    assert.equal((await scan()).statusCode, 503)
    status = 409
    assert.equal((await scan()).statusCode, 409)
    const [span, clientSpan] = exporter.getFinishedSpans().filter(s => s.name === "POST " + url)
    assert.deepEqual(span?.status, { code: SpanStatusCode.ERROR, message: "HTTP 503: Security scanning is not configured" })
    assert.deepEqual(clientSpan?.status, { code: SpanStatusCode.OK })
    assert.equal(clientSpan?.attributes["moyai.gateway.error_detail"], "Reload the latest revision")
  })

  it("records allowlisted transport codes on sandbox fetch failures", async () => {
    for (const [code, cause] of [
      ["ECONNREFUSED", Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })],
      ["UND_ERR_CONNECT_TIMEOUT", new Error("connect failed", { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } })],
    ] as const) {
      const failure = new TypeError("fetch failed", { cause })
      await assert.rejects(withSpan("moyai.sandbox.control_plane_create", {}, async () => {
        throw failure
      }, { recordSandboxTransportError: true }), error => error === failure)
      const span = exporter.getFinishedSpans().at(-1)
      assert.equal(span?.attributes["moyai.sandbox.transport_error_code"], code)
      assert.deepEqual(span?.status, { code: SpanStatusCode.ERROR, message: "fetch failed" })
    }
  })

  it("omits sandbox fetch transport telemetry without an allowlisted code", async () => {
    const url = "https://private.example.invalid/sandbox"
    const header = "private-header-value"
    const envValue = "private-env-value"
    const cause = Object.assign(new Error(`${url} ${header} ${envValue}`), {
      code: "PRIVATE_CODE", url, headers: { authorization: header }, env: { VALUE: envValue },
    })
    cause.cause = cause
    for (const failure of [new TypeError("fetch failed"), new TypeError("fetch failed", { cause })]) {
      await assert.rejects(withSpan("moyai.sandbox.allocate", {}, async () => {
        throw failure
      }, { recordSandboxTransportError: true }), error => error === failure)
      const span = exporter.getFinishedSpans().at(-1)
      assert.ok(span)
      assert.equal(span.attributes["moyai.sandbox.transport_error_code"], undefined)
      const recorded = JSON.stringify({ attributes: span.attributes, events: span.events, status: span.status })
      for (const value of [url, header, envValue, cause.code]) assert.ok(!recorded.includes(value))
    }
  })

  it("does not record transport codes on other failures or spans", async () => {
    const cause = { code: "ECONNRESET" }
    const failure = new TypeError("fetch failed", { cause })
    await assert.rejects(withSpan("moyai.test.other", {}, async () => { throw failure }))
    const otherFailure = new Error("other failure", { cause })
    await assert.rejects(withSpan("moyai.sandbox.allocate", {}, async () => {
      throw otherFailure
    }, { recordSandboxTransportError: true }))
    for (const span of exporter.getFinishedSpans().slice(-2)) {
      assert.equal(span.attributes["moyai.sandbox.transport_error_code"], undefined)
    }
  })

  it("records sandbox fetch transport codes when reading the response body fails", async () => {
    const failure = new TypeError("terminated", { cause: { code: "UND_ERR_SOCKET" } })
    await assert.rejects(withSpan("moyai.sandbox.control_plane_create", {}, async () => {
      throw failure
    }, { recordSandboxTransportError: true }), error => error === failure)
    assert.equal(exporter.getFinishedSpans().at(-1)?.attributes["moyai.sandbox.transport_error_code"], "UND_ERR_SOCKET")
  })

  it("retains sandbox fetch transport codes when a caught error is replaced by a timeout", async () => {
    const failure = new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } })
    const timeout = new DOMException("Sandbox readiness deadline reached", "TimeoutError")
    await assert.rejects(withSpan("moyai.sandbox.runner_ready", {}, async () => {
      recordSandboxTransportError(failure)
      recordSandboxTransportError(new TypeError("fetch failed", { cause: { code: "PRIVATE_CODE" } }))
      throw timeout
    }, { recordSandboxTransportError: true }), error => error === timeout)
    const span = exporter.getFinishedSpans().at(-1)
    assert.equal(span?.attributes["moyai.sandbox.transport_error_code"], "ECONNREFUSED")
    assert.deepEqual(span?.status, { code: SpanStatusCode.ERROR, message: timeout.message })
  })

  it("omits recovered sandbox fetch transport codes on successful spans", async () => {
    const failure = new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } })
    await withSpan("moyai.sandbox.runner_ready", {}, async () => {
      recordSandboxTransportError(failure)
    }, { recordSandboxTransportError: true })
    const span = exporter.getFinishedSpans().at(-1)
    assert.ok(span)
    assert.equal(span.attributes["moyai.sandbox.transport_error_code"], undefined)
    assert.equal(span.status.code, SpanStatusCode.OK)
  })

  it("omits cleared sandbox fetch transport codes when a later step fails", async () => {
    const failure = new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } })
    const laterFailure = new Error("Sandbox runner health check rejected: HTTP 401")
    await assert.rejects(withSpan("moyai.sandbox.runner_ready", {}, async () => {
      recordSandboxTransportError(failure)
      clearSandboxTransportError()
      throw laterFailure
    }, { recordSandboxTransportError: true }), error => error === laterFailure)
    const span = exporter.getFinishedSpans().at(-1)
    assert.ok(span)
    assert.equal(span.attributes["moyai.sandbox.transport_error_code"], undefined)
    assert.deepEqual(span.status, { code: SpanStatusCode.ERROR, message: laterFailure.message })
  })

  it("omits caught sandbox fetch transport codes outside opted-in spans", async () => {
    const failure = new TypeError("fetch failed", { cause: { code: "ECONNRESET" } })
    recordSandboxTransportError(failure)
    await withSpan("moyai.test.other", {}, async () => { recordSandboxTransportError(failure) })
    const span = exporter.getFinishedSpans().at(-1)
    assert.ok(span)
    assert.equal(span.attributes["moyai.sandbox.transport_error_code"], undefined)
  })

  it("preserves explicit ERROR status set inside withSpan on normal return", async () => {
    await withSpan("moyai.test.explicit_error", {}, async (span) => {
      span.setStatus({ code: SpanStatusCode.ERROR, message: "runner returned error event" })
    })
    await withSpan("moyai.test.default_ok", {}, async () => "ok")

    const spans = exporter.getFinishedSpans()
    const errSpan = spans.find((s) => s.name === "moyai.test.explicit_error")
    const okSpan = spans.find((s) => s.name === "moyai.test.default_ok")
    assert.ok(errSpan)
    assert.ok(okSpan)
    assert.equal(errSpan.status.code, SpanStatusCode.ERROR)
    assert.equal(errSpan.status.message, "runner returned error event")
    assert.equal(okSpan.status.code, SpanStatusCode.OK)
  })
})

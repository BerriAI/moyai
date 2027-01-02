import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it, before, after, beforeEach } from "node:test"
import { trace } from "@opentelemetry/api"
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node"
import { createRunnerApp } from "./index.js"
import { withRedactedSecrets, withRunnerSpan } from "./telemetry.js"

describe("@moyai/runner OTel trace propagation", () => {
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

  it("propagates W3C traceparent and tracestate from HTTP /turns through runner spans to LiteLLM", async () => {
    const workspaceDir = await mkdtemp(join(tmpdir(), "moyai-runner-otel-"))
    const receivedHeaders: Array<Record<string, string | string[] | undefined>> = []

    const fakeGateway = createServer((req, res) => {
      receivedHeaders.push({ ...req.headers })
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "hello trace" } }] })}\n\n`)
      res.write("data: [DONE]\n\n")
      res.end()
    })
    await new Promise<void>((resolve) => fakeGateway.listen(0, "127.0.0.1", resolve))
    const gwAddr = fakeGateway.address()
    const gatewayPort = typeof gwAddr === "object" && gwAddr ? gwAddr.port : 0

    const runner = createRunnerApp({ workspaceDir })
    const runnerUrl = await runner.listen({ host: "127.0.0.1", port: 0 })

    const incomingTraceId = "4bf92f3577b34da6a3ce929d0e0e4736"
    const incomingParentId = "00f067aa0ba902b7"
    const incomingTraceparent = `00-${incomingTraceId}-${incomingParentId}-01`

    try {
      const res = await fetch(`${runnerUrl}/turns`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          traceparent: incomingTraceparent,
          tracestate: "moyai=runner-test",
        },
        body: JSON.stringify({
          sessionId: "sess-otel-1",
          runId: "run-otel-1",
          writerEpoch: 1,
          prompt: "say hi",
          history: [],
          harness: {
            id: "direct-test",
            slug: "direct-test",
            name: "Direct Test",
            version: "1.0.0",
            adapterType: "native",
            command: "false",
            args: [],
            nativeStatePaths: [],
            capabilities: {},
          },
          modelId: "gpt-4o",
          gatewayBaseUrl: `http://127.0.0.1:${gatewayPort}`,
          gatewayApiKey: "test-local-key",
          attribution: {
            "x-moyai-user-id": "user-1",
            "x-moyai-session-id": "sess-otel-1",
            "x-moyai-run-id": "run-otel-1",
            "x-moyai-harness-id": "direct-test",
            traceparent: incomingTraceparent,
            tracestate: "moyai=runner-test",
          },
        }),
      })
      assert.equal(res.status, 200)
      const body = await res.text()
      assert.match(body, /hello trace/)

      const spans = exporter.getFinishedSpans()
      const httpSpan = spans.find((s) => s.name === "POST /turns")
      const turnSpan = spans.find((s) => s.name === "moyai.runner.turn")
      const gwSpan = spans.find((s) => s.name === "moyai.runner.gateway_direct")
      const httpStart = spans.find((s) => s.name === "POST /turns.start")
      const turnStart = spans.find((s) => s.name === "moyai.runner.turn.start")
      const gwStart = spans.find((s) => s.name === "moyai.runner.gateway_direct.start")

      assert.ok(httpSpan, "expected POST /turns span")
      assert.ok(turnSpan, "expected moyai.runner.turn span")
      assert.ok(gwSpan, "expected moyai.runner.gateway_direct span")
      assert.ok(httpStart && turnStart && gwStart)

      assert.equal(httpSpan.spanContext().traceId, incomingTraceId)
      assert.equal(httpStart.parentSpanId, incomingParentId)
      assert.equal(httpSpan.parentSpanId, httpStart.spanContext().spanId)
      assert.equal(turnSpan.spanContext().traceId, incomingTraceId)
      assert.equal(turnStart.parentSpanId, httpStart.spanContext().spanId)
      assert.equal(turnSpan.parentSpanId, turnStart.spanContext().spanId)
      assert.equal(gwSpan.spanContext().traceId, incomingTraceId)
      assert.equal(gwStart.parentSpanId, turnStart.spanContext().spanId)
      assert.equal(gwSpan.parentSpanId, gwStart.spanContext().spanId)

      assert.equal(receivedHeaders.length, 1)
      const upstreamTraceparent = String(receivedHeaders[0].traceparent ?? "")
      assert.equal(
        upstreamTraceparent,
        `00-${incomingTraceId}-${gwStart.spanContext().spanId}-01`,
      )
      assert.equal(receivedHeaders[0].tracestate, "moyai=runner-test")
    } finally {
      await runner.close()
      await new Promise<void>((resolve) => fakeGateway.close(() => resolve()))
      await rm(workspaceDir, { recursive: true, force: true })
    }
  })

  it("falls back to attribution.traceparent when HTTP traceparent header is absent", async () => {
    const workspaceDir = await mkdtemp(join(tmpdir(), "moyai-runner-otel-fallback-"))
    const receivedHeaders: Array<Record<string, string | string[] | undefined>> = []

    const fakeGateway = createServer((req, res) => {
      receivedHeaders.push({ ...req.headers })
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "fallback ok" } }] })}\n\n`)
      res.write("data: [DONE]\n\n")
      res.end()
    })
    await new Promise<void>((resolve) => fakeGateway.listen(0, "127.0.0.1", resolve))
    const gwAddr = fakeGateway.address()
    const gatewayPort = typeof gwAddr === "object" && gwAddr ? gwAddr.port : 0

    const runner = createRunnerApp({ workspaceDir })
    const runnerUrl = await runner.listen({ host: "127.0.0.1", port: 0 })

    const fallbackTraceId = "11112222333344445555666677778888"
    const fallbackParentId = "aabbccddeeff0011"
    const fallbackTraceparent = `00-${fallbackTraceId}-${fallbackParentId}-01`

    try {
      const res = await fetch(`${runnerUrl}/turns`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: "sess-otel-2",
          runId: "run-otel-2",
          writerEpoch: 1,
          prompt: "say hi",
          history: [],
          harness: {
            id: "direct-test",
            slug: "direct-test",
            name: "Direct Test",
            version: "1.0.0",
            adapterType: "native",
            command: "false",
            args: [],
            nativeStatePaths: [],
            capabilities: {},
          },
          modelId: "gpt-4o",
          gatewayBaseUrl: `http://127.0.0.1:${gatewayPort}`,
          gatewayApiKey: "test-local-key",
          attribution: {
            "x-moyai-user-id": "user-1",
            "x-moyai-session-id": "sess-otel-2",
            "x-moyai-run-id": "run-otel-2",
            "x-moyai-harness-id": "direct-test",
            traceparent: fallbackTraceparent,
          },
        }),
      })
      assert.equal(res.status, 200)
      await res.text()

      const spans = exporter.getFinishedSpans()
      const httpSpan = spans.find((s) => s.name === "POST /turns")
      const turnSpan = spans.find((s) => s.name === "moyai.runner.turn")
      const gwSpan = spans.find((s) => s.name === "moyai.runner.gateway_direct")
      const httpStart = spans.find((s) => s.name === "POST /turns.start")
      const turnStart = spans.find((s) => s.name === "moyai.runner.turn.start")
      assert.ok(httpSpan, "expected POST /turns span")
      assert.ok(turnSpan)
      assert.ok(gwSpan)
      assert.ok(httpStart && turnStart)
      assert.equal(httpSpan.spanContext().traceId, fallbackTraceId)
      assert.equal(httpStart.parentSpanId, fallbackParentId)
      assert.equal(httpSpan.parentSpanId, httpStart.spanContext().spanId)
      assert.equal(turnSpan.spanContext().traceId, fallbackTraceId)
      assert.equal(turnStart.parentSpanId, httpStart.spanContext().spanId)
      assert.equal(turnSpan.parentSpanId, turnStart.spanContext().spanId)
      assert.equal(gwSpan.spanContext().traceId, fallbackTraceId)
      assert.match(String(receivedHeaders[0]?.traceparent ?? ""), new RegExp(`^00-${fallbackTraceId}-`))
    } finally {
      await runner.close()
      await new Promise<void>((resolve) => fakeGateway.close(() => resolve()))
      await rm(workspaceDir, { recursive: true, force: true })
    }
  })

  it("records codec and streaming timings on a successful workspace restore", async t => {
    const root = await mkdtemp(join(tmpdir(), "moyai-runner-otel-restore-"))
    t.after(() => rm(root, { recursive: true, force: true }))
    const workspaceDir = join(root, "workspace")
    await mkdir(workspaceDir)
    await writeFile(join(root, "work.txt"), "restored work")
    const archive = execFileSync("tar", ["-czf", "-", "-C", root, "work.txt"])
    const relay = createServer((_req, res) => { res.end(archive) })
    await new Promise<void>(resolve => relay.listen(0, "127.0.0.1", resolve))
    t.after(() => new Promise<void>(resolve => relay.close(() => resolve())))
    const origin = `http://127.0.0.1:${(relay.address() as { port: number }).port}`
    const runner = createRunnerApp({ workspaceDir, allowedCheckpointOrigins: [origin] })
    t.after(() => runner.close())
    const response = await runner.inject({
      method: "POST",
      url: "/turns",
      payload: {
        sessionId: "sess-otel-restore", runId: "run-otel-restore", writerEpoch: 1,
        prompt: "say hi", history: [], restoreUrl: origin,
        harness: {
          id: "direct-test", slug: "direct-test", name: "Direct Test", version: "1.0.0",
          adapterType: "native", command: "false", args: [], nativeStatePaths: [], capabilities: {},
        },
        modelId: "gpt-4o", gatewayBaseUrl: origin, gatewayApiKey: "test-local-key",
        attribution: { "x-moyai-user-id": "user-1", "x-moyai-session-id": "sess-otel-restore",
          "x-moyai-run-id": "run-otel-restore", "x-moyai-harness-id": "direct-test" },
      },
    })
    assert.equal(response.statusCode, 200)
    assert.equal(await readFile(join(workspaceDir, "work.txt"), "utf8"), "restored work")
    const span = exporter.getFinishedSpans().find(s => s.name === "moyai.runner.restore")
    assert.ok(span)
    assert.equal(span.attributes["moyai.checkpoint.codec"], "gzip")
    assert.equal(span.attributes["moyai.checkpoint.bytes"], archive.length)
    for (const name of ["response_headers_ms", "first_byte_ms", "stream_read_wait_ms", "tar_write_wait_ms", "tar_finalize_ms", "extract_ms", "native_ms"]) {
      const value = span.attributes[`moyai.restore.${name}`]
      assert.ok(typeof value === "number" && value >= 0, name)
    }
  })

  it("emits a terminal error event and finishes cleanly when restore fails", async () => {
    const workspaceDir = await mkdtemp(join(tmpdir(), "moyai-runner-otel-err-"))
    const runner = createRunnerApp({ workspaceDir })
    const runnerUrl = await runner.listen({ host: "127.0.0.1", port: 0 })

    const errTraceId = "99998888777766665555444433332222"
    const errParentId = "1122334455667788"

    try {
      const res = await fetch(`${runnerUrl}/turns`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          traceparent: `00-${errTraceId}-${errParentId}-01`,
        },
        body: JSON.stringify({
          sessionId: "sess-otel-err",
          runId: "run-otel-err",
          writerEpoch: 1,
          prompt: "say hi",
          history: [],
          restoreUrl: "http://169.254.169.254/latest/meta-data/",
          harness: {
            id: "direct-test",
            slug: "direct-test",
            name: "Direct Test",
            version: "1.0.0",
            adapterType: "native",
            command: "false",
            args: [],
            nativeStatePaths: [],
            capabilities: {},
          },
          modelId: "gpt-4o",
          gatewayBaseUrl: "http://127.0.0.1:4000",
          gatewayApiKey: "test-local-key",
          attribution: {
            "x-moyai-user-id": "user-1",
            "x-moyai-session-id": "sess-otel-err",
            "x-moyai-run-id": "run-otel-err",
            "x-moyai-harness-id": "direct-test",
          },
        }),
      })
      assert.equal(res.status, 200)
      const body = await res.text()
      assert.match(body, /"type":"error"/)

      const spans = exporter.getFinishedSpans()
      const restoreSpan = spans.find((s) => s.name === "moyai.runner.restore")
      const turnSpan = spans.find((s) => s.name === "moyai.runner.turn")
      assert.ok(restoreSpan, "expected moyai.runner.restore span")
      assert.ok(turnSpan, "expected moyai.runner.turn span")
      assert.equal(restoreSpan.spanContext().traceId, errTraceId)
      assert.equal(turnSpan.spanContext().traceId, errTraceId)
    } finally {
      await runner.close()
      await rm(workspaceDir, { recursive: true, force: true })
    }
  })

  it("redacts session lookup and scoped GitHub tokens from runner HTTP turn errors and spans", async t => {
    const workspaceDir = await mkdtemp(join(tmpdir(), "moyai-runner-scoped-"))
    const tokens = Array.from({ length: 3 }, () => randomBytes(24).toString("base64url"))
    const gateway = createServer((_req, res) => {
      res.writeHead(500)
      res.end(tokens.join(" and "))
    })
    await new Promise<void>(resolve => gateway.listen(0, "127.0.0.1", resolve))
    const address = gateway.address()
    assert.ok(address && typeof address === "object")
    const runner = createRunnerApp({ workspaceDir })
    t.after(async () => {
      await runner.close()
      await new Promise<void>(resolve => gateway.close(() => resolve()))
      await rm(workspaceDir, { recursive: true, force: true })
    })
    const response = await runner.inject({
      method: "POST", url: "/turns",
      payload: {
        sessionId: "sess-scoped", runId: "run-scoped", writerEpoch: 1, prompt: "test", history: [],
        harness: { id: "direct-test", slug: "direct-test", name: "Direct Test", version: "1.0.0",
          adapterType: "native", command: "moyai-missing-test-command", args: [], nativeStatePaths: [], capabilities: {} },
        modelId: "gpt-4o", gatewayBaseUrl: `http://127.0.0.1:${address.port}`, gatewayApiKey: "test-local-key",
        attribution: { "x-moyai-user-id": "user-1", "x-moyai-session-id": "sess-scoped",
          "x-moyai-run-id": "run-scoped", "x-moyai-harness-id": "direct-test" },
        sessionLookup: { url: "https://moyai.example.test/api/internal/session-lookup/run-scoped", token: tokens[2] },
        env: { MOYAI_GITHUB_REPO_TOKENS: JSON.stringify({ "approved/first": tokens[0], "approved/second": tokens[1] }) },
      },
    })
    assert.equal(response.statusCode, 200)
    for (const token of tokens) assert.ok(!response.body.includes(token))
    const span = exporter.getFinishedSpans().find(item => item.name === "moyai.runner.gateway_direct")
    assert.ok(span)
    assert.match(span.status.message ?? "", /\[REDACTED\] and \[REDACTED\] and \[REDACTED\]/)
    for (const token of tokens) assert.ok(!JSON.stringify(span.events).includes(token))
  })

  it("redacts turn credentials from span exception events and error status messages", async () => {
    const fakeGatewaySecret = ["gw", "cred", "987654321"].join("-")
    const fakeGhSecret = ["gh", "ephemeral", "123456789"].join("-")

    await assert.rejects(
      () =>
        withRedactedSecrets([fakeGatewaySecret, fakeGhSecret], () =>
          withRunnerSpan("moyai.runner.acp.prompt", { "moyai.session_id": "sess-redact" }, async () => {
            throw new Error(`ACP exited: stderr leaked ${fakeGhSecret} and ${fakeGatewaySecret}`)
          }),
        ),
      /ACP exited/,
    )

    const spans = exporter.getFinishedSpans()
    const errSpan = spans.find((s) => s.name === "moyai.runner.acp.prompt")
    assert.ok(errSpan, "expected moyai.runner.acp.prompt span")
    assert.ok(!String(errSpan.status.message ?? "").includes(fakeGhSecret))
    assert.ok(!String(errSpan.status.message ?? "").includes(fakeGatewaySecret))
    assert.ok(String(errSpan.status.message ?? "").includes("[REDACTED]"))
    const exceptionEvent = errSpan.events.find((e) => e.name === "exception")
    assert.ok(exceptionEvent, "expected exception event on span")
    const serialized = JSON.stringify(exceptionEvent.attributes ?? {})
    assert.ok(!serialized.includes(fakeGhSecret))
    assert.ok(!serialized.includes(fakeGatewaySecret))
    assert.ok(serialized.includes("[REDACTED]"))
  })

  it("emits exactly one HTTP span for hijacked streams and for headerless POSTs rejected before preHandler", async () => {
    const { default: Fastify } = await import("fastify")
    const { registerRunnerHttpTelemetry } = await import("./telemetry.js")

    const app = Fastify()
    registerRunnerHttpTelemetry(app, {
      resolveBodyTraceContext: (request) => {
        const body = request.body as { attribution?: { traceparent?: string } } | null | undefined
        return body?.attribution?.traceparent ? { traceparent: body.attribution.traceparent } : undefined
      },
    })
    app.post("/stream", async (_request, reply) => {
      reply.hijack()
      reply.raw.writeHead(200, { "content-type": "text/plain" })
      reply.raw.end("ok")
      await new Promise<void>((resolve) => {
        if (reply.raw.closed) resolve()
        else reply.raw.once("close", resolve)
      })
    })
    // Also simulate a non-hijacked route where reply.raw closes before onResponse runs
    app.post("/early-close", async (_request, reply) => {
      reply.raw.emit("close")
      return { ok: true }
    })

    await app.listen({ port: 0, host: "127.0.0.1" })
    const addr = app.server.address() as { port: number }
    const baseUrl = `http://127.0.0.1:${addr.port}`

    try {
      const traceId = "44444444444444444444444444444444"
      const parentId = "5555555555555555"

      const res1 = await fetch(`${baseUrl}/stream`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ attribution: { traceparent: `00-${traceId}-${parentId}-01` } }),
      })
      assert.equal(res1.status, 200)
      assert.equal(await res1.text(), "ok")

      const res2 = await fetch(`${baseUrl}/early-close`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ attribution: { traceparent: `00-${traceId}-${parentId}-01` } }),
      })
      assert.equal(res2.status, 200)
      await res2.text()

      const res3 = await fetch(`${baseUrl}/stream`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{bad json",
      })
      assert.equal(res3.status, 400)
      await res3.text()

      await new Promise((r) => setTimeout(r, 50))
      const spans = exporter.getFinishedSpans()
      const streamSpans = spans.filter((s) => s.name === "POST /stream")
      const earlyCloseSpans = spans.filter((s) => s.name === "POST /early-close")

      assert.equal(streamSpans.length, 2, `expected 1 hijacked + 1 rejected POST /stream span, got ${streamSpans.length}`)
      assert.equal(earlyCloseSpans.length, 1, `expected exactly 1 POST /early-close span, got ${earlyCloseSpans.length}`)
      assert.equal(earlyCloseSpans[0].spanContext().traceId, traceId)
      const rejectedSpan = streamSpans.find((s) => s.attributes["http.response.status_code"] === 400)
      assert.ok(rejectedSpan, "expected HTTP 400 span for pre-preHandler parse failure")
    } finally {
      await app.close()
    }
  })
})

import assert from "node:assert/strict"
import { once } from "node:events"
import { Readable } from "node:stream"
import { after, before, describe, it, type TestContext } from "node:test"
import { SpanStatusCode, trace } from "@opentelemetry/api"
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { AccountLogin } from "../auth/account-login.js"
import { createServer } from "../index.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { GatewayLogin } from "../gateway/login.js"
import type { Store } from "../db/store.js"
import { observeAnthropicSse } from "./sse-timing.js"

const issuer = "https://sse-relay.example.test"
const publicUrl = "https://moyai-sse.example.test"
const callback = `${publicUrl}/auth/litellm/callback`

const config = loadConfig({
  MOYAI_CHECKPOINT_STORAGE: "local",
  MOYAI_TEMPORAL_ENABLED: "false",
  MOYAI_AUTH_MODE: "litellm",
  MOYAI_PUBLIC_URL: publicUrl,
  LITELLM_API_URL: issuer,
  MOYAI_SESSION_SECRET: "<SESSION_SECRET>".repeat(3),
  LITELLM_API_KEY: "<API_KEY>",
  MOYAI_GATEWAY_LOGIN_REGISTRATION: JSON.stringify({
    issuer, gateway: issuer, callback, authorize: `${issuer}/authorize`, client_id: "sse-client",
  }),
})

const token = {
  token_type: "DPoP", access_token: "sse-access", refresh_token: "sse-refresh", expires_in: 600,
  user_id: "sse-user-1", user_alias: "SSE Tester", user_role: "internal_user", team_id: "sse-team",
}

const delegated = (login: GatewayLogin, store: Store) =>
  new AccountLogin(config, store, { startPath: login.startPath, callbackPath: login.callbackPath, current: async () => login })

describe("gateway-relay SSE stream timing", () => {
  let exporter: InMemorySpanExporter
  let provider: NodeTracerProvider

  before(() => {
    exporter = new InMemorySpanExporter()
    provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    provider.register()
  })

  after(async () => {
    await provider.shutdown()
    trace.disable()
  })

  it("records sse.first_bytes, sse.first_event (message_start), sse.first_thinking, and sse.first_text_delta from fragmented Anthropic SSE and passes bytes unchanged", async (t) => {
    const server = await createServer({ config })
    t.after(() => server.close())
    const { app, store } = server
    const login = new GatewayLogin(config, store)
    const gateway = new LiteLLMGateway(config, delegated(login, store))

    // Three fragments: first splits mid-data, second completes message_start and adds thinking block,
    // third adds a nonempty text_delta.
    const fragment1 = "event: message_start\ndata: "
    const fragment2 = '{"type":"message_start"}\n\nevent: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking"}}\n\n'
    const fragment3 = 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"private"}}\n\n' +
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Hello"}}\n\n'
    const fullSse = fragment1 + fragment2 + fragment3

    t.mock.method(globalThis, "fetch", async (url: string) => {
      if (url === `${issuer}/token`) return Response.json(token)
      // Upstream /v1/messages — return fragmented SSE
      assert.ok(url.endsWith("/v1/messages"), `unexpected fetch url: ${url}`)
      const body = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(new TextEncoder().encode(fragment1))
          ctrl.enqueue(new TextEncoder().encode(fragment2))
          ctrl.enqueue(new TextEncoder().encode(fragment3))
          ctrl.close()
        },
      })
      return new Response(body, { headers: { "content-type": "text/event-stream" } })
    })

    const { url, flow } = await login.begin()
    const cookie = await login.finish(flow, new URL(url).searchParams.get("state"), "code")
    const user = await login.identify(cookie)
    const session = await server.orchestrator.createSession({ userId: user.id })
    const run = await store.createRun({
      id: "sse-run-1", sessionId: session.id, operationKey: "sse-op-1", status: "running", prompt: "stream",
      harnessId: session.harnessId, modelId: session.modelId, sandboxId: session.sandboxId, writerEpoch: session.writerEpoch,
      traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
    })
    const access = await gateway.runnerAccess(user.id, run.id, "sse-traceparent")

    exporter.reset()
    const res = await app.inject({
      method: "POST", url: "/api/internal/gateway/v1/messages",
      headers: { authorization: `Bearer ${access.gatewayApiKey}` },
      payload: { model: session.modelId, messages: [{ role: "user", content: "ping" }] },
    })

    assert.equal(res.statusCode, 200, res.body)
    assert.match(String(res.headers["content-type"]), /text\/event-stream/)

    // Wire transparency: exact bytes must be preserved.
    assert.equal(res.body, fullSse)

    const relaySpan = exporter.getFinishedSpans().find(s => s.name === "moyai.gateway.model_request")
    assert.ok(relaySpan, "relay span not found")
    const eventNames = relaySpan.events.map(e => e.name)
    assert.deepEqual(eventNames, [
      "sse.first_bytes", "sse.first_event", "sse.first_content", "sse.first_thinking_block_start", "sse.first_thinking", "sse.first_text_delta",
    ])

    const firstEvent = relaySpan.events.find(e => e.name === "sse.first_event")
    assert.equal(firstEvent?.attributes?.["sse.event.kind"], "message_start")

    // No SSE body content, model names, thought text, or auth values must appear in span attributes or events.
    const spanJson = JSON.stringify({ attributes: relaySpan.attributes, events: relaySpan.events })
    assert.ok(!spanJson.includes("Hello"), "text_delta content must not appear in telemetry")
    assert.ok(!spanJson.includes("private"), "thinking_delta content must not appear in telemetry")
    assert.ok(!spanJson.includes("sse-access"), "access token must not appear in telemetry")
  })

  it("records sse.first_event as the first non-message_start block type when message_start is absent", async (t) => {
    const server = await createServer({ config })
    t.after(() => server.close())
    const { app, store } = server
    const login = new GatewayLogin(config, store)
    const gateway = new LiteLLMGateway(config, delegated(login, store))

    const sse = 'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text"}}\n\n' +
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi"}}\n\n'

    t.mock.method(globalThis, "fetch", async (url: string) => {
      if (url === `${issuer}/token`) return Response.json(token)
      return new Response(sse, { headers: { "content-type": "text/event-stream" } })
    })

    const { url, flow } = await login.begin()
    const cookie = await login.finish(flow, new URL(url).searchParams.get("state"), "code")
    const user = await login.identify(cookie)
    const session = await server.orchestrator.createSession({ userId: user.id })
    const run = await store.createRun({
      id: "sse-run-2", sessionId: session.id, operationKey: "sse-op-2", status: "running", prompt: "s",
      harnessId: session.harnessId, modelId: session.modelId, sandboxId: session.sandboxId, writerEpoch: session.writerEpoch,
      traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
    })
    const access = await gateway.runnerAccess(user.id, run.id, "trace-2")

    exporter.reset()
    const res = await app.inject({
      method: "POST", url: "/api/internal/gateway/v1/messages",
      headers: { authorization: `Bearer ${access.gatewayApiKey}` },
      payload: { messages: [{ role: "user", content: "hi" }] },
    })

    assert.equal(res.statusCode, 200)
    assert.equal(res.body, sse)

    const relaySpan = exporter.getFinishedSpans().find(s => s.name === "moyai.gateway.model_request")
    assert.ok(relaySpan)
    const eventNames = relaySpan.events.map(e => e.name)
    assert.deepEqual(eventNames, ["sse.first_bytes", "sse.first_event", "sse.first_content", "sse.first_text_delta"])
    const firstEvent = relaySpan.events.find(e => e.name === "sse.first_event")
    assert.equal(firstEvent?.attributes?.["sse.event.kind"], "text")
  })

  it("does not record SSE events for non-event-stream responses and passes bytes unchanged", async (t) => {
    const server = await createServer({ config })
    t.after(() => server.close())
    const { app, store } = server
    const login = new GatewayLogin(config, store)
    const gateway = new LiteLLMGateway(config, delegated(login, store))

    const jsonBody = '{"type":"message","content":[{"type":"text","text":"hi"}]}'
    t.mock.method(globalThis, "fetch", async (url: string) => {
      if (url === `${issuer}/token`) return Response.json(token)
      return new Response(jsonBody, { headers: { "content-type": "application/json" } })
    })

    const { url, flow } = await login.begin()
    const cookie = await login.finish(flow, new URL(url).searchParams.get("state"), "code")
    const user = await login.identify(cookie)
    const session = await server.orchestrator.createSession({ userId: user.id })
    const run = await store.createRun({
      id: "sse-run-3", sessionId: session.id, operationKey: "sse-op-3", status: "running", prompt: "s",
      harnessId: session.harnessId, modelId: session.modelId, sandboxId: session.sandboxId, writerEpoch: session.writerEpoch,
      traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
    })
    const access = await gateway.runnerAccess(user.id, run.id, "trace-3")

    exporter.reset()
    const res = await app.inject({
      method: "POST", url: "/api/internal/gateway/v1/messages",
      headers: { authorization: `Bearer ${access.gatewayApiKey}` },
      payload: { messages: [{ role: "user", content: "hi" }] },
    })

    assert.equal(res.statusCode, 200)
    assert.equal(res.body, jsonBody)

    const relaySpan = exporter.getFinishedSpans().find(s => s.name === "moyai.gateway.model_request")
    assert.ok(relaySpan)
    const sseEvents = relaySpan.events.filter(e => e.name.startsWith("sse."))
    assert.equal(sseEvents.length, 0, "no SSE events expected for application/json response")
  })

  it("does not add SSE events for non-/v1/messages paths even with event-stream content", async (t) => {
    const server = await createServer({ config })
    t.after(() => server.close())
    const { app, store } = server
    const login = new GatewayLogin(config, store)
    const gateway = new LiteLLMGateway(config, delegated(login, store))

    const sse = 'event: message_start\ndata: {}\n\nevent: content_block_delta\ndata: {"delta":{"type":"text_delta","text":"ok"}}\n\n'
    t.mock.method(globalThis, "fetch", async (url: string) => {
      if (url === `${issuer}/token`) return Response.json(token)
      return new Response(sse, { headers: { "content-type": "text/event-stream" } })
    })

    const { url, flow } = await login.begin()
    const cookie = await login.finish(flow, new URL(url).searchParams.get("state"), "code")
    const user = await login.identify(cookie)
    const session = await server.orchestrator.createSession({ userId: user.id })
    const run = await store.createRun({
      id: "sse-run-4", sessionId: session.id, operationKey: "sse-op-4", status: "running", prompt: "s",
      harnessId: session.harnessId, modelId: session.modelId, sandboxId: session.sandboxId, writerEpoch: session.writerEpoch,
      traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
    })
    const access = await gateway.runnerAccess(user.id, run.id, "trace-4")

    exporter.reset()
    // Use /v1/responses (not /v1/messages) — SSE timing should NOT activate
    const res = await app.inject({
      method: "POST", url: "/api/internal/gateway/v1/responses",
      headers: { authorization: `Bearer ${access.gatewayApiKey}` },
      payload: { messages: [{ role: "user", content: "hi" }] },
    })

    assert.equal(res.statusCode, 200)
    assert.equal(res.body, sse)

    const relaySpan = exporter.getFinishedSpans().find(s => s.name === "moyai.gateway.model_request")
    assert.ok(relaySpan)
    const sseEvents = relaySpan.events.filter(e => e.name.startsWith("sse."))
    assert.equal(sseEvents.length, 0, "SSE timing only activates for /v1/messages")
  })

  it("skips malformed and oversized frames and recognizes text, tool and thought deltas after comments", async (t) => {
    const server = await createServer({ config })
    t.after(() => server.close())
    const { app, store } = server
    const login = new GatewayLogin(config, store)
    const gateway = new LiteLLMGateway(config, delegated(login, store))

    const bigLines = Array.from({ length: 20 }, () => "data: " + "x".repeat(500) + "\r\n")
    const tail = [
      "\r\n: comment\r\n\r\ndata: not JSON\r\n\r\n",
      'data: {"type":"content_block_delta",\r\ndata: "delta":{"type":"input_json_delta"}}\r\n\r',
      '\ndata: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"private"}}\r\n\r\n',
      'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":""}}\r\n\r\n',
      'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ok"}}\r\n\r\n',
    ]
    const fragments = [...bigLines, ...tail]
    const fullBody = fragments.join("")

    t.mock.method(globalThis, "fetch", async (url: string) => {
      if (url === `${issuer}/token`) return Response.json(token)
      const body = new ReadableStream<Uint8Array>({
        start(ctrl) {
          for (const fragment of fragments) ctrl.enqueue(new TextEncoder().encode(fragment))
          ctrl.close()
        },
      })
      return new Response(body, { headers: { "content-type": "text/event-stream" } })
    })

    const { url, flow } = await login.begin()
    const cookie = await login.finish(flow, new URL(url).searchParams.get("state"), "code")
    const user = await login.identify(cookie)
    const session = await server.orchestrator.createSession({ userId: user.id })
    const run = await store.createRun({
      id: "sse-run-5", sessionId: session.id, operationKey: "sse-op-5", status: "running", prompt: "s",
      harnessId: session.harnessId, modelId: session.modelId, sandboxId: session.sandboxId, writerEpoch: session.writerEpoch,
      traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
    })
    const access = await gateway.runnerAccess(user.id, run.id, "trace-5")

    exporter.reset()
    const res = await app.inject({
      method: "POST", url: "/api/internal/gateway/v1/messages",
      headers: { authorization: `Bearer ${access.gatewayApiKey}` },
      payload: { messages: [{ role: "user", content: "big" }] },
    })

    assert.equal(res.statusCode, 200)
    assert.equal(res.body, fullBody)

    const relaySpan = exporter.getFinishedSpans().find(s => s.name === "moyai.gateway.model_request")
    assert.ok(relaySpan)
    assert.deepEqual(relaySpan.events.map(event => event.name), [
      "sse.first_bytes", "sse.first_event", "sse.first_content", "sse.first_thinking", "sse.first_text_delta",
    ])
    assert.deepEqual(relaySpan.events[1]?.attributes, { "sse.event.kind": "tool_use" })
    assert.deepEqual(relaySpan.events[2]?.attributes, { "sse.event.kind": "tool_use" })
  })

  it("tears down upstream when the observed stream is closed or upstream errors", async () => {
    const source = new Readable({ read() {} })
    const span = trace.getTracer("test").startSpan("cancel")
    const stream = observeAnthropicSse(source, span)
    const closed = new Promise<void>(resolve => source.once("close", resolve))
    stream.destroy()
    await closed
    assert.equal(source.destroyed, true)
    span.end()

    const failing = new Readable({ read() {} })
    const errorSpan = trace.getTracer("test").startSpan("error")
    const observed = observeAnthropicSse(failing, errorSpan)
    const error = once(observed, "error")
    const expected = new Error("upstream failure")
    failing.destroy(expected)
    assert.deepEqual(await error, [expected])
    errorSpan.end()
  })

  it("timestamps the thinking block start separately from its first delta", async () => {
    exporter.reset()
    const source = new Readable({ read() {} })
    const span = trace.getTracer("test").startSpan("thinking")
    const stream = observeAnthropicSse(source, span)
    const ended = once(stream, "end")
    stream.resume()

    const start = once(stream, "data")
    source.push('data: {"type":"content_block_start","content_block":{"type":"thinking"}}\n\n')
    await start
    const between = performance.timeOrigin + performance.now()
    const delta = once(stream, "data")
    source.push('data: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"private"}}\n\n')
    await delta
    source.push(null)
    await ended
    span.end()

    const events = exporter.getFinishedSpans().find(item => item.name === "thinking")!.events
    const time = (name: string) => {
      const event = events.find(item => item.name === name)
      assert.ok(event, name)
      return event.time[0] * 1000 + event.time[1] / 1e6
    }
    assert.ok(time("sse.first_thinking_block_start") <= between)
    assert.ok(time("sse.first_thinking") > between)
  })

  it("ignores unauthenticated requests without touching SSE inspection state", async (t) => {
    const server = await createServer({ config })
    t.after(() => server.close())

    exporter.reset()
    const res = await server.app.inject({
      method: "POST", url: "/api/internal/gateway/v1/messages",
      headers: { authorization: "Bearer bad-token" },
      payload: { messages: [] },
    })

    assert.equal(res.statusCode, 401)
    // No relay span should be created for rejected requests.
    const relaySpan = exporter.getFinishedSpans().find(s => s.name === "moyai.gateway.model_request")
    assert.equal(relaySpan, undefined)
  })

  async function requestMcp(t: TestContext, reply: () => Response) {
    const server = await createServer({ config })
    t.after(() => server.close())
    const { app, store } = server
    const login = new GatewayLogin(config, store)
    const gateway = new LiteLLMGateway(config, delegated(login, store))
    t.mock.method(globalThis, "fetch", async (url: string) => {
      if (url === `${issuer}/token`) return Response.json(token)
      assert.equal(url, `${issuer}/mcp`)
      return reply()
    })
    const { url, flow } = await login.begin()
    const cookie = await login.finish(flow, new URL(url).searchParams.get("state"), "code")
    const user = await login.identify(cookie)
    const session = await server.orchestrator.createSession({ userId: user.id })
    const run = await store.createRun({
      id: "mcp-timing-run", sessionId: session.id, operationKey: "mcp-timing", status: "running", prompt: "stream",
      harnessId: session.harnessId, modelId: session.modelId, sandboxId: session.sandboxId, writerEpoch: session.writerEpoch,
      traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
    })
    const access = await gateway.runnerAccess(user.id, run.id, "mcp-traceparent", true)
    exporter.reset()
    return app.inject({
      method: "POST", url: "/api/internal/gateway/mcp",
      headers: { authorization: `Bearer ${access.gatewayMcpToken}` },
      payload: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    })
  }

  it("parents delegated lookup, DPoP, and upstream first-byte and EOF spans to the MCP request", { timeout: 5000 }, async (t) => {
    function gate() {
      let resolve!: () => void
      const promise = new Promise<void>(done => { resolve = done })
      return { promise, resolve }
    }
    const firstRead = gate()
    const secondRead = gate()
    const sendFirst = gate()
    const sendEof = gate()
    const payload = '{"jsonrpc":"2.0","id":1,"result":{"tools":[]}}'
    try {
      let sent = false
      const response = requestMcp(t, () => new Response(new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (!sent) {
            firstRead.resolve()
            await sendFirst.promise
            sent = true
            controller.enqueue(new TextEncoder().encode(payload))
          } else {
            secondRead.resolve()
            await sendEof.promise
            controller.close()
          }
        },
      }, { highWaterMark: 0 }), { headers: { "content-type": "application/json" } }))
      const checkpoint = async (read: Promise<void>) =>
        Promise.race([read, response.then(() => assert.fail("response ended before the expected upstream read"))])
      const finished = () => exporter.getFinishedSpans().filter(span => span.name.startsWith("moyai.gateway.mcp_"))
      await checkpoint(firstRead.promise)
      const beforeFirst = finished()
      sendFirst.resolve()
      await checkpoint(secondRead.promise)
      const beforeEof = finished()
      sendEof.resolve()
      const result = await response

      assert.equal(result.statusCode, 200)
      assert.equal(result.body, payload)
      assert.deepEqual(beforeFirst.map(span => span.name).sort(), [
        "moyai.gateway.mcp_dpop", "moyai.gateway.mcp_grant", "moyai.gateway.mcp_grant",
      ])
      assert.deepEqual(beforeEof.filter(span => !beforeFirst.includes(span)).map(span => span.name), [
        "moyai.gateway.mcp_upstream_first_byte",
      ])
      const spans = finished()
      const parent = spans.find(span => span.name === "moyai.gateway.mcp_request")
      assert.ok(parent)
      const complete = spans.find(span => span.name === "moyai.gateway.mcp_upstream_complete")
      assert.ok(complete)
      assert.deepEqual(complete.attributes, { "moyai.gateway.outcome": "complete" })
      for (const span of spans.filter(span => span !== parent)) {
        assert.equal(span.parentSpanId, parent.spanContext().spanId)
        assert.equal(span.spanContext().traceId, parent.spanContext().traceId)
        assert.deepEqual(span.events, [])
        const attributes: Record<string, string> = span.name === "moyai.gateway.mcp_upstream_first_byte" ? { "moyai.gateway.outcome": "first_byte" }
          : span === complete ? { "moyai.gateway.outcome": "complete" } : {}
        assert.deepEqual(span.attributes, attributes)
      }
    } finally {
      sendFirst.resolve()
      sendEof.resolve()
    }
  })

  it("finishes MCP upstream timing without a first byte for a bodyless response", async (t) => {
    const response = await requestMcp(t, () => new Response(null, { status: 204 }))
    assert.equal(response.statusCode, 204)
    const spans = exporter.getFinishedSpans()
    for (const phase of ["first_byte", "complete"]) {
      const span = spans.find(span => span.name === `moyai.gateway.mcp_upstream_${phase}`)
      assert.ok(span)
      assert.deepEqual(span.attributes, { "moyai.gateway.outcome": "empty" })
    }
  })

  it("distinguishes enforcing the MCP error body limit from upstream cancellation", async (t) => {
    let cancelled = false
    const response = await requestMcp(t, () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(4097).fill(120))
      },
      cancel() {
        cancelled = true
      },
    }), { status: 502 }))
    assert.equal(response.statusCode, 502)
    assert.deepEqual(response.json(), { error: "LiteLLM could not complete this MCP request." })
    assert.equal(cancelled, true)
    const spans = exporter.getFinishedSpans()
    const firstByte = spans.find(span => span.name === "moyai.gateway.mcp_upstream_first_byte")
    assert.equal(firstByte?.attributes["moyai.gateway.outcome"], "first_byte")
    const complete = spans.find(span => span.name === "moyai.gateway.mcp_upstream_complete")
    assert.equal(complete?.attributes["moyai.gateway.outcome"], "truncated")
    assert.equal(complete?.status.code, SpanStatusCode.OK)
  })

  it("returns the MCP error without reading again when the upstream stalls at the cap", { timeout: 5000 }, async (t) => {
    let stalled: ReadableStreamDefaultController<Uint8Array> | undefined
    let nextRead!: () => void
    const readPastLimit = new Promise<void>(resolve => { nextRead = resolve })
    let cancelled = false
    const response = requestMcp(t, () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(4096).fill(120))
      },
      pull(controller) {
        stalled = controller
        nextRead()
      },
      cancel() {
        cancelled = true
      },
    }, { highWaterMark: 0 }), { status: 502 }))
    try {
      const result = await Promise.race([
        response,
        readPastLimit.then(() => assert.fail("relay waited for more data after reaching the error body cap")),
      ])
      assert.equal(result.statusCode, 502)
      assert.deepEqual(result.json(), { error: "LiteLLM could not complete this MCP request." })
      assert.equal(cancelled, true)
      const complete = exporter.getFinishedSpans().find(span => span.name === "moyai.gateway.mcp_upstream_complete")
      assert.equal(complete?.attributes["moyai.gateway.outcome"], "limit_reached")
      assert.equal(complete?.status.code, SpanStatusCode.OK)
    } finally {
      if (stalled) {
        stalled.close()
        await response
      }
    }
  })

  for (const bytes of [4095, 4096, 4097]) {
    it(`records the MCP error body outcome for ${bytes} bytes across reads`, async (t) => {
      let reads = 0
      let cancelled = false
      const response = await requestMcp(t, () => new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          switch (++reads) {
            case 1:
              controller.enqueue(new Uint8Array(Math.min(bytes, 4096)).fill(120))
              if (bytes === 4096) controller.close()
              break
            case 2: controller.enqueue(new Uint8Array(0)); break
            case 3:
              if (bytes < 4096) controller.close()
              else controller.enqueue(Uint8Array.of(120))
              break
            default: assert.fail("read past the first excess byte")
          }
        },
        cancel() {
          cancelled = true
        },
      }, { highWaterMark: 0 }), { status: 502 }))
      assert.equal(response.statusCode, 502)
      assert.deepEqual(response.json(), { error: "LiteLLM could not complete this MCP request." })
      const complete = exporter.getFinishedSpans().find(span => span.name === "moyai.gateway.mcp_upstream_complete")
      assert.equal(complete?.attributes["moyai.gateway.outcome"], bytes < 4096 ? "complete" : "limit_reached")
      assert.equal(complete?.status.code, SpanStatusCode.OK)
      assert.equal(reads, bytes < 4096 ? 3 : 1)
      assert.equal(cancelled, bytes === 4097)
    })
  }
})

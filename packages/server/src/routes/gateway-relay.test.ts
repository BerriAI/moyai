import assert from "node:assert/strict"
import { once } from "node:events"
import { Readable } from "node:stream"
import { after, before, describe, it } from "node:test"
import { trace } from "@opentelemetry/api"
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

it("preserves upstream media types, parameters and bytes for script transcriptions", async t => {
  const server = await createServer({ config })
  t.after(() => server.close())
  const { app, store } = server
  const login = new GatewayLogin(config, store)
  const gateway = new LiteLLMGateway(config, delegated(login, store))
  let upstream: Response
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === `${issuer}/token`) return Response.json(token)
    if (url === `${issuer}/v1/models`) return Response.json({ data: [{ id: "whisper" }] })
    if (url === `${issuer}/model/info`) return Response.json({ data: [] })
    assert.equal(url, `${issuer}/v1/audio/transcriptions`)
    return upstream
  })
  const { url, flow } = await login.begin()
  const cookie = await login.finish(flow, new URL(url).searchParams.get("state"), "code")
  const user = await login.identify(cookie)
  const session = await server.orchestrator.createSession({ userId: user.id, teamId: user.teamId })
  const run = await store.createRun({
    id: "audio-run", sessionId: session.id, operationKey: "audio", status: "running", prompt: "transcribe",
    harnessId: session.harnessId, modelId: session.modelId, sandboxId: session.sandboxId, writerEpoch: session.writerEpoch,
    traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
  })
  const access = await gateway.runnerAccess(user.id, run.id, "trace", true)
  const form = new FormData()
  form.set("model", "whisper")
  form.set("file", new Blob(["audio"]), "speech.wav")
  const srt = "1\r\n00:00:00,000 --> 00:00:01,000\r\nCafé\r\n"
  for (const [format, type, body] of [
    ["vtt", "text/vtt; charset=utf-8", "WEBVTT\n\n00:00.000 --> 00:01.000\nCafé\n"],
    ["srt", "text/srt", srt],
    ["srt", "application/x-subrip", srt],
    ["text", "text/plain; charset=utf-8", "Café\n"],
    ["json", undefined, '{"text":"Café"}'],
  ] as const) {
    form.set("response_format", format)
    const encoded = new Response(form)
    const bytes = Buffer.from(body)
    upstream = new Response(bytes, { headers: type ? { "content-type": type } : {} })
    const res = await app.inject({
      method: "POST", url: "/api/internal/gateway/scripts/v1/audio/transcriptions",
      headers: { authorization: `Bearer ${access.gatewayScriptToken}`, "content-type": encoded.headers.get("content-type")! },
      payload: Buffer.from(await encoded.arrayBuffer()),
    })
    assert.equal(res.statusCode, 200, res.body)
    assert.equal(res.headers["content-type"], type ?? "application/json")
    assert.equal(res.headers["x-content-type-options"], "nosniff")
    assert.equal(res.headers["content-security-policy"], "default-src 'none'; sandbox")
    assert.deepEqual(res.rawPayload, bytes)
  }
})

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

    let upstreamHeaders: Headers | undefined
    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
      if (url === `${issuer}/token`) return Response.json(token)
      // Upstream /v1/messages — return fragmented SSE
      assert.ok(url.endsWith("/v1/messages"), `unexpected fetch url: ${url}`)
      upstreamHeaders = new Headers(init?.headers)
      const body = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(new TextEncoder().encode(fragment1))
          ctrl.enqueue(new TextEncoder().encode(fragment2))
          ctrl.enqueue(new TextEncoder().encode(fragment3))
          ctrl.close()
        },
      })
      return new Response(body, { headers: { "content-type": "Text/Event-Stream; charset=utf-8" } })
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
      headers: { authorization: `Bearer ${access.gatewayApiKey}`, "x-litellm-tags": "client-tag", "user-agent": "claude-code" },
      payload: { model: session.modelId, messages: [{ role: "user", content: "ping" }] },
    })

    assert.equal(res.statusCode, 200, res.body)
    assert.equal(upstreamHeaders?.get("x-litellm-tags"), `moyai,moyai-harness:${run.harnessId}`)
    assert.equal(upstreamHeaders?.get("user-agent"), "Moyai")
    assert.equal(upstreamHeaders?.get("x-moyai-session-id"), session.id)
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
})

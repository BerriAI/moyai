import assert from "node:assert/strict"
import { createServer, type ServerResponse } from "node:http"
import { it } from "node:test"
import { AcpRelay } from "./acp-relay.js"

it("gives relayed background tool calls time to receive the wait result", async t => {
  const upstream = createServer((_request, reply) => { reply.end("{}") })
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve))
  t.after(() => { upstream.closeAllConnections(); upstream.close() })
  const port = (upstream.address() as { port: number }).port
  const relay = new AcpRelay()
  t.after(() => relay.close())
  const session = relay.open(await relay.listen())
  const tools = ["wait", "other"].map(name => ({
    type: "http" as const, name, url: `http://127.0.0.1:${port}/${name}`, headers: [],
  }))
  session.begin(undefined, tools, {}, AbortSignal.timeout(3000))
  const originalFetch = globalThis.fetch
  const timeouts: Array<number | undefined> = []
  t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit & { dispatcher?: object }) => {
    if (String(input).startsWith(`http://127.0.0.1:${port}/`)) {
      const options = init?.dispatcher as Record<symbol, { headersTimeout?: number }> | undefined
      const key = options && Object.getOwnPropertySymbols(options).find(symbol => symbol.description === "options")
      timeouts.push(key && options?.[key]?.headersTimeout)
    }
    return originalFetch(input, init)
  })
  const [wait, other] = session.localMcp(tools)
  assert.ok("url" in wait && "url" in other)
  for (const [url, method] of [[wait.url, "tools/call"], [wait.url, "tools/list"], [other.url, "tools/call"]]) {
    const result = await originalFetch(url, { method: "POST", body: JSON.stringify({ method }) })
    assert.equal(await result.text(), "{}")
  }
  assert.deepEqual(timeouts, [660_000, undefined, undefined])
})

it("isolates relay capabilities and streams SSE without buffering across turns", async t => {
  let response!: ServerResponse
  let closed!: Promise<void>
  const upstream = createServer(async (request, reply) => {
    assert.equal(request.url, "/v1/responses")
    assert.equal(request.headers.authorization, "Bearer <GRANT>")
    assert.equal(request.headers.cookie, undefined)
    const body = []
    for await (const chunk of request) body.push(chunk)
    assert.deepEqual(JSON.parse(Buffer.concat(body).toString()), { stream: true })
    response = reply
    closed = new Promise(resolve => reply.once("close", resolve))
    reply.writeHead(200, { "content-type": "text/event-stream" })
    reply.write("data: first\n\n")
  })
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve))
  t.after(() => { upstream.closeAllConnections(); upstream.close() })
  const port = (upstream.address() as { port: number }).port
  const relay = new AcpRelay()
  t.after(() => relay.close())
  const base = await relay.listen()
  const first = relay.open(base)
  const second = relay.open(base)
  const signal = new AbortController().signal
  assert.match(first.gatewayUrl, /^http:\/\/127\.0\.0\.1:/)
  assert.notEqual(first.gatewayUrl, second.gatewayUrl)
  first.begin({ url: `http://127.0.0.1:${port}/v1`, headers: { authorization: "Bearer <GRANT>" } }, [], {}, signal)
  const post = (url: string) => fetch(url + "/responses", {
    method: "POST", headers: { cookie: "not-forwarded", "content-type": "application/json" }, body: '{"stream":true}',
    signal: AbortSignal.timeout(3000),
  })
  assert.equal((await post(second.gatewayUrl)).status, 403)
  const client = await post(first.gatewayUrl)
  assert.equal(client.headers.get("content-type"), "text/event-stream")
  const reader = client.body!.getReader()
  assert.equal(Buffer.from((await reader.read()).value!).toString(), "data: first\n\n")
  response.write("data: second\n\n")
  assert.equal(Buffer.from((await reader.read()).value!).toString(), "data: second\n\n")
  first.end()
  await closed
  assert.equal((await post(first.gatewayUrl)).status, 403)
  first.close()
  assert.equal((await post(first.gatewayUrl)).status, 404)
})

it("applies direct gateway metadata only to the selected model and filters the gateway catalog", async t => {
  const upstream = createServer(async (request, reply) => {
    reply.setHeader("content-type", "application/json")
    if (request.method === "GET") {
      reply.end(JSON.stringify({ data: [{ id: "chat" }, { id: "embed" }, { id: "unknown" }] }))
      return
    }
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    reply.end(Buffer.concat(chunks))
  })
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve))
  t.after(() => { upstream.closeAllConnections(); upstream.close() })
  const relay = new AcpRelay()
  t.after(() => relay.close())
  const session = relay.open(await relay.listen())
  session.begin({
    url: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/v1`, headers: {},
    modelMetadata: { selected: "chat", nonChat: ["embed"], policy: { reasoningEffort: "medium", maxOutputTokens: 1024 } },
  }, [], {}, AbortSignal.timeout(3000))
  const models = await fetch(session.gatewayUrl + "/models")
  assert.deepEqual(await models.json(), { data: [{ id: "chat" }, { id: "unknown" }] })
  const post = async (path: string, body: object) => (await fetch(session.gatewayUrl + "/" + path, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  })).json()
  assert.deepEqual(await post("chat/completions", { model: "chat", stream: true }),
    { model: "chat", stream: true, reasoning_effort: "medium", max_completion_tokens: 1024 })
  assert.deepEqual(await post("messages", { model: "chat", max_tokens: 8000 }), { model: "chat", max_tokens: 1024 })
  assert.deepEqual(await post("responses", { model: "unknown" }), { model: "unknown" })
})

it("reconnects a stateful MCP stream when GET is the first request of a new turn", async t => {
  const calls: Array<[string, string | undefined, string | undefined]> = []
  const upstream = createServer(async (request, reply) => {
    const body = []
    for await (const chunk of request) body.push(chunk)
    const method = request.method === "POST" ? JSON.parse(Buffer.concat(body).toString()).method : request.method!
    const grant = request.headers.authorization
    const sessionId = "upstream-" + grant
    const supplied = request.headers["mcp-session-id"] as string | undefined
    calls.push([method, grant, supplied])
    if (method === "initialize") {
      assert.equal(request.headers["content-type"], "application/json")
      assert.match(request.headers.accept!, /application\/json/)
      reply.writeHead(200, { "mcp-session-id": sessionId }).end("{}")
    } else if (supplied !== sessionId) {
      reply.writeHead(404).end()
    } else if (method === "GET") {
      assert.equal(request.headers.accept, "text/event-stream")
      reply.writeHead(200, { "content-type": "text/event-stream" }).end("data: ready\n\n")
    } else {
      reply.writeHead(204).end()
    }
  })
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve))
  t.after(() => { upstream.closeAllConnections(); upstream.close() })
  const relay = new AcpRelay()
  t.after(() => relay.close())
  const session = relay.open(await relay.listen())
  const upstreamMcp = (grant: string) => [{ type: "http" as const, name: "tools",
    url: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/mcp`,
    headers: [{ name: "authorization", value: grant }],
  }]
  const first = "Bearer <FIRST_GRANT>"
  const second = "Bearer <SECOND_GRANT>"
  const [local] = session.localMcp(upstreamMcp(first))
  assert.ok("url" in local)
  const signal = AbortSignal.timeout(3000)
  const post = (method: string, id?: string) => fetch(local.url, {
    method: "POST", headers: { accept: "application/json, text/event-stream", "content-type": "application/json",
      ...(id ? { "mcp-session-id": id } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", method }), signal,
  })
  session.begin(undefined, upstreamMcp(first), {}, signal)
  const initialized = await post("initialize")
  const localId = initialized.headers.get("mcp-session-id")
  assert.ok(localId)
  await initialized.text()
  assert.equal((await post("notifications/initialized", localId)).status, 204)
  await session.end()
  const get = () => fetch(local.url, { headers: { accept: "text/event-stream", "mcp-session-id": localId }, signal })
  assert.equal((await get()).status, 403)
  session.begin(undefined, upstreamMcp(second), {}, signal)
  const stream = await get()
  assert.equal(stream.status, 200)
  assert.equal(stream.headers.get("content-type"), "text/event-stream")
  assert.equal(await stream.text(), "data: ready\n\n")
  await session.end()
  assert.deepEqual(calls, [
    ["initialize", first, undefined],
    ["notifications/initialized", first, "upstream-" + first],
    ["DELETE", first, "upstream-" + first],
    ["initialize", second, undefined],
    ["notifications/initialized", second, "upstream-" + second],
    ["GET", second, "upstream-" + second],
    ["DELETE", second, "upstream-" + second],
  ])
})

for (const [reconnect, code, message] of [
  [false, "auth_expired", "LiteLLM MCP authentication expired. Sign in again before retrying."],
  [true, "auth_expired", "LiteLLM MCP authentication expired. Sign in again before retrying."],
  [true, "credential_rejected", "LiteLLM rejected the configured MCP credential. Ask an administrator to update it before retrying."],
] as const) {
  it(`returns terminal gateway MCP auth as a tool error (${reconnect ? "reconnect" : "direct"}, ${code})`, async t => {
    let expired = false
    let rejected = 0
    const upstream = createServer(async (request, reply) => {
      if (request.method === "DELETE") { reply.writeHead(204).end(); return }
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const { method, id } = JSON.parse(Buffer.concat(chunks).toString())
      if (expired) {
        rejected++
        reply.writeHead(401, { "content-type": "application/json", "x-moyai-mcp-error": code })
          .end(JSON.stringify({ error: message, code, retryable: false }))
      } else if (method === "tools/call" && id === 97) {
        reply.writeHead(401).end("private gateway detail")
      } else if (method === "tools/call" && id === 98) {
        reply.writeHead(502).end("private gateway detail")
      } else if (method === "tools/call" && id === 94) {
        reply.writeHead(504).end("private gateway detail")
      } else if (method === "tools/call" && request.headers["mcp-session-id"]) {
        reply.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "Unknown MCP session." }))
      } else if (method === "tools/call") {
        reply.writeHead(404).end("private gateway detail")
      } else {
        assert.equal(method, "initialize")
        reply.writeHead(200, { "mcp-session-id": "gateway-session" }).end("{}")
      }
    })
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve))
    t.after(() => { upstream.closeAllConnections(); upstream.close() })
    const relay = new AcpRelay()
    t.after(() => relay.close())
    const session = relay.open(await relay.listen())
    const servers = [{ type: "http" as const, name: "litellm",
      url: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/internal/gateway/mcp`, headers: [],
    }]
    const [local] = session.localMcp(servers)
    assert.ok("url" in local)
    const signal = AbortSignal.timeout(3000)
    const post = (method: string, id: number, sessionId?: string, tool?: string) => fetch(local.url, {
      method: "POST", headers: { "content-type": "application/json", ...(sessionId && { "mcp-session-id": sessionId }) },
      body: JSON.stringify({ jsonrpc: "2.0", method, id, ...(tool && { params: { name: tool } }) }), signal,
    })
    session.begin(undefined, servers, {}, signal)
    const initialized = await post("initialize", 0)
    const sessionId = initialized.headers.get("mcp-session-id")
    assert.ok(sessionId)
    await initialized.text()
    const unauthorized = await post("tools/call", 97, sessionId, "litellm_share_artifact")
    assert.deepEqual(await unauthorized.json(), { jsonrpc: "2.0", id: 97,
      result: { isError: true, content: [{
        type: "text", text: "Moyai tool error: artifact.unauthorized\nLiteLLM could not complete this MCP request (HTTP 401).",
      }] },
    })
    const lost = await post("tools/call", 96, sessionId, "litellm_share_artifact")
    assert.deepEqual([lost.status, await lost.json()], [404, { error: "Unknown MCP session." }])
    const recovered = await post("initialize", 95)
    assert.equal(recovered.status, 200)
    await recovered.text()
    const upstreamFailure = await post("tools/call", 98, sessionId, "litellm_share_artifact")
    assert.deepEqual(await upstreamFailure.json(), { jsonrpc: "2.0", id: 98,
      result: { isError: true, content: [{
        type: "text", text: "Moyai tool error: artifact.upstream_error\nLiteLLM could not complete this MCP request (HTTP 502).",
      }] },
    })
    // A publish that times out upstream is not retried and may have stored the artifact: say to check first.
    const publishTimeout = await post("tools/call", 94, sessionId, "litellm_publish_files")
    assert.deepEqual(await publishTimeout.json(), { jsonrpc: "2.0", id: 94,
      result: { isError: true, content: [{
        type: "text", text: "Moyai tool error: artifact.upstream_error\nLiteLLM could not complete this MCP request (HTTP 504). " +
          "The publish may or may not have completed, and it was not retried. " +
          "Check your artifacts with litellm_find_artifacts before publishing again, so you do not create a duplicate.",
      }] },
    })
    const missing = await post("tools/call", 99, undefined, "litellm_share_artifact")
    assert.equal(missing.status, 200)
    assert.deepEqual(await missing.json(), { jsonrpc: "2.0", id: 99,
      result: { isError: true, content: [{
        type: "text", text: "Moyai tool error: artifact.not_found_or_inaccessible\nLiteLLM could not complete this MCP request (HTTP 404).",
      }] },
    })
    if (reconnect) {
      await session.end()
      session.begin(undefined, servers, {}, signal)
    }
    expired = true
    for (const id of [1, 2]) {
      const result = await post("tools/call", id, sessionId)
      assert.equal(result.status, 200)
      assert.deepEqual(await result.json(), { jsonrpc: "2.0", id,
        result: { isError: true, content: [{ type: "text", text: message }] },
      })
    }
    const artifact = await post("tools/call", 3, sessionId, "litellm_publish_artifact")
    assert.deepEqual(await artifact.json(), { jsonrpc: "2.0", id: 3,
      result: { isError: true, content: [{ type: "text", text: "Moyai tool error: artifact." + code + "\n" + message }] },
    })
    // A denial only a person can clear is a plain outcome for share_artifact,
    // so the agent relays the next step instead of retrying.
    const share = await post("tools/call", 4, sessionId, "litellm_share_artifact")
    const shareOutcome = await share.json() as { result: { isError: boolean; content: [{ type: string; text: string }] } }
    assert.equal(shareOutcome.result.isError, false)
    assert.match(shareOutcome.result.content[0].text, new RegExp(`^\\[${code}\\] The artifact was not shared\\.`))
    assert.ok(shareOutcome.result.content[0].text.includes(message))
    assert.match(shareOutcome.result.content[0].text, /Do not retry/)
    assert.equal(rejected, 1)
  })
}

it("binds script requests to the active turn and keeps them off the harness and MCP routes", async t => {
  const calls: Array<[string | undefined, string | undefined]> = []
  const upstream = createServer((req, reply) => {
    calls.push([req.url, req.headers.authorization])
    reply.end("{}")
  })
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve))
  t.after(() => { upstream.closeAllConnections(); upstream.close() })
  const port = (upstream.address() as { port: number }).port
  const relay = new AcpRelay()
  t.after(() => relay.close())
  const base = await relay.listen()
  const session = relay.open(base)
  const gateway = { url: `http://127.0.0.1:${port}/api/internal/gateway/v1`, headers: { authorization: "Bearer pinned" } }
  const call = async (path = "models", key = session.scriptKey) => {
    const response = await fetch(`${base}/v1/${path}`, { headers: { authorization: `Bearer ${key}` } })
    await response.body?.cancel()
    return response.status
  }
  const start = (scriptToken?: string) => session.begin({ ...gateway, scriptToken }, [], {}, AbortSignal.timeout(5000))
  assert.equal(await call(), 403)
  start("first")
  assert.equal(await call("models", "pinned"), 401)
  assert.equal(await call(), 200)
  assert.equal(await call("videos/video_1/content?variant=thumbnail"), 200)
  // The script credential never leaves the script relay, even through dot segments.
  await call("../../v1/responses")
  await call("%2e%2e/%2e%2e/v1/responses")
  await session.end()
  assert.equal(await call(), 403)
  start()
  assert.equal(await call(), 403)
  await session.end()
  start("second")
  assert.equal(await call(), 200)
  await session.close()
  assert.equal(await call(), 401)
  assert.deepEqual(calls, [
    ["/api/internal/gateway/scripts/v1/models", "Bearer first"],
    ["/api/internal/gateway/scripts/v1/videos/video_1/content?variant=thumbnail", "Bearer first"],
    ["/api/internal/gateway/scripts/v1/responses", "Bearer first"],
    ["/api/internal/gateway/scripts/v1/responses", "Bearer first"],
    ["/api/internal/gateway/scripts/v1/models", "Bearer second"],
  ])
})

for (const status of [401, 403]) {
  it(`answers model retries itself after a permanent HTTP ${status} denial`, async t => {
    let upstreamCalls = 0
    const upstream = createServer((request, reply) => {
      upstreamCalls++
      if (request.method === "GET") {
        reply.writeHead(200, { "content-type": "application/json" })
        reply.end(JSON.stringify({ data: [{ id: "m" }] }))
        return
      }
      reply.writeHead(status, { "content-type": "application/json" })
      reply.end(JSON.stringify({ error: {
        type: "auth_error",
        message: "User: arn:aws:sts::1:assumed-role/gw is not authorized to perform: bedrock:InvokeModel",
      } }))
    })
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve))
    t.after(() => { upstream.closeAllConnections(); upstream.close() })
    const gateway = { url: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/v1`, headers: {} }
    const relay = new AcpRelay()
    t.after(() => relay.close())
    const session = relay.open(await relay.listen())
    session.begin(gateway, [], {}, AbortSignal.timeout(3000))
    const post = (path: string) => fetch(session.gatewayUrl + "/" + path, {
      method: "POST", headers: { "content-type": "application/json" }, body: '{"model":"m"}',
      signal: AbortSignal.timeout(3000),
    })
    // The first denial reaches the harness unchanged and is captured for the turn error.
    const first = await post("chat/completions")
    assert.equal(first.status, status)
    await first.body?.cancel()
    assert.equal(session.lastGatewayError()?.status, status)
    assert.match(session.lastGatewayError()?.message ?? "", /bedrock:InvokeModel/)
    // Retries of any model route in the same turn fail fast without reaching the provider.
    const retry = await post("chat/completions")
    assert.equal(retry.status, 400)
    const retryBody = await retry.json() as { error: { type: string; message: string } }
    assert.equal(retryBody.error.type, "model_permission_denied")
    assert.match(retryBody.error.message, new RegExp(`HTTP ${status}`))
    const anthropic = await post("messages")
    assert.equal(anthropic.status, 400)
    const anthropicBody = await anthropic.json() as { type: string; error: { type: string } }
    assert.equal(anthropicBody.type, "error")
    assert.equal(anthropicBody.error.type, "model_permission_denied")
    assert.equal(upstreamCalls, 1)
    // A later catalog read passes through and does not erase the turn's failure cause.
    const catalog = await fetch(session.gatewayUrl + "/models", { signal: AbortSignal.timeout(3000) })
    assert.equal(catalog.status, 200)
    await catalog.body?.cancel()
    assert.equal(session.lastGatewayError()?.status, status)
    assert.equal((await post("chat/completions")).status, 400)
    assert.equal(upstreamCalls, 2)
    // A new turn starts clean: a changed grant deserves a fresh attempt.
    session.end()
    session.begin(gateway, [], {}, AbortSignal.timeout(3000))
    const nextTurn = await post("chat/completions")
    assert.equal(nextTurn.status, status)
    await nextTurn.body?.cancel()
    assert.equal(upstreamCalls, 3)
  })
}

it("does not block model calls after a denied catalog read", async t => {
  let upstreamCalls = 0
  const upstream = createServer((request, reply) => {
    upstreamCalls++
    if (request.method === "GET") {
      reply.writeHead(403, { "content-type": "application/json" })
      reply.end(JSON.stringify({ error: { message: "catalog access denied" } }))
      return
    }
    reply.writeHead(200, { "content-type": "application/json" })
    reply.end(JSON.stringify({ ok: true }))
  })
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve))
  t.after(() => { upstream.closeAllConnections(); upstream.close() })
  const relay = new AcpRelay()
  t.after(() => relay.close())
  const session = relay.open(await relay.listen())
  session.begin({ url: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/v1`, headers: {} }, [], {}, AbortSignal.timeout(3000))
  const catalog = await fetch(session.gatewayUrl + "/models", { signal: AbortSignal.timeout(3000) })
  assert.equal(catalog.status, 403)
  await catalog.body?.cancel()
  const completion = await fetch(session.gatewayUrl + "/chat/completions", {
    method: "POST", headers: { "content-type": "application/json" }, body: '{"model":"m"}',
    signal: AbortSignal.timeout(3000),
  })
  assert.equal(completion.status, 200)
  await completion.body?.cancel()
  assert.equal(upstreamCalls, 2)
})

it("blocks subsequent model calls after the harness disconnects during an HTTP 401 body", { timeout: 6000 }, async t => {
  let upstreamCalls = 0
  let resolveClosed!: () => void
  const closed = new Promise<void>(resolve => { resolveClosed = resolve })
  const upstream = createServer((_request, reply) => {
    upstreamCalls++
    if (upstreamCalls > 1) {
      reply.end("{}")
      return
    }
    reply.once("close", resolveClosed)
    reply.writeHead(401, { "content-type": "application/json" })
    reply.write('{"error":')
  })
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve))
  t.after(() => { upstream.closeAllConnections(); upstream.close() })
  const relay = new AcpRelay()
  t.after(() => relay.close())
  const session = relay.open(await relay.listen())
  session.begin({ url: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/v1`, headers: {} }, [], {}, AbortSignal.timeout(5000))
  const post = (signal: AbortSignal) => fetch(session.gatewayUrl + "/messages", {
    method: "POST", headers: { "content-type": "application/json" }, body: '{"model":"m"}', signal,
  })
  const disconnect = new AbortController()
  const first = await post(AbortSignal.any([disconnect.signal, AbortSignal.timeout(3000)]))
  assert.equal(first.status, 401)
  disconnect.abort()
  await closed

  const retry = await post(AbortSignal.timeout(3000))
  assert.equal(retry.status, 400)
  const body = await retry.json() as { error: { type: string } }
  assert.equal(body.error.type, "model_permission_denied")
  assert.equal(session.lastGatewayError()?.status, 401)
  assert.equal(upstreamCalls, 1)
})

for (const [variant, error] of [
  ["structured", { type: "all_deployments_in_cooldown", message: "No healthy deployment" }],
  ["message", { type: "rate_limit_error", message: "No deployments available for selected model. All deployments for selected model are in cooldown." }],
] as const) {
  it(`stops model calls for the turn after a ${variant} LiteLLM cooldown 429`, async t => {
    let upstreamCalls = 0
    const upstream = createServer((_request, reply) => {
      upstreamCalls++
      reply.writeHead(429, { "content-type": "application/json" })
      reply.end(JSON.stringify({ type: "error", error }))
    })
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve))
    t.after(() => { upstream.closeAllConnections(); upstream.close() })
    const relay = new AcpRelay()
    t.after(() => relay.close())
    const session = relay.open(await relay.listen())
    const gateway = { url: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/v1`, headers: {} }
    const post = () => fetch(session.gatewayUrl + "/messages", {
      method: "POST", headers: { "content-type": "application/json" }, body: '{"model":"m"}',
      signal: AbortSignal.timeout(3000),
    })
    session.begin(gateway, [], {}, AbortSignal.timeout(3000))
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await post()
      assert.equal(response.status, 400)
      const body = await response.json() as { type: string; error: { type: string; message: string } }
      assert.equal(body.type, "error")
      assert.equal(body.error.type, "all_deployments_in_cooldown")
      assert.match(body.error.message, /All deployments for selected model are in cooldown \(HTTP 429\)/)
      assert.equal(upstreamCalls, 1)
    }
    assert.equal(session.lastGatewayError()?.status, 429)
    assert.equal(session.lastGatewayError()?.message, error.message)

    session.end()
    session.begin(gateway, [], {}, AbortSignal.timeout(3000))
    assert.equal(session.lastGatewayError(), undefined)
    const fresh = await post()
    assert.equal(fresh.status, 400)
    await fresh.text()
    assert.equal(upstreamCalls, 2)
  })
}

it("latches a cooldown 429 when the upstream body read fails after the cooldown message", async t => {
  const relay = new AcpRelay()
  t.after(() => relay.close())
  const session = relay.open(await relay.listen())
  const upstream = "http://upstream.invalid/v1"
  const originalFetch = globalThis.fetch
  let upstreamCalls = 0
  t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) !== upstream + "/messages") return originalFetch(input, init)
    upstreamCalls++
    const response = new Response(null, { status: 429 })
    t.mock.method(response, "clone", () => {
      let sentPrefix = false
      return new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sentPrefix) throw new Error("Upstream connection closed")
          sentPrefix = true
          controller.enqueue(new TextEncoder().encode('{"error":{"message":"All deployments for selected model are in cooldown'))
        },
      }, { highWaterMark: 0 }), { status: 429 })
    })
    return Promise.resolve(response)
  })
  session.begin({ url: upstream, headers: {} }, [], {}, AbortSignal.timeout(3000))
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await fetch(session.gatewayUrl + "/messages", {
      method: "POST", headers: { "content-type": "application/json" }, body: '{"model":"m"}',
      signal: AbortSignal.timeout(3000),
    })
    assert.equal(response.status, 400)
    const body = await response.json() as { error: { type: string } }
    assert.equal(body.error.type, "all_deployments_in_cooldown")
  }
  assert.equal(upstreamCalls, 1)
})

it("passes through ordinary quota 429s without blocking retries", async t => {
  let upstreamCalls = 0
  const quotaError = JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "Quota exceeded. " + "x".repeat(20_000) } })
  const upstream = createServer((_request, reply) => {
    upstreamCalls++
    reply.writeHead(429, { "content-type": "application/json", "retry-after": "3" })
    reply.end(upstreamCalls === 1 ? quotaError : undefined)
  })
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve))
  t.after(() => { upstream.closeAllConnections(); upstream.close() })
  const relay = new AcpRelay()
  t.after(() => relay.close())
  const session = relay.open(await relay.listen())
  session.begin({ url: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/v1`, headers: {} }, [], {}, AbortSignal.timeout(3000))
  for (const [index, body] of [quotaError, ""].entries()) {
    const response = await fetch(session.gatewayUrl + "/messages", {
      method: "POST", headers: { "content-type": "application/json" }, body: '{"model":"m"}',
      signal: AbortSignal.timeout(3000),
    })
    assert.equal(response.status, 429)
    assert.equal(response.headers.get("retry-after"), "3")
    assert.equal(await response.text(), body)
    assert.equal(upstreamCalls, index + 1)
  }
})

it("keeps retrying model requests after a transient HTTP 503", async t => {
  let upstreamCalls = 0
  const upstream = createServer((_request, reply) => {
    upstreamCalls++
    reply.writeHead(503, { "content-type": "application/json" })
    reply.end(JSON.stringify({ error: { message: "upstream unavailable" } }))
  })
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve))
  t.after(() => { upstream.closeAllConnections(); upstream.close() })
  const relay = new AcpRelay()
  t.after(() => relay.close())
  const session = relay.open(await relay.listen())
  session.begin({ url: `http://127.0.0.1:${(upstream.address() as { port: number }).port}/v1`, headers: {} }, [], {}, AbortSignal.timeout(3000))
  const post = () => fetch(session.gatewayUrl + "/chat/completions", {
    method: "POST", headers: { "content-type": "application/json" }, body: '{"model":"m"}',
    signal: AbortSignal.timeout(3000),
  })
  for (const expected of [1, 2]) {
    const response = await post()
    assert.equal(response.status, 503)
    await response.body?.cancel()
    assert.equal(upstreamCalls, expected)
  }
})

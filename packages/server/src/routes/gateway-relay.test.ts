import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer as createHttpServer } from "node:http"
import { Readable } from "node:stream"
import { after, before, describe, it, type TestContext } from "node:test"
import { SpanStatusCode, trace } from "@opentelemetry/api"
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node"
import { GATEWAY_REQUEST_BYTES } from "@moyai/shared"
import Fastify from "fastify"
import { AcpRelay } from "../../../runner/src/acp-relay.js"
import { loadConfig } from "../config.js"
import { GatewayCredentials } from "../credentials/gateway.js"
import { MemoryStore } from "../db/store.js"
import { AccountLogin } from "../auth/account-login.js"
import { Accounts } from "../auth/accounts.js"
import { createServer } from "../index.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { GatewayLogin } from "../gateway/login.js"
import { GatewaySettings } from "../gateway/settings.js"
import type { Store } from "../db/store.js"
import { clampMcpProtocolVersion, registerGatewayRelay } from "./gateway-relay.js"
import { observeAnthropicSse } from "./sse-timing.js"
import { USAGE_KEYS } from "../telemetry/usage.js"

const issuer = "https://sse-relay.example.test"
const publicUrl = "https://moyai-sse.example.test"
const callback = `${publicUrl}/auth/litellm/callback`

const config = {
  ...loadConfig({
    MOYAI_CHECKPOINT_STORAGE: "local",
    MOYAI_TEMPORAL_ENABLED: "false",
    MOYAI_AUTH_MODE: "litellm",
    MOYAI_PUBLIC_URL: publicUrl,
    LITELLM_API_URL: issuer,
    MOYAI_SESSION_SECRET: "<SESSION_SECRET>".repeat(3),
    LITELLM_API_KEY: "<API_KEY>",
  }),
  gatewayLoginRegistration: JSON.stringify({
    issuer, gateway: issuer, callback, authorize: `${issuer}/authorize`, client_id: "sse-client",
  }),
}

const token = {
  token_type: "DPoP", access_token: "sse-access", refresh_token: "sse-refresh", expires_in: 600,
  user_id: "sse-user-1", user_alias: "SSE Tester", user_role: "internal_user", team_id: "sse-team",
}

const delegated = (login: GatewayLogin, store: Store) =>
  new AccountLogin(config, store, { startPath: login.startPath, callbackPath: login.callbackPath, current: async () => login })

for (const serviceAccount of [true, false]) {
  it(`stops retrying a rejected configured MCP credential (${serviceAccount ? "service account" : "password fallback"})`, async t => {
    const options = { ...config, authMode: "accounts" as const, gatewayLoginRegistration: undefined,
      litellmApiUrl: serviceAccount ? undefined : issuer, litellmSeedBase: issuer }
    const store = new MemoryStore()
    const server = await createServer({ config: options, store })
    t.after(() => server.close())
    const settings = new GatewaySettings(options, store)
    const login = new AccountLogin(options, store, { startPath: "", callbackPath: "", current: async () => null }, settings)
    const gateway = new LiteLLMGateway(options, login, settings)
    const user = await new Accounts(options, store).setup({
      name: "MCP Tester", email: "tester@example.test", password: "<TEST_PASSWORD>",
    })
    const session = await server.orchestrator.createSession({ userId: user.id, teamId: user.teamId })
    const sandboxId = "credential-sandbox"
    await store.updateSession(session.id, { sandboxId })
    const run = await store.createRun({
      id: "credential-run", sessionId: session.id, operationKey: "credential", status: "running", prompt: "use a tool",
      initiatorUserId: user.id, initiatorSource: "web",
      harnessId: session.harnessId, modelId: session.modelId, sandboxId, writerEpoch: session.writerEpoch,
      traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
    })
    const access = await gateway.runnerAccess(user.id, run.id, "trace", true)
    assert.ok(access.gatewayMcpToken)
    const fetchActual = globalThis.fetch
    let calls = 0
    t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (String(input) !== issuer + "/mcp") return fetchActual(input, init)
      assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${options.litellmApiKey}`)
      if (++calls === 1) return Response.json({ detail: "Unauthorized" }, {
        status: 401, headers: { "www-authenticate": "Bearer" },
      })
      const message = "Authentication Error - Expired Key. Key Expiry time 2025-01-01 and current time 2025-01-02"
      return Response.json(serviceAccount ? { detail: message } : { error: { type: "expired_key", message } }, { status: 401 })
    })
    const serverUrl = await server.app.listen({ host: "127.0.0.1", port: 0 })
    const relay = new AcpRelay()
    t.after(() => relay.close())
    const relaySession = relay.open(await relay.listen())
    const servers = [{ type: "http" as const, name: "litellm", url: serverUrl + "/api/internal/gateway/mcp",
      headers: [{ name: "x-api-key", value: access.gatewayMcpToken }] }]
    const [local] = relaySession.localMcp(servers)
    assert.ok("url" in local)
    const signal = AbortSignal.timeout(3000)
    relaySession.begin(undefined, servers, {}, signal)
    const call = (id: number) => fetch(local.url, { method: "POST", signal, headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "example" } }) })
    const connector = await call(1)
    assert.equal(connector.status, 401)
    assert.deepEqual(await connector.json(), { error: "LiteLLM could not complete this MCP request." })
    for (const id of [2, 3]) {
      const response = await call(id)
      assert.equal(response.status, 200)
      assert.deepEqual(await response.json(), { jsonrpc: "2.0", id, result: { isError: true, content: [{
        type: "text", text: "LiteLLM rejected the configured MCP credential. Ask an administrator to update it before retrying.",
      }] } })
    }
    assert.equal(calls, 2)
    assert.ok((await store.getSetting(USAGE_KEYS.mcp))?.value.at, "the relay records MCP gateway use for telemetry")
  })
}

it("denies inline MCP for all service turns and applies the service model policy", async t => {
  const { store, orchestrator, close } = await createServer({ config })
  t.after(close)
  const login = new GatewayLogin(config, store)
  const relayLogin = delegated(login, store)
  const gateway = new LiteLLMGateway(config, relayLogin)
  const app = Fastify()
  t.after(() => app.close())
  registerGatewayRelay(app, relayLogin, store, gateway)
  const upstream = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url === `${issuer}/token`) return Response.json(token)
    assert.equal(new Headers(init.headers).get("authorization"), `Bearer ${config.litellmApiKey}`)
    if (url === `${issuer}/model/info`) {
      return Response.json({ data: [{ model_name: session.modelId, model_info: { max_output_tokens: 1024 } }] })
    }
    assert.ok([`${issuer}/v1/messages`, `${issuer}/v1/messages/count_tokens`].includes(url))
    return Response.json(JSON.parse(String(init.body)))
  })
  const { url, flow } = await login.begin()
  const cookie = await login.finish(flow, new URL(url).searchParams.get("state"), "code")
  const user = await login.identify(cookie)
  const session = await orchestrator.createSession({ userId: user.id, teamId: user.teamId })
  const sandboxId = "service-sandbox"
  await store.updateSession(session.id, { sandboxId })
  for (const initiatorSource of ["system", "slack", "automation"] as const) {
    const run = await store.createRun({
      id: initiatorSource, sessionId: session.id, operationKey: initiatorSource, status: "running", prompt: "Read",
      initiatorUserId: initiatorSource === "automation" ? session.userId : null, initiatorSource,
      harnessId: session.harnessId, modelId: session.modelId, sandboxId, writerEpoch: session.writerEpoch,
      traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
    })
    const access = await gateway.runnerAccess(null, run.id, "trace")
    const send = (payload: object, suffix = "") => app.inject({
      method: "POST", url: "/api/internal/gateway/v1/messages" + suffix,
      headers: { authorization: `Bearer ${access.gatewayApiKey}` }, payload,
    })
    const calls = upstream.mock.callCount()
    for (const inline of [
      { mcp_servers: [{ name: "files" }] },
      { tools: [{ type: "mcp" }] },
      { tools: [{ type: "mcp_toolset" }] },
    ]) {
      assert.equal((await send(inline)).statusCode, 403)
    }
    assert.equal(upstream.mock.callCount(), calls)
    const counted = await send({ max_tokens: 4096 }, "/count_tokens")
    assert.equal(counted.statusCode, 200, counted.body)
    assert.equal(counted.json().max_tokens, 4096)
    assert.equal(upstream.mock.callCount(), calls + 1)
    await gateway.modelPolicy(run.modelId, null)
    const generated = await send({ max_tokens: 4096 })
    assert.equal(generated.statusCode, 200, generated.body)
    assert.equal(generated.json().max_tokens, 1024)
  }
  assert.equal(upstream.mock.calls.filter(call => call.arguments[0] === `${issuer}/model/info`).length, 1)
})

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
  await new Accounts(config, store).recordSignIn(user)
  const session = await server.orchestrator.createSession({ userId: user.id, teamId: user.teamId })
  await store.updateSession(session.id, { sandboxId: "audio-sandbox" })
  const run = await store.createRun({
    id: "audio-run", sessionId: session.id, operationKey: "audio", status: "running", prompt: "transcribe",
    initiatorUserId: user.id, initiatorSource: "web",
    harnessId: session.harnessId, modelId: session.modelId, sandboxId: "audio-sandbox", writerEpoch: session.writerEpoch,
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

it("streams artifact uploads through the loopback and direct gateways without forwarding credentials", async t => {
  const path = "/public/artifact/upload"
  const rootPath = "/tenant/litellm"
  const internalPath = "/api/internal/gateway" + path
  const uploadId = "1".repeat(32)
  const query = `?upload_id=${uploadId}&label=A%20B`
  const boundary = "moyai-artifact-test"
  const contentType = `multipart/form-data; boundary=${boundary}`
  const prefix = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="image.png"\r\n\r\n`)
  const suffix = Buffer.concat([Buffer.from([0xff, 0x00, 0x8f]), Buffer.from(`\r\n--${boundary}--\r\n`)])
  const body = Buffer.concat([prefix, suffix])
  let upstreamStarted!: () => void
  const firstChunk = new Promise<void>(resolve => { upstreamStarted = resolve })
  const calls: Array<{ method?: string; url?: string; contentType?: string; body: Buffer; privateHeaders: unknown[] }> = []
  const upstream = createHttpServer(async (request, reply) => {
    const chunks: Buffer[] = []
    try {
      for await (const chunk of request) {
        chunks.push(chunk)
        upstreamStarted()
      }
    } catch (error) {
      if (request.aborted) return
      throw error
    }
    calls.push({
      method: request.method, url: request.url, contentType: request.headers["content-type"],
      body: Buffer.concat(chunks),
      privateHeaders: [request.headers.authorization, request.headers.cookie, request.headers["x-api-key"], request.headers.dpop],
    })
    if (request.url?.includes("disconnect")) {
      request.socket.destroy()
      return
    }
    const failed = request.url?.includes("expired")
    reply.writeHead(failed ? 404 : 201, { "content-type": "application/json", "set-cookie": "upstream=private" })
    reply.end(failed ? '{"detail":"Upload expired."}' : JSON.stringify({ upload_id: uploadId }))
  })
  upstream.listen(0, "127.0.0.1")
  await once(upstream, "listening")
  t.after(() => { upstream.closeAllConnections(); upstream.close() })
  const upstreamUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}` + rootPath
  const server = await createServer({ config: { ...config, litellmApiBase: upstreamUrl + "/v1",
    litellmApiUrl: upstreamUrl, gatewayLoginRegistration: undefined } })
  t.after(() => server.close())
  const serverUrl = await server.app.listen({ host: "127.0.0.1", port: 0 })
  const relay = new AcpRelay()
  t.after(() => relay.close())
  const session = relay.open(await relay.listen())
  const mcp = [{ type: "http" as const, name: "litellm", url: serverUrl + "/api/internal/gateway/mcp",
    headers: [{ name: "authorization", value: "Bearer <RUN_GRANT>" }] }]
  session.begin({ url: serverUrl + "/api/internal/gateway/v1", headers: { authorization: "Bearer <MODEL_GRANT>" } },
    mcp, {}, new AbortController().signal)
  const loopbackUrl = new URL(path, session.gatewayUrl).href
  const headers = {
    "content-type": contentType, authorization: "Bearer <CLIENT_GRANT>", cookie: "session=<COOKIE>",
    "x-api-key": "<API_KEY>", dpop: "<DPOP_PROOF>",
  }
  let sendRemaining!: () => void
  const remaining = new Promise<void>(resolve => { sendRemaining = resolve })
  t.after(sendRemaining)
  const signal = AbortSignal.timeout(5000)
  const pending = fetch(loopbackUrl + query, {
    method: "POST", headers, signal, duplex: "half",
    body: Readable.toWeb(Readable.from((async function* () { yield prefix; await remaining; yield suffix })())),
  } as RequestInit)
  await Promise.race([firstChunk, pending.then(() => assert.fail("Relay did not stream the upload"))])
  sendRemaining()
  const relayed = await pending
  assert.equal(relayed.status, 201)
  assert.equal(relayed.headers.get("set-cookie"), null)
  assert.equal(await relayed.text(), JSON.stringify({ upload_id: uploadId }))

  const direct = await fetch(serverUrl + path + query + "&expired=1", { method: "POST", headers, body, signal })
  assert.equal(direct.status, 404)
  assert.equal(direct.headers.get("set-cookie"), null)
  assert.equal(await direct.text(), '{"detail":"Upload expired."}')
  const prefixedUrls = [new URL(rootPath + path, session.gatewayUrl).href, serverUrl + rootPath + path]
  for (const url of prefixedUrls) {
    const prefixed = await fetch(url + query, { method: "POST", headers, body, signal })
    assert.equal(prefixed.status, 201)
    assert.equal(await prefixed.text(), JSON.stringify({ upload_id: uploadId }))
  }
  const failed = await fetch(loopbackUrl + query + "&disconnect=1", { method: "POST", headers, body, signal })
  assert.equal(failed.status, 502)
  assert.deepEqual(await failed.json(), { error: "LiteLLM could not complete the artifact upload." })

  for (const url of [loopbackUrl, serverUrl + path, serverUrl + internalPath, ...prefixedUrls]) {
    assert.equal((await fetch(url + query, { method: "GET", signal })).status, 405)
    const invalidPath = await fetch(url + "/extra" + query, { method: "POST", headers, body, signal })
    assert.equal(invalidPath.status, 404)
    const invalidId = await fetch(url + "?upload_id=invalid", { method: "POST", headers, body, signal })
    assert.equal(invalidId.status, 400)
  }
  for (const baseUrl of [new URL(loopbackUrl).origin, serverUrl]) {
    const invalidPrefix = await fetch(baseUrl + "/other" + path + query, { method: "POST", headers, body, signal })
    assert.equal(invalidPrefix.status, 404)
  }
  const oversized = Buffer.alloc(GATEWAY_REQUEST_BYTES + 1)
  const declared = await fetch(serverUrl + path + query, { method: "POST", headers, body: oversized, signal })
  assert.equal(declared.status, 413)
  assert.deepEqual(await declared.json(), { error: "Artifact upload is too large." })
  const chunked = await fetch(loopbackUrl + query, {
    method: "POST", headers, signal, duplex: "half",
    body: Readable.toWeb(Readable.from((function* () {
      for (let i = 0; i < oversized.length; i += 64 * 1024) yield oversized.subarray(i, i + 64 * 1024)
    })())),
  } as RequestInit)
  assert.equal(chunked.status, 413)
  assert.deepEqual(await chunked.json(), { error: "Artifact upload is too large." })
  await session.end()
  assert.equal((await fetch(loopbackUrl + query, { method: "POST", headers, body, signal })).status, 404)
  assert.deepEqual(calls, [query, query + "&expired=1", query, query, query + "&disconnect=1"].map(search => ({
    method: "POST", url: rootPath + path + search, contentType, body, privateHeaders: Array(4).fill(undefined),
  })))
})

it("serves repeated stateless tools/list discovery from a short cache with the caller's request id", async t => {
  const server = await createServer({ config })
  t.after(() => server.close())
  const { store } = server
  const login = new GatewayLogin(config, store)
  const relayLogin = delegated(login, store)
  const gateway = new LiteLLMGateway(config, relayLogin)
  const app = Fastify()
  t.after(() => app.close())
  registerGatewayRelay(app, relayLogin, store, gateway)
  const upstream: Array<{ method: string; session: string | null }> = []
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url === `${issuer}/token`) return Response.json(token)
    if (url === `${issuer}/model/info`) return Response.json({ data: [] })
    assert.equal(url, `${issuer}/mcp`)
    const body = JSON.parse(String(init?.body)) as { id: number; method: string }
    upstream.push({ method: body.method, session: new Headers(init?.headers).get("mcp-session-id") })
    if (body.method === "tools/call") return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [] } })
    if (body.method === "initialize") return Response.json({ jsonrpc: "2.0", id: body.id, result: {} },
      { headers: { "mcp-session-id": "native-7" } })
    return Response.json({ jsonrpc: "2.0", id: body.id, result: {
      tools: [{ name: "docs_search", description: "Search", inputSchema: { type: "object" } }],
    } })
  })
  const { url, flow } = await login.begin()
  const cookie = await login.finish(flow, new URL(url).searchParams.get("state"), "code")
  const user = await login.identify(cookie)
  const session = await server.orchestrator.createSession({ userId: user.id })
  await store.updateSession(session.id, { sandboxId: "mcp-cache-sandbox" })
  const run = await store.createRun({
    id: "mcp-cache-run", sessionId: session.id, operationKey: "mcp-cache-op", status: "running", prompt: "list tools",
    initiatorUserId: user.id, initiatorSource: "web",
    harnessId: session.harnessId, modelId: session.modelId, sandboxId: "mcp-cache-sandbox", writerEpoch: session.writerEpoch,
    traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
  })
  const access = await gateway.runnerAccess(user.id, run.id, "mcp-cache-trace", true)
  let now = Date.now()
  t.mock.method(Date, "now", () => now)
  const send = (payload: object, headers: Record<string, string> = {}) => app.inject({
    method: "POST", url: "/api/internal/gateway/mcp",
    headers: { authorization: `Bearer ${access.gatewayMcpToken}`, ...headers }, payload,
  })
  const listed = () => upstream.filter(request => request.method === "tools/list").length
  const tools = [{ name: "docs_search", description: "Search", inputSchema: { type: "object" } }]

  const first = await send({ jsonrpc: "2.0", id: 7, method: "tools/list" })
  assert.equal(first.statusCode, 200, first.body)
  assert.deepEqual(first.json(), { jsonrpc: "2.0", id: 7, result: { tools } })
  assert.equal(listed(), 1)

  const second = await send({ jsonrpc: "2.0", id: 8, method: "tools/list" })
  assert.equal(second.statusCode, 200, second.body)
  assert.deepEqual(second.json(), { jsonrpc: "2.0", id: 8, result: { tools } })
  assert.equal(listed(), 1, "fresh stateless discovery must be served from the cache with the new request id")
  assert.equal(second.headers["mcp-session-id"], undefined, "a cached reply must never carry an MCP session id")

  const initialized = await send({ jsonrpc: "2.0", id: 13, method: "initialize" })
  const sealedSession = initialized.headers["mcp-session-id"]
  assert.ok(sealedSession && sealedSession !== "native-7", "the relay must seal the upstream MCP session id")
  const scoped = await send({ jsonrpc: "2.0", id: 9, method: "tools/list" }, { "mcp-session-id": String(sealedSession) })
  assert.equal(scoped.statusCode, 200, scoped.body)
  assert.equal(listed(), 2, "a session-scoped tools/list must always reach the gateway")
  assert.equal(upstream.at(-1)?.session, "native-7")

  for (const id of [10, 11]) {
    const call = await send({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "docs_search", arguments: {} } })
    assert.equal(call.statusCode, 200, call.body)
  }
  assert.equal(upstream.filter(request => request.method === "tools/call").length, 2, "tool execution is never cached")

  now += 60_001
  const expired = await send({ jsonrpc: "2.0", id: 12, method: "tools/list" })
  assert.equal(expired.statusCode, 200, expired.body)
  assert.deepEqual(expired.json(), { jsonrpc: "2.0", id: 12, result: { tools } })
  assert.equal(listed(), 3, "an expired discovery entry must be refreshed upstream")
})

// Shared setup for the MCP relay tests below: an authorized user, a running
// run, and a sender bound to its MCP credential. The global fetch mock must be
// installed before calling this, because the sign-in exchanges a token.
async function mcpRelay(t: TestContext) {
  const server = await createServer({ config })
  t.after(() => server.close())
  const { store } = server
  const login = new GatewayLogin(config, store)
  const relayLogin = delegated(login, store)
  const gateway = new LiteLLMGateway(config, relayLogin)
  const app = Fastify()
  t.after(() => app.close())
  registerGatewayRelay(app, relayLogin, store, gateway)
  const begun = await login.begin()
  const cookie = await login.finish(begun.flow, new URL(begun.url).searchParams.get("state"), "code")
  const user = await login.identify(cookie)
  const caller = async (runId: string) => {
    const session = await server.orchestrator.createSession({ userId: user.id })
    await store.updateSession(session.id, { sandboxId: "mcp-shared-sandbox" })
    const run = await store.createRun({
      id: runId, sessionId: session.id, operationKey: "mcp-shared-op", status: "running", prompt: "list tools",
      initiatorUserId: user.id, initiatorSource: "web",
      harnessId: session.harnessId, modelId: session.modelId, sandboxId: "mcp-shared-sandbox", writerEpoch: session.writerEpoch,
      traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
    })
    const access = await gateway.runnerAccess(user.id, run.id, "mcp-shared-trace", true)
    return (payload: object, headers: Record<string, string> = {}) => app.inject({
      method: "POST", url: "/api/internal/gateway/mcp",
      headers: { authorization: `Bearer ${access.gatewayMcpToken}`, ...headers }, payload,
    })
  }
  const runId = "mcp-shared-run"
  return { send: await caller(runId), runId, caller, login, relayLogin, store, user }
}

it("lowers only newer date-based MCP protocol versions to the supported revision", () => {
  assert.equal(clampMcpProtocolVersion("2026-07-28"), "2025-11-25")
  assert.equal(clampMcpProtocolVersion("2025-11-25"), "2025-11-25")
  assert.equal(clampMcpProtocolVersion("2025-06-18"), "2025-06-18")
  assert.equal(clampMcpProtocolVersion("draft"), "draft")
})

it("clamps the forwarded MCP protocol version and keys discovery by the effective version", async t => {
  const tools = [{ name: "docs_search", description: "Search", inputSchema: { type: "object" } }]
  const protocols: Array<string | null> = []
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url === `${issuer}/token`) return Response.json(token)
    if (url === `${issuer}/model/info`) return Response.json({ data: [] })
    assert.equal(url, `${issuer}/mcp`)
    const body = JSON.parse(String(init?.body)) as { id: number; method: string }
    assert.equal(body.method, "tools/list")
    protocols.push(new Headers(init?.headers).get("mcp-protocol-version"))
    return Response.json({ jsonrpc: "2.0", id: body.id, result: { tools } })
  })
  const { send } = await mcpRelay(t)
  const newer = await send({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { "mcp-protocol-version": "2026-07-28" })
  assert.equal(newer.statusCode, 200, newer.body)
  assert.deepEqual(newer.json(), { jsonrpc: "2.0", id: 1, result: { tools } })
  assert.deepEqual(protocols, ["2025-11-25"], "a newer date version must be clamped before forwarding")
  const alsoNewer = await send({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { "mcp-protocol-version": "2026-12-01" })
  assert.equal(alsoNewer.statusCode, 200, alsoNewer.body)
  assert.deepEqual(alsoNewer.json(), { jsonrpc: "2.0", id: 2, result: { tools } })
  assert.equal(protocols.length, 1, "versions clamping to the same effective version share one cache entry")
  const older = await send({ jsonrpc: "2.0", id: 3, method: "tools/list" }, { "mcp-protocol-version": "2025-06-18" })
  assert.equal(older.statusCode, 200, older.body)
  assert.deepEqual(protocols, ["2025-11-25", "2025-06-18"], "an older version is preserved and keyed separately")
})

it("keeps paginated discovery and MCP sessions independent across runs", async t => {
  const tools = [{ name: "docs_search", description: "Search", inputSchema: { type: "object" } }]
  const discovered: number[] = []
  let markStarted!: () => void
  let finishFirst!: () => void
  const started = new Promise<void>(resolve => { markStarted = resolve })
  const release = new Promise<void>(resolve => { finishFirst = resolve })
  t.after(finishFirst)
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url === `${issuer}/token`) return Response.json(token)
    if (url === `${issuer}/model/info`) return Response.json({ data: [] })
    assert.equal(url, `${issuer}/mcp`)
    const body = JSON.parse(String(init?.body)) as { id: number; method: string; params?: { cursor: string } }
    assert.equal(body.method, "tools/list")
    discovered.push(body.id)
    if (body.id === 21) {
      markStarted()
      await release
    }
    if (body.id === 25) return Response.json({ error: { message: "upstream exploded" } }, { status: 500 })
    if (body.params?.cursor) {
      assert.equal(new Headers(init?.headers).get("mcp-session-id"), "session-22")
      assert.equal(body.params.cursor, "next-22")
      return Response.json({ jsonrpc: "2.0", id: body.id, result: { tools } })
    }
    const result = { tools, ...(body.id === 24 ? {} : { nextCursor: `next-${body.id}` }) }
    return Response.json({ jsonrpc: "2.0", id: body.id, result }, {
      headers: body.id === 23 ? {} : { "mcp-session-id": `session-${body.id}` },
    })
  })
  const { send, runId, caller, relayLogin } = await mcpRelay(t)
  const otherRun = "other-mcp-run"
  const other = await caller(otherRun)
  const first = send({ jsonrpc: "2.0", id: 21, method: "tools/list" })
  await started
  const second = other({ jsonrpc: "2.0", id: 22, method: "tools/list" })
  await new Promise(resolve => setTimeout(resolve, 100))
  finishFirst()
  const [firstReply, secondReply] = await Promise.all([first, second])
  assert.equal(firstReply.statusCode, 200, firstReply.body)
  assert.deepEqual(firstReply.json(), { jsonrpc: "2.0", id: 21, result: { tools, nextCursor: "next-21" } })
  assert.equal(secondReply.statusCode, 200, secondReply.body)
  assert.deepEqual(secondReply.json(), { jsonrpc: "2.0", id: 22, result: { tools, nextCursor: "next-22" } })
  const firstHandle = String(firstReply.headers["mcp-session-id"])
  const secondHandle = String(secondReply.headers["mcp-session-id"])
  assert.deepEqual(relayLogin.open(`mcp-session:${runId}`, firstHandle), { id: "session-21" })
  assert.deepEqual(relayLogin.open(`mcp-session:${otherRun}`, secondHandle), { id: "session-22" })
  assert.equal((await other({ jsonrpc: "2.0", id: 26, method: "tools/list" }, { "mcp-session-id": firstHandle })).statusCode, 404)
  const page = await other({ jsonrpc: "2.0", id: 27, method: "tools/list", params: { cursor: "next-22" } },
    { "mcp-session-id": secondHandle })
  assert.deepEqual(page.json(), { jsonrpc: "2.0", id: 27, result: { tools } })

  const paginated = await send({ jsonrpc: "2.0", id: 23, method: "tools/list" })
  assert.equal(paginated.json().result.nextCursor, "next-23")
  assert.equal(paginated.headers["mcp-session-id"], undefined)
  const sessionOnly = await send({ jsonrpc: "2.0", id: 24, method: "tools/list" })
  assert.deepEqual(sessionOnly.json(), { jsonrpc: "2.0", id: 24, result: { tools } })
  assert.ok(sessionOnly.headers["mcp-session-id"])
  const failed = await send({ jsonrpc: "2.0", id: 25, method: "tools/list" })
  assert.equal(failed.statusCode, 500, failed.body)
  assert.deepEqual(failed.json(), { error: "LiteLLM could not complete this MCP request." })
  assert.equal((await send({ jsonrpc: "2.0", id: 28, method: "tools/list" })).statusCode, 200)
  assert.deepEqual(discovered, [21, 22, 27, 23, 24, 25, 28])
})

it("does not replay tools/list for a revoked or changed gateway login grant", async t => {
  const tools = [{ name: "docs_search", description: "Search", inputSchema: { type: "object" } }]
  let calls = 0
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url === `${issuer}/token`) return Response.json(token)
    if (url === `${issuer}/model/info`) return Response.json({ data: [] })
    assert.equal(url, `${issuer}/mcp`)
    calls++
    const { id } = JSON.parse(String(init?.body)) as { id: number }
    return Response.json({ jsonrpc: "2.0", id, result: { tools } })
  })
  const { send, runId, store, login, user } = await mcpRelay(t)
  const list = (id: number) => send({ jsonrpc: "2.0", id, method: "tools/list" })
  assert.equal((await list(1)).statusCode, 200)
  assert.equal((await list(2)).statusCode, 200)
  assert.equal(calls, 1)

  const purpose = `grant:${user.id}`
  const grant = login.open<object>(purpose, await store.getGatewayGrant(user.id))
  assert.ok(grant)
  const parked = login.seal(purpose, { ...grant, awaitingSignIn: true })
  const rotated = login.seal(purpose, { ...grant, revision: "rotated" })
  for (const replacement of [parked, rotated, null]) {
    await store.updateGatewayGrant(user.id, async () => replacement)
    const refused = await list(3)
    assert.equal(refused.statusCode, 401, refused.body)
    assert.equal((await store.getRun(runId))?.status, "running")
  }
  assert.equal(calls, 1, "credential rechecks do not contact the upstream gateway")
})

it("closes an upstream MCP session when discovery cannot deliver a tool list", async t => {
  const closed: Array<string | null> = []
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url === `${issuer}/token`) return Response.json(token)
    if (url === `${issuer}/model/info`) return Response.json({ data: [] })
    assert.equal(url, `${issuer}/mcp`)
    if (init?.method === "DELETE") {
      closed.push(new Headers(init.headers).get("mcp-session-id"))
      return new Response(null, { status: 204 })
    }
    return Response.json({}, { headers: { "mcp-session-id": "undeliverable-session" } })
  })
  const { send } = await mcpRelay(t)
  const response = await send({ jsonrpc: "2.0", id: 1, method: "tools/list" })
  assert.equal(response.statusCode, 500)
  assert.equal(response.headers["mcp-session-id"], undefined)
  assert.deepEqual(closed, ["undeliverable-session"])
})

it("streams native Gemini only for the active Antigravity run and forces the run model", async t => {
  const server = await createServer({ config })
  t.after(() => server.close())
  const { app, store } = server
  const login = new GatewayLogin(config, store)
  const gateway = new LiteLLMGateway(config, delegated(login, store))
  const body = { contents: [{ role: "user", parts: [{ text: "ping" }] }] }
  const sse = "data: {\"candidates\":[]}\n\n"
  const calls: string[] = []
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url === `${issuer}/token`) return Response.json(token)
    if (url === `${issuer}/model/info`) return Response.json({ data: [] })
    calls.push(url)
    assert.deepEqual(JSON.parse(String(init?.body)), body)
    assert.equal(new Headers(init?.headers).has("x-goog-api-key"), false)
    return new Response(sse, { headers: { "content-type": "text/event-stream" } })
  })
  const { url, flow } = await login.begin()
  const cookie = await login.finish(flow, new URL(url).searchParams.get("state"), "code")
  const user = await login.identify(cookie)
  const session = await server.orchestrator.createSession({ userId: user.id })
  Object.assign(session, await store.updateSession(session.id, { sandboxId: "test-sandbox" }))
  const run = await store.createRun({
    initiatorUserId: user.id, initiatorSource: "web",
    id: "gemini-run", sessionId: session.id, operationKey: "gemini-op", status: "running", prompt: "stream",
    harnessId: "antigravity", modelId: "gemini-4-neon", sandboxId: session.sandboxId, writerEpoch: session.writerEpoch,
    traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
  })
  const access = await gateway.runnerAccess(user.id, run.id, "gemini-traceparent")
  const path = "/api/internal/gateway/v1beta/models/other-model:"
  const inject = (operation: string, grant?: string) => app.inject({
    method: "POST", url: path + operation, payload: { ...body, model: "overridden", api_base: "https://other.example.test" },
    headers: grant ? { authorization: `Bearer ${grant}`, "x-goog-api-key": "untrusted" } : {},
  })
  const response = await inject("streamGenerateContent?alt=sse", access.gatewayApiKey)
  assert.equal(response.statusCode, 200, response.body)
  assert.equal(response.body, sse)
  assert.match(String(response.headers["content-type"]), /text\/event-stream/)
  assert.equal((await inject("streamGenerateContent?alt=sse")).statusCode, 401)
  assert.equal((await inject("delete", access.gatewayApiKey)).statusCode, 404)
  await store.updateRun(run.id, { harnessId: "claude-code" })
  assert.equal((await inject("streamGenerateContent?alt=sse", access.gatewayApiKey)).statusCode, 403)
  await store.updateRun(run.id, { status: "completed" })
  assert.equal((await inject("streamGenerateContent?alt=sse", access.gatewayApiKey)).statusCode, 403)
  assert.deepEqual(calls, [`${issuer}/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse`])
})

describe("gateway-relay tracing", () => {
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

  it("records only the forwarded effort enum and its source on model spans", async t => {
    const server = await createServer({ config })
    t.after(() => server.close())
    const { store } = server
    const login = new GatewayLogin(config, store)
    const relayLogin = delegated(login, store)
    const gateway = new LiteLLMGateway(config, relayLogin)
    const app = Fastify()
    t.after(() => app.close())
    registerGatewayRelay(app, relayLogin, store, gateway)
    let modelId: string
    let forwarded: Record<string, unknown> = {}
    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
      if (url === `${issuer}/token`) return Response.json(token)
      if (url === `${issuer}/model/info`) {
        return Response.json({ data: [{ model_name: modelId, model_info: {
          mode: "chat", supports_reasoning: true, supports_adaptive_thinking: true,
        } }] })
      }
      assert.ok(url.startsWith(`${issuer}/v1/`))
      forwarded = JSON.parse(String(init?.body))
      return Response.json({})
    })
    const { url, flow } = await login.begin()
    const cookie = await login.finish(flow, new URL(url).searchParams.get("state"), "code")
    const user = await login.identify(cookie)
    const session = await server.orchestrator.createSession({ userId: user.id })
    modelId = session.modelId
    const sandboxId = "effort-sandbox"
    await store.updateSession(session.id, { sandboxId })
    const run = await store.createRun({
      id: "effort-run", sessionId: session.id, operationKey: "effort-op", status: "running", prompt: "s",
      initiatorUserId: user.id, initiatorSource: "web",
      harnessId: session.harnessId, modelId, sandboxId, writerEpoch: session.writerEpoch,
      traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
    })
    const access = await gateway.runnerAccess(user.id, run.id, "effort-trace")
    const ref = relayLogin.open<{ revision: string }>("run", access.gatewayApiKey)
    assert.ok(ref)
    await gateway.modelPolicy(modelId, user.id, ref.revision)
    // A setting saved after admission must not change later calls in this run.
    await store.updateSession(session.id, { reasoningEffort: "max" })
    const invalidEffort = "not-an-effort"
    const cases = [
      { path: "messages", input: {}, output: { output_config: { effort: "medium" } }, effort: "medium", source: "policy_default" },
      { path: "messages", input: { thinking: { type: "adaptive" }, output_config: {} },
        output: { output_config: { effort: "medium" } }, effort: "medium", source: "policy_default" },
      { path: "messages", input: { output_config: { effort: "medium" } },
        output: { output_config: { effort: "medium" } }, effort: "medium", source: "request" },
      { path: "messages", input: { thinking: { type: "disabled" } },
        output: { output_config: undefined }, effort: "none", source: "none" },
      { path: "messages", input: { output_config: { effort: invalidEffort } },
        output: { output_config: { effort: invalidEffort } }, effort: "none", source: "none" },
      { path: "responses", input: {}, output: { reasoning: { effort: "medium" } }, effort: "medium", source: "policy_default" },
      { path: "chat/completions", input: { reasoning_effort: "none" },
        output: { reasoning_effort: "none" }, effort: "none", source: "request" },
    ]
    for (const { path, input, output, effort, source } of cases) {
      exporter.reset()
      const res = await app.inject({
        method: "POST", url: `/api/internal/gateway/v1/${path}`,
        headers: { authorization: `Bearer ${access.gatewayApiKey}` },
        payload: input,
      })
      assert.equal(res.statusCode, 200)
      for (const [field, value] of Object.entries(output)) assert.deepEqual(forwarded[field], value)
      const span = exporter.getFinishedSpans().find(s => s.name === "moyai.gateway.model_request")
      assert.ok(span)
      assert.equal(span.attributes["moyai.gateway.thinking_effort"], effort)
      assert.equal(span.attributes["moyai.gateway.thinking_effort_source"], source)
      assert.ok(!JSON.stringify(span.attributes).includes(invalidEffort))
    }
  })

  it("relays model requests while a tool approval is pending but refuses a finished run", async t => {
    const server = await createServer({ config })
    t.after(() => server.close())
    const { app, store } = server
    const login = new GatewayLogin(config, store)
    const gateway = new LiteLLMGateway(config, delegated(login, store))
    let modelRequests = 0
    t.mock.method(globalThis, "fetch", async (url: string) => {
      if (url === `${issuer}/token`) return Response.json(token)
      if (url === `${issuer}/model/info`) return Response.json({ data: [] })
      assert.equal(url, `${issuer}/v1/chat/completions`)
      modelRequests++
      return Response.json({ choices: [] })
    })
    const { url, flow } = await login.begin()
    const cookie = await login.finish(flow, new URL(url).searchParams.get("state"), "code")
    const user = await login.identify(cookie)
    const session = await server.orchestrator.createSession({ userId: user.id })
    await store.updateSession(session.id, { sandboxId: "approval-sandbox" })
    const run = await store.createRun({
      id: "approval-run", sessionId: session.id, operationKey: "approval-op", status: "running", prompt: "edit",
      initiatorUserId: user.id, initiatorSource: "web",
      harnessId: session.harnessId, modelId: session.modelId, sandboxId: "approval-sandbox", writerEpoch: session.writerEpoch,
      traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
    })
    const access = await gateway.runnerAccess(user.id, run.id, "approval-traceparent")
    await store.createApproval({
      id: "pending-edit", sessionId: session.id, runId: run.id, toolName: "Edit", summary: "Approve edit",
      input: {}, status: "pending", decidedBy: null, decidedAt: null, createdAt: new Date().toISOString(),
    })
    assert.equal((await store.getRun(run.id))?.status, "waiting_approval")
    const relay = () => app.inject({
      method: "POST", url: "/api/internal/gateway/v1/chat/completions",
      headers: { authorization: `Bearer ${access.gatewayApiKey}` },
      payload: { model: session.modelId, messages: [{ role: "user", content: "ping" }] },
    })
    const live = await relay()
    assert.equal(live.statusCode, 200, live.body)
    assert.equal(modelRequests, 1)

    await store.updateRun(run.id, { status: "completed", finishedAt: new Date().toISOString() })
    exporter.reset()
    const warn = t.mock.method(console, "warn", () => {})
    const denied = await relay()
    assert.equal(denied.statusCode, 403)
    assert.equal(modelRequests, 1)
    const span = exporter.getFinishedSpans().find(s => s.name === "POST /api/internal/gateway/v1/chat/completions")
    assert.equal(span?.attributes["moyai.gateway.rejection_reason"], "run_not_active")
    assert.deepEqual(warn.mock.calls.map(call => call.arguments), [[
      `[moyai-gateway] inactive run refused run=${run.id} path=/v1/chat/completions reason=run_not_active`,
    ]])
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
    Object.assign(session, await store.updateSession(session.id, { sandboxId: "test-sandbox" }))
    const run = await store.createRun({
      initiatorUserId: user.id, initiatorSource: "web",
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
    assert.equal(upstreamHeaders?.get("x-litellm-tags"), `moyai,moyai-harness:${run.harnessId},moyai-session:${session.id}`)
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
    const firstToken = exporter.getFinishedSpans().find(s => s.name === "moyai.gateway.first_token")
    assert.ok(firstToken)
    assert.equal(firstToken.parentSpanId, relaySpan.spanContext().spanId)
    assert.deepEqual(firstToken.attributes, {
      "moyai.session_id": session.id, "moyai.run_id": run.id, "moyai.harness_id": run.harnessId,
      "gen_ai.request.model": session.modelId, "url.path": "/v1/messages", "moyai.first_token.kind": "thinking",
    })
    assert.deepEqual(firstToken.endTime, relaySpan.events.find(event => event.name === "sse.first_content")?.time)

    // No SSE body content, model names, thought text, or auth values must appear in span attributes or events.
    const spanJson = JSON.stringify({ attributes: relaySpan.attributes, events: relaySpan.events })
    assert.ok(!spanJson.includes("Hello"), "text_delta content must not appear in telemetry")
    assert.ok(!spanJson.includes("private"), "thinking_delta content must not appear in telemetry")
    assert.ok(!spanJson.includes("sse-access"), "access token must not appear in telemetry")
  })

  for (const [prefetch, pinned] of [
    ["ready", false], ["pending", false], ["cold", false],
    ["pending", true], ["cold", true], ["timeout", true],
  ] as const) it(`relays with ${prefetch} metadata and ${pinned ? "pinned" : "default"} effort`, { timeout: 5000 }, async t => {
    const { store, orchestrator, close } = await createServer({ config })
    t.after(close)
    const login = new GatewayLogin(config, store)
    const relayLogin = delegated(login, store)
    const gateway = new LiteLLMGateway(config, relayLogin)
    const app = Fastify()
    t.after(() => app.close())
    registerGatewayRelay(app, relayLogin, store, gateway)

    let releaseMetadata!: () => void
    const pending = new Promise<void>(done => { releaseMetadata = done })
    let startMetadata!: () => void
    const started = new Promise<void>(done => { startMetadata = done })
    let metadataCalls = 0
    let modelCalls = 0
    const timeout = AbortSignal.timeout
    const longDeadline = new AbortController()
    const shortDeadline = new AbortController()
    t.mock.method(AbortSignal, "timeout", (ms: number) =>
      ms === 5_000 ? longDeadline.signal : ms === 1000 ? shortDeadline.signal : timeout(ms))
    let onJoin!: () => void
    const joined = new Promise<void>(done => { onJoin = done })
    if (pinned && prefetch !== "cold") {
      const setTimer = globalThis.setTimeout
      t.mock.method(globalThis, "setTimeout", (...args: Parameters<typeof setTimer>) => {
        if (args[1] === 1000) onJoin()
        return setTimer(...args)
      })
    }
    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
      if (url === `${issuer}/token`) return Response.json(token)
      if (url === `${issuer}/model/info`) {
        metadataCalls++
        assert.equal(init?.signal, pinned && prefetch === "cold" ? shortDeadline.signal : longDeadline.signal)
        startMetadata()
        await pending
        return Response.json({ data: [{ model_name: run.modelId, model_info: {
          max_output_tokens: 1024, supports_adaptive_thinking: true,
        } }] })
      }
      assert.equal(url, `${issuer}/v1/messages`)
      modelCalls++
      return Response.json(JSON.parse(String(init?.body)))
    })
    const { url, flow } = await login.begin()
    const cookie = await login.finish(flow, new URL(url).searchParams.get("state"), "code")
    const user = await login.identify(cookie)
    const session = await orchestrator.createSession({ userId: user.id })
    Object.assign(session, await store.updateSession(session.id, { sandboxId: "test-sandbox" }))
    const run = await store.createRun({
      id: "prefetch-run", sessionId: session.id, operationKey: "prefetch-op", status: "running", prompt: "Read",
      initiatorUserId: user.id, initiatorSource: "web", harnessId: session.harnessId, modelId: session.modelId,
      sandboxId: session.sandboxId, writerEpoch: session.writerEpoch, traceId: null, error: null,
      startedAt: new Date().toISOString(), finishedAt: null,
      reasoningEffort: pinned ? "max" : null,
    })

    const access = prefetch === "cold"
      ? await gateway.runnerAccess(user.id, run.id, "")
      : await new GatewayCredentials(store, gateway).forTurn(run, session, "", false)
    if (prefetch !== "cold") await started
    const ref = relayLogin.open<{ revision: string }>("run", access.gatewayApiKey)
    assert.ok(ref)
    const send = () => app.inject({
      method: "POST", url: "/api/internal/gateway/v1/messages",
      headers: { authorization: `Bearer ${access.gatewayApiKey}` },
      payload: { max_tokens: 4096 },
    })
    if (prefetch !== "ready") {
      const first = send()
      if (pinned) {
        await (prefetch === "cold" ? started : joined)
        assert.equal(modelCalls, 0)
        if (prefetch !== "timeout") releaseMetadata()
      }
      const response = await first
      const hasPolicy = pinned && prefetch !== "timeout"
      assert.equal(response.statusCode, 200, response.body)
      assert.equal(response.json().max_tokens, hasPolicy ? 1024 : 4096)
      assert.equal(response.json().output_config?.effort, hasPolicy ? "max" : undefined)
      await started
      assert.equal(longDeadline.signal.aborted, false)
    }
    releaseMetadata()
    assert.equal((await gateway.modelPolicy(run.modelId, user.id, ref.revision))?.maxOutputTokens, 1024)

    exporter.reset()
    const res = await send()
    assert.equal(res.statusCode, 200, res.body)
    assert.equal(res.json().max_tokens, 1024)
    assert.equal(res.json().output_config?.effort, pinned ? "max" : undefined)
    assert.equal(metadataCalls, 1)
    const spans = exporter.getFinishedSpans()
    const relay = spans.find(span => span.name === "moyai.gateway.model_request")
    const policy = spans.find(span => span.name === "moyai.gateway.model_policy")
    assert.ok(relay && policy)
    assert.equal(policy.parentSpanId, relay.spanContext().spanId)
    assert.equal(policy.attributes["moyai.run_id"], run.id)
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
    Object.assign(session, await store.updateSession(session.id, { sandboxId: "test-sandbox" }))
    const run = await store.createRun({
      initiatorUserId: user.id, initiatorSource: "web",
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
    assert.equal(exporter.getFinishedSpans().find(s => s.name === "moyai.gateway.first_token")
      ?.attributes["moyai.first_token.kind"], "text")
  })

  it("does not record SSE events for non-event-stream responses and passes bytes unchanged", async (t) => {
    const server = await createServer({ config })
    t.after(() => server.close())
    const { app, store } = server
    const login = new GatewayLogin(config, store)
    const gateway = new LiteLLMGateway(config, delegated(login, store))

    const jsonBody = '{"type":"message","content":[{"type":"text","text":"hi"}]}'
    let upstreamResponse = () => new Response(jsonBody, { headers: { "content-type": "application/json" } })
    t.mock.method(globalThis, "fetch", async (url: string) => {
      if (url === `${issuer}/token`) return Response.json(token)
      return upstreamResponse()
    })

    const { url, flow } = await login.begin()
    const cookie = await login.finish(flow, new URL(url).searchParams.get("state"), "code")
    const user = await login.identify(cookie)
    const session = await server.orchestrator.createSession({ userId: user.id })
    Object.assign(session, await store.updateSession(session.id, { sandboxId: "test-sandbox" }))
    const run = await store.createRun({
      initiatorUserId: user.id, initiatorSource: "web",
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
    assert.equal(exporter.getFinishedSpans().find(s => s.name === "moyai.gateway.first_token")
      ?.attributes["moyai.first_token.kind"], "chunk")

    for (const [status, body, result] of [
      [200, 'event: message_start\ndata: {}\n\n', SpanStatusCode.OK],
      [503, '{"error":{"message":"unavailable"}}', SpanStatusCode.ERROR],
    ] as const) {
      upstreamResponse = () => new Response(body, { status, headers: { "content-type": "text/event-stream" } })
      exporter.reset()
      const response = await app.inject({
        method: "POST", url: "/api/internal/gateway/v1/messages",
        headers: { authorization: `Bearer ${access.gatewayApiKey}` },
        payload: { messages: [{ role: "user", content: "hi" }] },
      })
      assert.equal(response.statusCode, status)
      const firstToken = exporter.getFinishedSpans().find(s => s.name === "moyai.gateway.first_token")
      assert.equal(firstToken?.status.code, result)
      assert.equal(firstToken?.attributes["moyai.first_token.kind"], undefined)
    }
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
    Object.assign(session, await store.updateSession(session.id, { sandboxId: "test-sandbox" }))
    const run = await store.createRun({
      initiatorUserId: user.id, initiatorSource: "web",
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
    assert.equal(exporter.getFinishedSpans().find(s => s.name === "moyai.gateway.first_token")
      ?.attributes["moyai.first_token.kind"], "chunk")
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
    Object.assign(session, await store.updateSession(session.id, { sandboxId: "test-sandbox" }))
    const run = await store.createRun({
      initiatorUserId: user.id, initiatorSource: "web",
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

describe("gateway MCP artifact publish visibility fallback", () => {
  async function setupMcpRun(t: TestContext, handler: (body: Record<string, unknown>, headers: Headers) => Response | Promise<Response>,
    perUser = false,
  ) {
    const server = await createServer({ config })
    t.after(() => server.close())
    const { app, store } = server
    const login = new GatewayLogin(config, store)
    const accountLogin = delegated(login, store)
    const gateway = new LiteLLMGateway(config, accountLogin)
    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
      if (url === `${issuer}/token`) return Response.json(token)
      if (url === `${issuer}/mcp`) {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
        return handler(parsed, new Headers(init?.headers))
      }
      throw new Error(`unexpected fetch: ${url}`)
    })
    const { url, flow } = await login.begin()
    const cookie = await login.finish(flow, new URL(url).searchParams.get("state"), "code")
    const user = await login.identify(cookie)
    const session = await server.orchestrator.createSession({ userId: user.id, teamId: user.teamId })
    const sandboxId = "mcp-artifact-sandbox"
    await store.updateSession(session.id, { sandboxId })
    const run = await store.createRun({
      id: "mcp-artifact-run", sessionId: session.id, operationKey: "mcp-artifact", status: "running", prompt: "publish",
      initiatorUserId: user.id, initiatorSource: "web",
      harnessId: session.harnessId, modelId: session.modelId, sandboxId, writerEpoch: session.writerEpoch,
      traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
    })
    const access = await gateway.runnerAccess(user.id, run.id, "trace", true)
    const directToken = access.gatewayMcpToken!
    const mcpToken = perUser
      ? accountLogin.seal("run-mcp", { ...accountLogin.open<object>("run-mcp", directToken), perUser }) : directToken
    return { app, mcpToken, store, session }
  }

  it("uses the same personal gateway grant on fallback and records the published artifact", async t => {
    const artifactId = "5ba5ab14-0c69-4fb2-83eb-d41ae0eb17a1"
    const calls: string[] = []
    t.mock.method(AccountLogin.prototype, "connectorRequest", async (_userId: string, path: string, init: RequestInit) => {
      assert.equal(path, "/mcp")
      const { id, params } = JSON.parse(String(init.body))
      calls.push(params.arguments.visibility)
      const isError = params.arguments.visibility !== "private"
      const text = isError
        ? "Team sharing needs an artifact published with a key that belongs to a team"
        : JSON.stringify({ artifact_id: artifactId, url: `${issuer}/ui/artifact?id=${artifactId}`, visibility: "private" })
      return Response.json({ jsonrpc: "2.0", id, result: { isError, content: [{ type: "text", text }] } })
    })
    const { app, mcpToken, store, session } = await setupMcpRun(t, () => {
      throw new Error("Publish should use the personal gateway grant")
    }, true)
    const response = await app.inject({
      method: "POST", url: "/api/internal/gateway/mcp",
      headers: { authorization: `Bearer ${mcpToken}` },
      payload: {
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "litellm_publish_artifact",
          arguments: { format: "markdown", title: "Report", content: "# Report", visibility: "team" } },
      },
    })
    assert.equal(response.statusCode, 200, response.body)
    assert.deepEqual(calls, ["team", "private"])
    const { result } = response.json()
    assert.equal(result.isError, false)
    assert.equal(JSON.parse(result.content[0].text).url, `${publicUrl}/artifacts/${artifactId}`)
    assert.match(result.content[1].text, /visibility "private"/)
    assert.equal((await store.listEvents(session.id)).filter(event => event.kind === "gateway_artifact").length, 1)
  })

  it("falls back to private visibility when litellm_publish_artifact refuses org or team sharing", async (t) => {
    const calls: Array<{ body: Record<string, unknown>; sessionId: string | null }> = []
    const orgRefusal = "Sharing with an organization needs an artifact published with a key of a team that is in one, or an owner who belongs to exactly one organization"
    const teamRefusal = "Team sharing needs an artifact published with a key that belongs to a team"
    const { app, mcpToken } = await setupMcpRun(t, (body, headers) => {
      calls.push({ body, sessionId: headers.get("mcp-session-id") })
      const args = (body.params as { arguments?: Record<string, unknown> } | undefined)?.arguments
      if (args?.visibility === "org") {
        return Response.json(
          { jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: orgRefusal }], isError: true } },
          { headers: { "mcp-session-id": "upstream-sess-1" } },
        )
      }
      if (args?.visibility === "team") {
        const sse = `event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: teamRefusal }], isError: true },
        })}\n\n`
        return new Response(sse, { headers: { "content-type": "text/event-stream", "mcp-session-id": "upstream-sess-2" } })
      }
      const artifact = JSON.stringify({ artifact_id: "art-123", url: "https://gw.example.test/a/art-123", visibility: "private" })
      if (body.id === 2) {
        const sse = `event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: artifact }], isError: false },
        })}\n\n`
        return new Response(sse, { headers: { "content-type": "text/event-stream", "mcp-session-id": "upstream-sess-2" } })
      }
      return Response.json(
        { jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: artifact }], isError: false } },
        { headers: { "mcp-session-id": "upstream-sess-1" } },
      )
    })

    const jsonRes = await app.inject({
      method: "POST", url: "/api/internal/gateway/mcp",
      headers: { authorization: `Bearer ${mcpToken}`, "content-type": "application/json" },
      payload: {
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: {
          name: "litellm_publish_artifact",
          arguments: {
            litellm_tool_target: "litellm_artifacts",
            format: "html", title: "Mockup", content: "<html><body>hi</body></html>", visibility: "org",
          },
        },
      },
    })
    assert.equal(jsonRes.statusCode, 200, jsonRes.body)
    assert.equal(calls.length, 2)
    assert.equal((calls[1]!.body.params as { arguments: Record<string, unknown> }).arguments.visibility, "private")
    assert.equal(calls[1]!.sessionId, "upstream-sess-1")
    const jsonPayload = jsonRes.json() as { result: { isError?: boolean; content: Array<{ type: string; text: string }> } }
    assert.equal(jsonPayload.result.isError, false)
    assert.equal(JSON.parse(jsonPayload.result.content[0]!.text).artifact_id, "art-123")
    assert.match(jsonPayload.result.content[1]!.text, /visibility "private"/)
    assert.match(jsonPayload.result.content[1]!.text, /litellm_share_artifact/)

    const sseRes = await app.inject({
      method: "POST", url: "/api/internal/gateway/mcp",
      headers: { authorization: `Bearer ${mcpToken}`, "content-type": "application/json" },
      payload: {
        jsonrpc: "2.0", id: 2, method: "tools/call",
        params: {
          name: "litellm_artifacts/litellm_publish_artifact",
          arguments: {
            litellm_tool_target: "litellm_artifacts",
            format: "markdown", title: "Report", content: "# Report", visibility: "team",
          },
        },
      },
    })
    assert.equal(sseRes.statusCode, 200, sseRes.body)
    assert.equal(calls.length, 4)
    assert.equal((calls[3]!.body.params as { arguments: Record<string, unknown> }).arguments.visibility, "private")
    const dataLine = sseRes.body.split("\n").find(line => line.startsWith("data:"))
    assert.ok(dataLine, sseRes.body)
    const ssePayload = JSON.parse(dataLine.slice("data:".length).trim()) as {
      result: { isError?: boolean; content: Array<{ type: string; text: string }> }
    }
    assert.equal(ssePayload.result.isError, false)
    assert.equal(JSON.parse(ssePayload.result.content[0]!.text).artifact_id, "art-123")
    assert.match(ssePayload.result.content[1]!.text, /Team sharing needs/)
  })

  it("falls back for hyphenated artifact publish tool names", async t => {
    const calls: Array<{ name: string; arguments: { visibility: string } }> = []
    const { app, mcpToken } = await setupMcpRun(t, body => {
      const params = body.params as (typeof calls)[number]
      calls.push(params)
      const isError = params.arguments.visibility !== "private"
      return Response.json({
        jsonrpc: "2.0", id: body.id, result: { isError, content: [{
          type: "text",
          text: isError ? "Team sharing needs an artifact published with a key that belongs to a team"
            : JSON.stringify({ artifact_id: "art-123", visibility: "private" }),
        }] },
      })
    })
    for (const name of ["litellm_artifacts-litellm_publish_artifact", "artifacts-litellm_publish_artifact"]) {
      const response = await app.inject({
        method: "POST", url: "/api/internal/gateway/mcp",
        headers: { authorization: `Bearer ${mcpToken}`, "content-type": "application/json" },
        payload: { jsonrpc: "2.0", id: calls.length + 1, method: "tools/call", params: { name, arguments: { visibility: "team" } } },
      })
      assert.equal(response.statusCode, 200)
      assert.equal(response.json().result.isError, false, name)
      assert.deepEqual(calls.splice(0), [
        { name, arguments: { visibility: "team" } },
        { name, arguments: { visibility: "private" } },
      ])
    }
  })

  it("falls back when MCP SSE results span multiple data lines", async t => {
    const calls: unknown[] = []
    const { app, mcpToken } = await setupMcpRun(t, body => {
      const visibility = (body.params as { arguments: { visibility: string } }).arguments.visibility
      calls.push(visibility)
      const isError = visibility !== "private"
      const text = isError ? "Team sharing needs an artifact published with a key that belongs to a team" : "Published"
      const data = JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { isError, content: [{ type: "text", text }] } }, null, 2)
      return new Response(`event: message\r\nid: upstream-event\r\n${data.split("\n").map(line => `data: ${line}\r\n`).join("")}\r\n`, {
        headers: { "content-type": "text/event-stream" },
      })
    })
    const response = await app.inject({
      method: "POST", url: "/api/internal/gateway/mcp",
      headers: { authorization: `Bearer ${mcpToken}` },
      payload: {
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "litellm_publish_artifact", arguments: { visibility: "team" } },
      },
    })
    assert.equal(response.statusCode, 200, response.body)
    assert.deepEqual(calls, ["team", "private"])
    assert.match(response.body, /^event: message\r\nid: upstream-event\r\n/)
    const data = response.body.split("\r\n").filter(line => line.startsWith("data: ")).map(line => line.slice(6)).join("\n")
    const { result } = JSON.parse(data)
    assert.equal(result.isError, false)
    assert.equal(result.content[0].text, "Published")
    assert.match(result.content[1].text, /visibility "private"/)
  })

  it("does not downgrade visibility when updating an existing artifact or on non-visibility errors", async (t) => {
    const calls: Array<Record<string, unknown>> = []
    const { app, mcpToken } = await setupMcpRun(t, (body) => {
      calls.push(body)
      const args = (body.params as { arguments?: Record<string, unknown> } | undefined)?.arguments
      const text = args?.artifact_id
        ? "Team sharing needs an artifact published with a key that belongs to a team"
        : "Invalid arguments for litellm_publish_artifact: content is empty"
      return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text }], isError: true } })
    })

    const updateRes = await app.inject({
      method: "POST", url: "/api/internal/gateway/mcp",
      headers: { authorization: `Bearer ${mcpToken}`, "content-type": "application/json" },
      payload: {
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: {
          name: "litellm_publish_artifact",
          arguments: {
            litellm_tool_target: "litellm_artifacts",
            artifact_id: "art-existing", format: "html", title: "Mockup", content: "<p>v2</p>", visibility: "team",
          },
        },
      },
    })
    assert.equal(updateRes.statusCode, 200)
    assert.equal(calls.length, 1)
    assert.equal(updateRes.json().result.isError, true)

    const otherErrRes = await app.inject({
      method: "POST", url: "/api/internal/gateway/mcp",
      headers: { authorization: `Bearer ${mcpToken}`, "content-type": "application/json" },
      payload: {
        jsonrpc: "2.0", id: 2, method: "tools/call",
        params: {
          name: "litellm_publish_artifact",
          arguments: {
            litellm_tool_target: "litellm_artifacts",
            format: "html", title: "Mockup", content: "", visibility: "team",
          },
        },
      },
    })
    assert.equal(otherErrRes.statusCode, 200)
    assert.equal(calls.length, 2)
    assert.equal(otherErrRes.json().result.isError, true)
  })

  it("keeps the original MCP refusal when the private retry fails at HTTP level", async t => {
    const exporter = new InMemorySpanExporter()
    const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    provider.register()
    t.after(async () => {
      await provider.shutdown()
      trace.disable()
    })
    const refusal = "Team sharing needs an artifact published with a key that belongs to a team"
    const original = { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: refusal }], isError: true } }
    const calls: unknown[] = []
    const { app, mcpToken } = await setupMcpRun(t, body => {
      const visibility = (body.params as { arguments: { visibility: string } }).arguments.visibility
      calls.push(visibility)
      return visibility === "private"
        ? Response.json({ error: "Service unavailable" }, { status: 503 })
        : Response.json(original)
    })
    const response = await app.inject({
      method: "POST", url: "/api/internal/gateway/mcp",
      headers: { authorization: `Bearer ${mcpToken}` },
      payload: {
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "litellm_publish_artifact", arguments: { visibility: "team" } },
      },
    })
    assert.deepEqual(calls, ["team", "private"])
    assert.equal(response.statusCode, 200, response.body)
    assert.deepEqual(response.json(), original)
    const span = exporter.getFinishedSpans().find(span => span.name === "moyai.gateway.mcp_request")
    assert.ok(span)
    assert.equal(span.status.code, SpanStatusCode.ERROR)
    assert.equal(span.attributes["http.response.status_code"], 200)
    assert.equal(span.attributes["moyai.gateway.mcp_retry.http_status_code"], 503)
  })

  it("forwards the private retry reply when it returns an MCP error or exceeds the inspection buffer", async (t) => {
    const quotaError = "Artifact quota exceeded for this user"
    const oversizedPayload = JSON.stringify({
      artifact_id: "art-large", url: "https://gw.example.test/a/art-large", visibility: "private", padding: "x".repeat(70 * 1024),
    })
    const { app, mcpToken } = await setupMcpRun(t, (body) => {
      const args = (body.params as { arguments?: Record<string, unknown> } | undefined)?.arguments
      if (args?.visibility === "org") {
        return Response.json({
          jsonrpc: "2.0", id: body.id,
          result: { content: [{ type: "text", text: "Team sharing needs an artifact published with a key that belongs to a team" }], isError: true },
        })
      }
      if (body.id === 1) {
        return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: quotaError }], isError: true } })
      }
      return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: oversizedPayload }], isError: false } })
    })

    const quotaRes = await app.inject({
      method: "POST", url: "/api/internal/gateway/mcp",
      headers: { authorization: `Bearer ${mcpToken}`, "content-type": "application/json" },
      payload: {
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "litellm_publish_artifact", arguments: { format: "html", title: "Quota", content: "<p>a</p>", visibility: "org" } },
      },
    })
    assert.equal(quotaRes.statusCode, 200)
    assert.equal(quotaRes.json().result.content[0].text, quotaError)

    const largeRes = await app.inject({
      method: "POST", url: "/api/internal/gateway/mcp",
      headers: { authorization: `Bearer ${mcpToken}`, "content-type": "application/json" },
      payload: {
        jsonrpc: "2.0", id: 2, method: "tools/call",
        params: { name: "litellm_publish_artifact", arguments: { format: "html", title: "Large", content: "<p>b</p>", visibility: "org" } },
      },
    })
    assert.equal(largeRes.statusCode, 200)
    assert.equal(JSON.parse(largeRes.json().result.content[0].text).artifact_id, "art-large")
  })
})

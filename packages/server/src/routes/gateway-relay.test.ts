import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer as createHttpServer } from "node:http"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { Readable } from "node:stream"
import { after, before, describe, it, type TestContext } from "node:test"
import { SpanStatusCode, trace } from "@opentelemetry/api"
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node"
import { AutomationSchema, DEFAULT_HARNESSES, GATEWAY_REQUEST_BYTES, RunnerTurnRequestSchema } from "@moyai/shared"
import Fastify from "fastify"
import { AcpBridge } from "../../../runner/src/acp-bridge.js"
import { AcpRelay } from "../../../runner/src/acp-relay.js"
import { loadConfig } from "../config.js"
import { GatewayCredentials } from "../credentials/gateway.js"
import { MemoryStore } from "../db/store.js"
import { AccountLogin } from "../auth/account-login.js"
import { Accounts } from "../auth/accounts.js"
import { createServer } from "../index.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { GatewayAppOptions } from "../gateway/app-options.js"
import { GatewayLogin, RenewalUnavailable, SignInRequired } from "../gateway/login.js"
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
    assert.equal(connector.status, 200)
    assert.deepEqual(await connector.json(), { jsonrpc: "2.0", id: 1, result: { isError: true, content: [{
      type: "text", text: JSON.stringify({ error: {
        code: "upstream_auth", status: 401,
        message: "This connector requires authorization. Ask the user to reconnect it on the MCPs page (/connectors).",
        retryable: false,
      } }),
    }] } })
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
  const previous = process.env.MOYAI_GATEWAY_IDLE_TIMEOUT_MS
  process.env.MOYAI_GATEWAY_IDLE_TIMEOUT_MS = "30"
  t.after(() => {
    if (previous === undefined) delete process.env.MOYAI_GATEWAY_IDLE_TIMEOUT_MS
    else process.env.MOYAI_GATEWAY_IDLE_TIMEOUT_MS = previous
  })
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
    const body = JSON.parse(String(init.body))
    if (body.stream) {
      return new Promise<Response>((_resolve, reject) => {
        const signal = init.signal!
        signal.addEventListener("abort", () => reject(signal.reason), { once: true })
      })
    }
    return Response.json(body)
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
    const stalled = await send({ stream: true, max_tokens: 4096 })
    assert.equal(stalled.statusCode, 504, stalled.body)
  }
  assert.equal(upstream.mock.calls.filter(call => call.arguments[0] === `${issuer}/model/info`).length, 1)
})

it("ends a delegated child's gateway access when its origin automation is deleted", async t => {
  const { store, orchestrator, close } = await createServer({ config })
  t.after(close)
  const login = new GatewayLogin(config, store)
  const relayLogin = delegated(login, store)
  const gateway = new LiteLLMGateway(config, relayLogin)
  const app = Fastify()
  t.after(() => app.close())
  registerGatewayRelay(app, relayLogin, store, gateway)
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url === `${issuer}/token`) return Response.json(token)
    if (url === `${issuer}/model/info`) return Response.json({ data: [] })
    assert.equal(url, `${issuer}/v1/messages`)
    return Response.json(JSON.parse(String(init.body)))
  })
  const { url, flow } = await login.begin()
  const cookie = await login.finish(flow, new URL(url).searchParams.get("state"), "code")
  const user = await login.identify(cookie)
  await new Accounts(config, store).recordSignIn(user)
  const now = new Date().toISOString()
  const session = await orchestrator.createSession({ userId: user.id, teamId: user.teamId })
  await store.updateSession(session.id, { sandboxId: "child-sandbox", parentSessionId: "parent" })
  await store.upsertAutomation(AutomationSchema.parse({
    id: "auto-relay", name: "Nightly", ownerId: user.id, triggerType: "cron", cronExpression: "0 9 * * *",
    prompt: "p", createdAt: now, updatedAt: now,
  }))
  const run = await store.createRun({
    id: "delegated-run", sessionId: session.id, operationKey: "delegated", status: "running", prompt: "work",
    initiatorUserId: user.id, initiatorSource: "web",
    harnessId: session.harnessId, modelId: session.modelId, sandboxId: "child-sandbox", writerEpoch: session.writerEpoch,
    traceId: null, error: null, startedAt: now, finishedAt: null,
  })
  await store.appendEvent(session.id, run.id, "user_message", {
    text: "work", background: true,
    taskOrigin: { parentRunId: "run-auto", delegateMcp: true, agentStarted: true, automationId: "auto-relay" },
  })
  const access = await gateway.runnerAccess(user.id, run.id, "trace", true)
  const send = (key: string | undefined) => app.inject({
    method: "POST", url: "/api/internal/gateway/v1/messages",
    headers: { authorization: `Bearer ${key}` }, payload: { max_tokens: 16 },
  })
  assert.equal((await send(access.gatewayApiKey)).statusCode, 200)
  // Deleting the automation ends the already-issued credential on the very next request.
  await store.deleteAutomation("auto-relay")
  const refused = await send(access.gatewayApiKey)
  assert.equal(refused.statusCode, 403)
  assert.deepEqual(refused.json(), { error: "This run is no longer active." })
})

it("preserves upstream media types, parameters and bytes for script transcriptions", async t => {
  const previous = process.env.MOYAI_GATEWAY_IDLE_TIMEOUT_MS
  process.env.MOYAI_GATEWAY_IDLE_TIMEOUT_MS = "30"
  t.after(() => {
    if (previous === undefined) delete process.env.MOYAI_GATEWAY_IDLE_TIMEOUT_MS
    else process.env.MOYAI_GATEWAY_IDLE_TIMEOUT_MS = previous
  })
  const server = await createServer({ config })
  t.after(() => server.close())
  const { app, store } = server
  const login = new GatewayLogin(config, store)
  const gateway = new LiteLLMGateway(config, delegated(login, store))
  let upstream: Response
  let slow = false
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url === `${issuer}/token`) return Response.json(token)
    if (url === `${issuer}/v1/models`) return Response.json({ data: [{ id: "whisper" }] })
    if (url === `${issuer}/model/info`) return Response.json({ data: [] })
    assert.equal(url, `${issuer}/v1/audio/transcriptions`)
    if (slow) {
      const signal = init.signal!
      return new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => {
          signal.removeEventListener("abort", aborted)
          resolve(Response.json({ text: "Café" }))
        }, 120)
        const aborted = () => {
          clearTimeout(timer)
          reject(signal.reason)
        }
        signal.addEventListener("abort", aborted, { once: true })
      })
    }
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
  slow = true
  form.set("response_format", "json")
  for (const [stream, status] of [["false", 200], ["true", 504]] as const) {
    form.set("stream", stream)
    const encoded = new Response(form)
    const res = await app.inject({
      method: "POST", url: "/api/internal/gateway/scripts/v1/audio/transcriptions",
      headers: { authorization: `Bearer ${access.gatewayScriptToken}`, "content-type": encoded.headers.get("content-type")! },
      payload: Buffer.from(await encoded.arrayBuffer()),
    })
    assert.equal(res.statusCode, status, res.body)
  }
})

it("relays every inference route to scripts and leaves management routes unreachable", async t => {
  const previous = process.env.MOYAI_GATEWAY_IDLE_TIMEOUT_MS
  process.env.MOYAI_GATEWAY_IDLE_TIMEOUT_MS = "30"
  t.after(() => {
    if (previous === undefined) delete process.env.MOYAI_GATEWAY_IDLE_TIMEOUT_MS
    else process.env.MOYAI_GATEWAY_IDLE_TIMEOUT_MS = previous
  })
  const server = await createServer({ config })
  t.after(() => server.close())
  const { app, store } = server
  const login = new GatewayLogin(config, store)
  const gateway = new LiteLLMGateway(config, delegated(login, store))
  const calls: Array<{ method?: string; url: string; body: unknown; auth: string | null }> = []
  let grant: { allowed_routes: string[] }
  let keyDeleted = false
  let stall = false
  const video = Buffer.from([0, 1, 0xff])
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url === `${issuer}/token`) return Response.json(token)
    if (url === `${issuer}/v1/models`) return Response.json({ data: [{ id: "seedance" }] })
    if (url === `${issuer}/model/info` || url === `${issuer}/v1/model/info`) return Response.json({ data: [] })
    const auth = new Headers(init.headers).get("authorization")
    calls.push({ method: init.method, url: url.slice(issuer.length), body: init.body, auth })
    if (url.startsWith(`${issuer}/user/info`)) return Response.json({ user_info: { user_id: "gateway-user" } })
    if (auth === "Bearer sk-inference" && keyDeleted) return Response.json({ error: "Invalid key" }, { status: 401 })
    if (url === `${issuer}/key/generate`) {
      if (auth === "Bearer sk-inference") return Response.json({ error: "Route not allowed" }, { status: 403 })
      return Response.json({ key: "sk-inference", ...JSON.parse(String(init.body)), ...grant })
    }
    if (stall && init.method === "POST") {
      const signal = init.signal!
      return new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => resolve(Response.json({ id: "late" })), 300)
        signal.addEventListener("abort", () => {
          clearTimeout(timer)
          reject(signal.reason)
        }, { once: true })
      })
    }
    if (url.includes("/content")) return new Response(video, { headers: { "content-type": "video/mp4" } })
    if (init.method === "DELETE") return new Response(null, { status: 204 })
    return Response.json({ id: "video_1" }, { status: url.includes("/fal_ai/") ? 202 : 200 })
  })
  const { url, flow } = await login.begin()
  const cookie = await login.finish(flow, new URL(url).searchParams.get("state"), "code")
  const user = await login.identify(cookie)
  await new Accounts(config, store).recordSignIn(user)
  const session = await server.orchestrator.createSession({ userId: user.id, teamId: user.teamId })
  await store.updateSession(session.id, { sandboxId: "video-sandbox" })
  const run = await store.createRun({
    id: "video-run", sessionId: session.id, operationKey: "video", status: "running", prompt: "video",
    initiatorUserId: user.id, initiatorSource: "web",
    harnessId: session.harnessId, modelId: session.modelId, sandboxId: "video-sandbox", writerEpoch: session.writerEpoch,
    traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
  })
  const access = await gateway.runnerAccess(user.id, run.id, "trace", true)
  type Method = "GET" | "POST" | "DELETE"
  const send = (method: Method, path: string, payload?: object | string, type?: string) => app.inject({
    method, url: "/api/internal/gateway/scripts" + path, payload,
    headers: { authorization: `Bearer ${access.gatewayScriptToken}`, ...(type && { "content-type": type }) },
  })

  assert.equal((await send("POST", "/v1/videos", { model: "seedance", prompt: "boat" })).statusCode, 200)
  assert.equal((await send("GET", "/v1/videos/video_1")).json().id, "video_1")
  const content = await send("GET", "/v1/videos/video_1/content?variant=video")
  assert.equal(content.headers["content-type"], "video/mp4")
  assert.deepEqual(content.rawPayload, video)
  assert.equal((await send("DELETE", "/v1/responses/resp_1")).statusCode, 204)
  assert.equal((await send("POST", "/fal_ai/fal-ai/seedance", { prompt: "boat" })).statusCode, 202)
  assert.deepEqual(calls.map(({ method, url }) => [method, url]), [
    ["POST", "/v1/videos"], ["GET", "/v1/videos/video_1"], ["GET", "/v1/videos/video_1/content?variant=video"],
    ["DELETE", "/v1/responses/resp_1"], ["POST", "/fal_ai/fal-ai/seedance"],
  ])
  assert.deepEqual(JSON.parse(String(calls[0].body)), { model: "seedance", prompt: "boat" })
  calls.length = 0

  assert.equal((await send("POST", "/v1/videos", { model: "hidden" })).statusCode, 403)
  for (const path of ["/mcp", "/mcp/", "/%6dcp", "/files/mcp", "/mcp-rest/tools/call", "/v1/mcp/server", "/v1/agents",
    "/skill-hub/skills/upload", "/v1/x/%2e%2e/%2e%2e/mcp", "/v1//mcp", "/v1/%5cmcp"]) {
    assert.equal((await send("POST", path, {})).statusCode, 403, path)
  }
  // Moyai's own management and skills handlers use the login itself, so scripts must never enter them.
  assert.equal(calls.length, 0)
  for (const [path, body] of [["/v1/management", { group: "discover" }], ["/v1/skills", { action: "search", query: "", offset: 0 }]] as const) {
    assert.equal((await send("POST", path, body)).json().id, "video_1", path)
  }
  assert.deepEqual(calls.splice(0).map(({ url }) => url), ["/v1/management", "/v1/skills"], "forwarded for LiteLLM to authorize")
  const smuggled = JSON.stringify({ model: "seedance", api_base: "https://example.test" })
  for (const type of ["text/plain", "application/octet-stream", "application/problem+json"]) {
    assert.equal((await send("POST", "/v1/videos", smuggled, type)).statusCode, 400, type)
  }
  for (const form of ["model=seedance&api_base=x", "model=seedance&tools=x"]) {
    assert.equal((await send("POST", "/v1/videos", form, "application/x-www-form-urlencoded")).statusCode, 400, form)
  }
  assert.equal((await send("GET", "/v1/videos/video_1?api_base=x")).statusCode, 400)
  assert.equal(calls.length, 0)

  // Other logins carry the user's full role, so LiteLLM limits a separate key to inference.
  t.mock.method(GatewayLogin.prototype, "routeLimited", async () => false)
  grant = { allowed_routes: [] }
  const refused = await send("GET", "/v1/decisions")
  assert.equal(refused.statusCode, 403)
  assert.match(refused.body, /inference-only key/)
  assert.deepEqual(calls.splice(0).map(({ url }) => url), ["/user/info?admin_mcp=true", "/key/generate", "/key/delete"])

  grant = { allowed_routes: ["llm_api_routes"] }
  assert.deepEqual((await Promise.all([send("POST", "/v1/decisions", {}), send("POST", "/fal_ai/fal-ai/seedance", {})]))
    .map(res => res.statusCode), [200, 202])
  assert.equal((await send("POST", "/key/generate", {})).statusCode, 403, "LiteLLM refuses management routes")
  assert.deepEqual(calls.map(({ url }) => url).sort(), ["/fal_ai/fal-ai/seedance", "/key/generate", "/key/generate",
    "/user/info?admin_mcp=true", "/v1/decisions"])
  const issue = calls.find(call => call.url === "/key/generate" && !call.auth?.includes("sk-inference"))!
  const { key_alias, ...requested } = JSON.parse(String(issue.body))
  assert.match(key_alias, /^moyai-scripts-/)
  assert.deepEqual(requested, { key_type: "llm_api", duration: "60m", user_id: "gateway-user", ...(user.teamId && { team_id: user.teamId }) })
  for (const { url, auth } of calls.filter(call => call !== issue && !call.url.startsWith("/user/info"))) {
    assert.equal(auth, "Bearer sk-inference", url)
  }
  calls.length = 0

  // The original routes keep using the login itself, with no key to create.
  assert.equal((await send("POST", "/v1/embeddings?user=a", { model: "seedance" })).statusCode, 200)
  assert.notEqual(calls[0].auth, "Bearer sk-inference")
  assert.equal(calls.length, 1)
  // A key deleted in LiteLLM is replaced on the next request.
  keyDeleted = true
  assert.equal((await send("GET", "/v1/videos/video_1")).statusCode, 401)
  keyDeleted = false
  calls.length = 0
  assert.equal((await send("GET", "/v1/videos/video_1")).statusCode, 200)
  assert.ok(calls.some(({ url }) => url === "/key/generate"))
  stall = true
  for (const [path, payload] of [["/v1/videos", { model: "seedance", stream: true }], ["/v1/decisions", { stream: true }]] as const) {
    assert.equal((await send("POST", path, payload)).statusCode, 504, path)
    assert.equal(calls.at(-1)?.url, path)
  }
  stall = false
  // A cached key does not outlive the sign-in that created it.
  await login.revokeGrant(cookie)
  calls.length = 0
  assert.notEqual((await send("GET", "/v1/videos/video_1")).statusCode, 200)
  assert.equal(calls.length, 0)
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

it("names the relay body limit when a request exceeds it", async t => {
  const server = await createServer({ config })
  t.after(() => server.close())
  const { store } = server
  const login = new GatewayLogin(config, store)
  const relayLogin = delegated(login, store)
  const gateway = new LiteLLMGateway(config, relayLogin)
  const app = Fastify()
  t.after(() => app.close())
  registerGatewayRelay(app, relayLogin, store, gateway)
  const response = await app.inject({
    method: "POST", url: "/api/internal/gateway/v1/messages",
    headers: { "content-type": "application/json", authorization: "Bearer invalid" },
    payload: Buffer.alloc(GATEWAY_REQUEST_BYTES + 1, 0x20),
  })
  assert.equal(response.statusCode, 413)
  const body = response.json() as { type: string; error: { type: string; message: string } }
  assert.equal(body.type, "error")
  assert.equal(body.error.type, "request_too_large")
  assert.match(body.error.message, new RegExp(String(GATEWAY_REQUEST_BYTES)))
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

  const management = await send({ jsonrpc: "2.0", id: 14, method: "tools/call", params: { name: "moyai-create_session", arguments: {} } })
  assert.equal(management.statusCode, 403, management.body)
  assert.equal(upstream.filter(request => request.method === "tools/call").length, 2, "a session never reaches Moyai's own external tools")
  const inline = await app.inject({
    method: "POST", url: "/api/internal/gateway/v1/responses", headers: { authorization: `Bearer ${access.gatewayApiKey}` },
    payload: { model: session.modelId, input: "hi", tools: [{ type: "mcp", server_label: "m", server_url: "litellm_proxy/mcp/moyai" }] },
  })
  assert.equal(inline.statusCode, 403, inline.body)
  assert.match(inline.body, /own Moyai tools/)

  now += 60_001
  const expired = await send({ jsonrpc: "2.0", id: 12, method: "tools/list" })
  assert.equal(expired.statusCode, 200, expired.body)
  assert.deepEqual(expired.json(), { jsonrpc: "2.0", id: 12, result: { tools } })
  assert.equal(listed(), 3, "an expired discovery entry must be refreshed upstream")
})

// Shared setup for the MCP relay tests below: an authorized user, a running
// run, and a sender bound to its MCP credential. The global fetch mock must be
// installed before calling this, because the sign-in exchanges a token.
it("enables Admin MCP by default and enforces live opt-out and personal grants", async t => {
  const paths: string[] = []
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url === issuer + "/token") return Response.json(token)
    if (url === issuer + "/model/info" || url === issuer + "/v1/models") return Response.json({ data: [] })
    paths.push(url)
    const headers = new Headers(init?.headers)
    assert.equal(headers.get("x-mcp-servers"), null)
    assert.equal(headers.get("authorization"), `DPoP ${token.access_token}`)
    return Response.json({ jsonrpc: "2.0", id: 1, result: { tools: [] } }, { headers: { "mcp-session-id": "native-admin" } })
  })
  const { app, authorize, options } = await mcpRelay(t)
  const call = (grant: string | undefined, path = "admin/mcp", headers: Record<string, string> = {}) => app.inject({
    method: "POST", url: `/api/internal/gateway/${path}`, headers: { authorization: `Bearer ${grant}`, ...headers },
    payload: { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
  })
  assert.equal((await options.view()).adminMcpEnabled, true)
  await options.save({ adminMcpEnabled: false })
  const old = await authorize("admin-off")
  assert.equal((await call(old.gatewayMcpToken)).statusCode, 403)
  assert.equal((await options.reset()).adminMcpEnabled, true)
  assert.equal((await call(old.gatewayMcpToken)).statusCode, 403)
  assert.equal((await call((await authorize("connector-only", "docs")).gatewayMcpToken)).statusCode, 403)
  const active = await authorize("admin-on")
  assert.equal((await call(active.gatewayApiKey)).statusCode, 401)
  const response = await call(active.gatewayMcpToken)
  assert.equal(response.statusCode, 200, response.body)
  const sessionId = String(response.headers["mcp-session-id"])
  assert.notEqual(sessionId, "native-admin")
  assert.equal((await call(active.gatewayMcpToken, "mcp", { "mcp-session-id": sessionId })).statusCode, 404)
  assert.equal((await options.save({ adminMcpEnabled: false })).adminMcpEnabled, false)
  assert.equal((await call(active.gatewayMcpToken)).statusCode, 403)
  assert.deepEqual(paths, [issuer + "/admin/mcp"])
})

async function mcpRelay(t: TestContext) {
  const server = await createServer({ config })
  t.after(() => server.close())
  const { store } = server
  const login = new GatewayLogin(config, store)
  const relayLogin = delegated(login, store)
  const options = new GatewayAppOptions(config, store)
  const gateway = new LiteLLMGateway(config, relayLogin, undefined, options)
  const app = Fastify()
  t.after(() => app.close())
  registerGatewayRelay(app, relayLogin, store, gateway)
  const begun = await login.begin()
  const cookie = await login.finish(begun.flow, new URL(begun.url).searchParams.get("state"), "code")
  const user = await login.identify(cookie)
  const authorize = async (runId: string, connectorId?: string) => {
    const session = await server.orchestrator.createSession({ userId: user.id })
    await store.updateSession(session.id, { sandboxId: "mcp-shared-sandbox" })
    const run = await store.createRun({
      id: runId, sessionId: session.id, operationKey: "mcp-shared-op", status: "running", prompt: "list tools",
      initiatorUserId: user.id, initiatorSource: connectorId ? "connector" : "web",
      harnessId: session.harnessId, modelId: session.modelId, sandboxId: "mcp-shared-sandbox", writerEpoch: session.writerEpoch,
      traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
    })
    return new GatewayCredentials(store, gateway).forTurn(run, session, "mcp-shared-trace",
      !connectorId, undefined, undefined, connectorId ? { connectorId } : undefined)
  }
  const caller = async (runId: string, connectorId?: string) => {
    const access = await authorize(runId, connectorId)
    return (payload: object, headers: Record<string, string> = {}) => app.inject({
      method: "POST", url: "/api/internal/gateway/mcp",
      headers: { authorization: `Bearer ${access.gatewayMcpToken}`, ...headers }, payload,
    })
  }
  const runId = "mcp-shared-run"
  return { options, send: await caller(runId), runId, caller, login, relayLogin, store, user, app, authorize }
}

it("preserves the status and safe cause of an MCP initialize failure", async t => {
  const closed: Array<string | null> = []
  let calls = 0
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url === issuer + "/token") return Response.json(token)
    if (url === issuer + "/model/info") return Response.json({ data: [] })
    assert.equal(url, issuer + "/mcp")
    if (init?.method === "DELETE") {
      closed.push(new Headers(init.headers).get("mcp-session-id"))
      return new Response(null, { status: 204 })
    }
    assert.equal(JSON.parse(String(init?.body)).method, "initialize")
    return new Response("<html>503</html>", {
      status: 503, headers: { "content-type": "text/html", "mcp-session-id": `failed-${++calls}` },
    })
  })
  const { send } = await mcpRelay(t)
  const response = await send({ jsonrpc: "2.0", id: 1, method: "initialize" })
  assert.equal(response.statusCode, 503)
  assert.doesNotMatch(response.body, /<html>/)
  assert.deepEqual(response.json(), {
    error: "LiteLLM could not complete this MCP request. (HTTP 503: upstream_error)",
    code: "upstream_error",
    status: 503,
    retryable: true,
  })
  assert.equal(response.headers["mcp-session-id"], undefined)
  assert.deepEqual(closed, ["failed-1", "failed-2"], "a session opened by a failed handshake is closed")
})

it("returns safe connector failure causes and retryability in tool results and relay spans", async t => {
  const secret = "sk-" + randomUUID()
  const textError = (text: string) => ({ result: { isError: true, content: [{ type: "text", text }] } })
  const cases = [
    { body: textError("failed to search issues: failed to parse filter_json: Client error: Invalid filter JSON"),
      code: "invalid_arguments", retryable: false },
    { body: textError("failed to search issues: cursor expired"), code: "tool_failed", retryable: false, sse: true },
    { body: textError("cursor expired. Authorization: Bearer " + secret + "\n" + secret),
      code: "tool_failed", retryable: false },
    { body: textError("cursor expired. " + "try another cursor ".repeat(25)), code: "tool_failed", retryable: false },
    { body: textError("failed to parse response_body: unexpected end of input"),
      code: "tool_failed", retryable: false },
    { body: { error: { code: -32000, message: "issue not found", data: { secret } } },
      code: "not_found", retryable: false, sse: true },
    { body: textError("request timed out"), code: "upstream_timeout", retryable: true },
    { body: textError("Search failed\nrequest timed out"), code: "upstream_timeout", retryable: true, detail: "Search failed",
      text: /^Search failed\nrequest timed out$/ },
    { body: textError("Search timed out\n404: result identifier"), code: "upstream_timeout", retryable: true, detail: "Search timed out" },
    { body: textError("requires authorization"), code: "upstream_auth", retryable: false },
    { body: textError("too many requests"), code: "rate_limited", retryable: true },
    { body: textError("timeout must be positive"), code: "tool_failed", retryable: false },
    { body: textError("page size limit exceeded"), code: "tool_failed", retryable: false },
    { body: textError("Request timeout"), code: "upstream_timeout", retryable: true },
    { body: textError("Rate limit is exceeded"), code: "rate_limited", retryable: true },
    { body: textError("Headers Timeout Error"), code: "upstream_timeout", retryable: true },
    { body: textError("dial tcp: i/o timeout"), code: "upstream_timeout", retryable: true },
    { body: textError("MCP error -32001: Timeout"), code: "upstream_timeout", retryable: true },
    { body: textError("The operation was aborted due to timeout"), code: "upstream_timeout", retryable: true },
    { body: textError("timeout was reached"), code: "upstream_timeout", retryable: true },
    { body: textError("upstream timeout is 30s and elapsed"), code: "upstream_timeout", retryable: true },
    { body: textError("timeout is too large"), code: "tool_failed", retryable: false },
    { body: textError("invalid timeout"), code: "tool_failed", retryable: false },
    { body: textError("daily limit exceeded"), code: "rate_limited", retryable: true },
    { body: textError("quota limit exceeded"), code: "rate_limited", retryable: true },
    { body: textError("result rows limit exceeded"), code: "tool_failed", retryable: false },
    { body: textError("cursor expired"), code: "tool_failed", retryable: false, bom: true },
    { body: textError("failed to search issues: filter_json failed validation: Invalid attribute for issue property number — rebuild via build_filter"),
      code: "invalid_arguments", retryable: false,
      detail: "filter_json failed validation. Invalid attribute for issue property number — rebuild via build_filter" },
    { body: textError('validating "arguments": validating root: unexpected additional properties ["issue"]'),
      code: "invalid_arguments", retryable: false, sse: true,
      detail: 'validating "arguments". validating root. unexpected additional properties issue' },
    { body: textError('validating "arguments": validating root: unexpected additional properties ["issue" "message_id"]'),
      code: "invalid_arguments", retryable: false, sse: true,
      detail: 'validating "arguments". validating root. unexpected additional properties issue, message_id',
      text: /^validating "arguments": validating root: unexpected additional properties \["issue" "message_id"\]$/ },
    { body: textError('validating "arguments": validating root: unexpected additional properties ["issue", "message_id"]'),
      code: "invalid_arguments", retryable: false, sse: true,
      detail: 'validating "arguments". validating root. unexpected additional properties issue, message_id' },
    { body: textError('validating "arguments": validating root: unexpected additional properties []'),
      code: "invalid_arguments", retryable: false,
      detail: "Invalid connector arguments" },
    { body: textError('invalid input: {"query": "' + secret + '"}'), code: "invalid_arguments", retryable: false,
      detail: "Invalid connector arguments" },
    // A rule between flags names what to change. The flag's literal value is kept, any other value is not.
    { body: { error: { code: -32602, message: "max_messages and max_message_chars require include_messages=true" } },
      code: "invalid_arguments", retryable: false,
      detail: "max_messages and max_message_chars require include_messages true",
      text: /^max_messages and max_message_chars require include_messages=true$/ },
    { body: { error: { code: -32602, message: "cursor requires session=" + secret } },
      code: "invalid_arguments", retryable: false, detail: "Invalid connector arguments" },
    { body: { error: { code: -32602, message: "query=true-private-notes is invalid" } },
      code: "invalid_arguments", retryable: false, detail: "Invalid connector arguments" },
    { body: { error: { code: -32602, message: "limit needs include_messages=true." } },
      code: "invalid_arguments", retryable: false, detail: "limit needs include_messages true." },
    // A schema rule that failed is an argument error, named up to the rule and without the value sent.
    { body: textError('validating "arguments": validating root: validating /properties/body_format: enum: markdown does not equal any of: [html text]'),
      code: "invalid_arguments", retryable: false, sse: true,
      detail: 'validating "arguments". validating root. validating /properties/body_format. enum',
      text: /enum: markdown does not equal any of: \[html text\]$/ },
    { body: textError('validating "arguments": validating root: validating /properties/query: maxLength: acme renewal notes is too long'),
      code: "invalid_arguments", retryable: false,
      detail: 'validating "arguments". validating root. validating /properties/query. maxLength' },
    // The same holds behind an "Error:" prefix and when no rule name follows the path.
    { body: textError('Error: validating "arguments": validating root: validating /properties/body_format: enum: acme does not equal any of: [html text]'),
      code: "invalid_arguments", retryable: false,
      detail: 'validating "arguments". validating root. validating /properties/body_format. enum' },
    { body: textError('validating "arguments": validating root: validating /properties/query: acme renewal notes does not match the pattern'),
      code: "invalid_arguments", retryable: false,
      detail: 'validating "arguments". validating root. validating /properties/query' },
    { body: textError('validating "arguments": validating root: validating /properties/query: acme: is not allowed'),
      code: "invalid_arguments", retryable: false,
      detail: 'validating "arguments". validating root. validating /properties/query' },
    { body: textError('validating "arguments": validating root: validating /properties/query: validating /acme/renewal: enum: notes'),
      code: "invalid_arguments", retryable: false,
      detail: 'validating "arguments". validating root. validating /properties/query' },
    // A nested failure names its top-level field. A deeper pointer cannot be told from caller text, so it is not kept.
    { body: textError('validating "arguments": validating root: validating /properties/filter: validating /properties/filter/properties/state: enum: acme does not equal any of: [open closed]'),
      code: "invalid_arguments", retryable: false,
      detail: 'validating "arguments". validating root. validating /properties/filter' },
    { body: textError('validating "arguments": validating root: validating /properties/query: unexpected additional properties: acme renewal notes'),
      code: "invalid_arguments", retryable: false,
      detail: 'validating "arguments". validating root. validating /properties/query' },
    { body: textError('validating "arguments": validating root: validating acme notes: must be an object'),
      code: "invalid_arguments", retryable: false, detail: 'validating "arguments". validating root' },
    { body: textError('validating "arguments": validating root: acme renewal notes is not an object'),
      code: "invalid_arguments", retryable: false, detail: 'validating "arguments". validating root' },
    { body: textError("MCPError: Rate limit exceeded for tool get_issue_messages. Please retry after 1 seconds."),
      code: "rate_limited", retryable: true, retryAfter: 1,
      detail: "Connector rate limit exceeded. Wait 1 second before retrying, and send calls to this connector one at a time." },
    { body: textError("Too many requests, try again in 2 minutes"), code: "rate_limited", retryable: true, retryAfter: 120 },
    { body: textError("Rate limit exceeded. Please retry after 2 hours."), code: "rate_limited", retryable: true, retryAfter: 3600 },
    { body: textError("Rate limit exceeded, retry after 3 fortnights"), code: "rate_limited", retryable: true },
    { body: textError("login failed validation: password: hunter2"), code: "invalid_arguments", retryable: false,
      detail: "Invalid connector arguments" },
    { body: { result: { isError: true, content: [] } }, code: "tool_failed", retryable: false },
    { body: { result: { isError: true, content: [
      { type: "text", text: "Search failed" }, { type: "text", text: "HTTP 503 Service Unavailable" },
    ] } }, code: "upstream_error", retryable: true, status: 503 },
    { http: 502, code: "upstream_error", retryable: true },
    { http: 503, code: "upstream_error", retryable: true },
    { http: 403, code: "upstream_auth", retryable: false },
    { http: 422, code: "invalid_arguments", retryable: false },
    // The first two are production failures verbatim. The class names the outcome and the model reads the connector's own words.
    { body: textError("This workspace reached its Query Data Source usage limit, which everyone in the workspace and every connected app share. It resets in about 3 minutes."),
      code: "rate_limited", retryable: true, retryAfter: 180, text: /Wait 180 seconds before retrying/ },
    // A wait the relay cannot read still reaches the model in the connector's words.
    { body: textError("Rate limit exceeded\nTry again after 15 minutes."), code: "rate_limited", retryable: true, text: /Try again after 15 minutes\. Follow any wait stated above/ },
    // Plain text beside a parsed error still reaches the model. The error's data does not.
    { body: { result: { isError: true, content: [
      { type: "text", text: JSON.stringify({ error: { code: -32000, data: { debug: "private upstream context" } } }) },
      { type: "text", text: "board 42 is archived" },
    ] } }, code: "tool_failed", retryable: false, text: /^board 42 is archived$/ },
    // A parsed error without a detail or message keeps its other fields upstream.
    { body: textError(JSON.stringify({ error: { code: -32000, data: { debug: "private upstream context" } } })),
      code: "tool_failed", retryable: false, text: /^Connector did not provide a safe error detail$/ },
    { body: textError("This credential is not allowed to use this admin tool."), code: "permission_denied", retryable: false },
    { body: textError("parse error at line 1, col 46: syntax error: unexpected $end"),
      code: "tool_failed", retryable: false, detail: "Connector did not provide a safe error detail", text: /^parse error at line 1, col 46: syntax error: unexpected \$end$/ },
    { body: textError("Invalid arguments for tool CreateIssue: team: Required\nPass {\"team\":{\"key\":\"ENG\"}}"),
      code: "invalid_arguments", retryable: false, detail: "Invalid arguments for tool CreateIssue. team. Required", text: /team: Required\nPass \{"team"/ },
    { body: textError("500 Internal Server Error: {\"error\":\"query too broad, narrow the time range\"}"),
      code: "upstream_error", retryable: false, status: 500, detail: "Upstream connector request failed", text: /query too broad, narrow the time range/ },
    { body: textError("lookup failed: " + "x".repeat(3000)), code: "tool_failed", retryable: false, text: /^lookup failed: x+…$/ },
    { body: { result: { content: [{ type: "text", text: "cursor expired" }] } }, sse: false },
    { body: { result: { content: [{ type: "text", text: "cursor expired" }] } }, sse: true },
  ]
  const wire = (id: number) => '{"jsonrpc":"2.0", "id":' + id + ', ' + JSON.stringify(cases[id].body).slice(1)
  const event = (id: number) => ': ping\r\n\r\nevent: message\r\ndata: ' + wire(id) + '\r\n\r\n'
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url === issuer + "/token") return Response.json(token)
    if (url === issuer + "/model/info") return Response.json({ data: [] })
    assert.equal(url, issuer + "/mcp")
    const { id } = JSON.parse(String(init?.body))
    const { http, sse, bom } = cases[id]
    if (http) return new Response(null, { status: http })
    return new Response(sse ? event(id) : (bom ? "\uFEFF" : "") + wire(id), {
      headers: { "content-type": sse ? "text/event-stream" : "application/json" },
    })
  })
  const { send } = await mcpRelay(t)
  const exporter = new InMemorySpanExporter()
  const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  provider.register()
  t.after(async () => { await provider.shutdown(); trace.disable() })
  for (const [id, { code, retryable, sse, http, status, detail, text, retryAfter }] of cases.entries()) await t.test(String(id), async () => {
    exporter.reset()
    const response = await send({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "pylon-search_issues" } })
    assert.equal(response.statusCode, 200)
    if (!code) {
      assert.equal(response.body, sse ? event(id) : wire(id))
      return
    }
    assert.ok(!response.body.includes(secret))
    const payload = sse
      ? JSON.parse(response.body.split(/\r?\n/).find(line => line.startsWith("data: "))!.slice(6))
      : response.json()
    assert.equal(payload.id, id)
    assert.equal(payload.result.isError, true)
    const { error } = JSON.parse(payload.result.content[0].text)
    assert.equal(error.code, code)
    assert.equal(error.retryable, retryable)
    assert.equal(error.retry_after_seconds, retryAfter)
    if (code === "rate_limited") assert.match(error.message, /(?:Wait|wait at least) \d+ seconds? before retrying/)
    assert.equal(error.status, http ?? status)
    assert.ok(error.message.length > 0 && error.message.length <= 2000)
    if (text) assert.match(error.message, text)
    if (id === 0) assert.match(error.message, /filter_json/i)
    if (id === 1 || id === 2) assert.match(error.message, /cursor expired/i)
    const span = exporter.getFinishedSpans().find(span => span.name === "moyai.gateway.mcp_request")
    assert.ok(span)
    assert.equal(span.status.code, SpanStatusCode.ERROR)
    assert.equal(span.attributes["moyai.tool.error.type"], "mcp." + code)
    const spanDetail = String(span.attributes["moyai.tool.error.detail"])
    assert.ok(spanDetail.length > 0 && spanDetail.length <= 200)
    assert.doesNotMatch(spanDetail, /[:{}\n]/, "the span keeps the strict detail")
    if (detail) assert.equal(spanDetail, detail)
    // The runner reads the strict detail when the message is the connector's longer text.
    assert.equal(error.detail, error.message === spanDetail ? undefined : spanDetail)
    assert.doesNotMatch(payload.result.content[0].text, /private upstream context/)
    assert.ok(!JSON.stringify([span.status, span.attributes, span.events]).includes(secret))
  })
})

it("forwards SSE keepalives and progress before the matching connector error", { timeout: 10_000 }, async t => {
  const fetchActual = globalThis.fetch
  const encoder = new TextEncoder()
  const keepalive = ": ping\r\n\r\n"
  const progress = 'event: message\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\n'
  let upstream!: ReadableStreamDefaultController<Uint8Array>
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (String(input) === issuer + "/token") return Response.json(token)
    if (String(input) === issuer + "/model/info") return Response.json({ data: [] })
    if (String(input) !== issuer + "/mcp") return fetchActual(input, init)
    return new Response(new ReadableStream({ start(controller) {
      upstream = controller
      controller.enqueue(encoder.encode(keepalive))
    } }), { headers: { "content-type": "text/event-stream" } })
  })
  const { app, authorize } = await mcpRelay(t)
  const access = await authorize("pylon-sse-run")
  const origin = await app.listen({ host: "127.0.0.1", port: 0 })
  const response = await fetchActual(origin + "/api/internal/gateway/mcp", {
    method: "POST",
    headers: { authorization: "Bearer " + access.gatewayMcpToken, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "pylon-search_issues" } }),
    signal: AbortSignal.timeout(3000),
  })
  assert.equal(response.status, 200)
  const reader = response.body!.getReader()
  let body = ""
  async function readPrefix(prefix: string) {
    while (body.length < prefix.length) {
      const { done, value } = await reader.read()
      assert.ok(!done)
      body += Buffer.from(value).toString()
    }
    assert.equal(body, prefix)
  }
  await readPrefix(keepalive)
  upstream.enqueue(encoder.encode(progress))
  await readPrefix(keepalive + progress)
  upstream.enqueue(encoder.encode('event: message\r\ndata: {"jsonrpc":"2.0","id":1,"result":{"isError":true,"content":[{"type":"text","text":"cursor expired"}]}}\r\n\r\n'))
  upstream.close()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    body += Buffer.from(value).toString()
  }
  const last = body.split(/\r?\n/).filter(line => line.startsWith("data: ")).at(-1)!
  const payload = JSON.parse(last.slice(6))
  assert.equal(payload.id, 1)
  assert.equal(payload.result.isError, true)
  assert.deepEqual(JSON.parse(payload.result.content[0].text), {
    error: { code: "tool_failed", message: "cursor expired", retryable: false },
  })
})

it("classifies relayed Notion MCP failures with the upstream status on runner tool spans", { timeout: 10_000 }, async t => {
  const sentinel = "private upstream detail " + randomUUID()
  const tool = "notion-search"
  const failures = [
    ["upstream_timeout", 504],
    ["upstream_error", 502],
    ["upstream_auth", 403],
    ["upstream_connection_error", undefined],
  ] as const
  const fetchActual = globalThis.fetch
  let calls = 0
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (String(input) === issuer + "/token") return Response.json(token)
    if (String(input) === issuer + "/model/info") return Response.json({ data: [] })
    if (String(input) !== issuer + "/mcp") return fetchActual(input, init)
    assert.equal(JSON.parse(String(init?.body)).method, "tools/call")
    assert.equal(JSON.parse(String(init?.body)).params.name, tool)
    const [, status] = failures[calls++]
    if (status === 502) return new Response(null, { status })
    if (status) return Response.json({ detail: sentinel }, { status })
    throw new TypeError(sentinel, { cause: Object.assign(new Error(sentinel), { code: "ECONNREFUSED" }) })
  })
  const { app, authorize } = await mcpRelay(t)
  const access = await authorize("notion-run")
  assert.ok(access.gatewayMcpToken)
  const origin = await app.listen({ host: "127.0.0.1", port: 0 })
  const root = await mkdtemp(join(tmpdir(), "moyai-notion-acp-"))
  const path = process.env.PATH
  const harness = DEFAULT_HARNESSES.find(item => item.id === "claude-code")!
  const bridge = new AcpBridge()
  const exporter = new InMemorySpanExporter()
  const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  provider.register()
  t.after(async () => {
    await bridge.close()
    await provider.shutdown()
    trace.disable()
    if (path === undefined) delete process.env.PATH
    else process.env.PATH = path
    await rm(root, { recursive: true, force: true })
  })
  await writeFile(join(root, harness.command), `#!${process.execPath}
const send = message => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }))
let gateway
require("node:readline").createInterface({ input: process.stdin }).on("line", async line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialize") return send({ id, result: {
    protocolVersion: params.protocolVersion, agentCapabilities: { mcpCapabilities: { http: true } },
  } })
  if (method === "session/new") {
    gateway = params.mcpServers.find(server => server.name === "litellm")
    return send({ id, result: { sessionId: "native" } })
  }
  if (method === "session/prompt") {
    const name = ${JSON.stringify(tool)}
    const update = (i, value) => send({ method: "session/update", params: { sessionId: "native", update: {
      toolCallId: String(i), ...value,
    } } })
    const headers = new Headers(gateway.headers.map(({ name, value }) => [name, value]))
    headers.set("content-type", "application/json")
    for (let i = 0; i < ${failures.length}; i++) {
      update(i, { sessionUpdate: "tool_call", title: "mcp__litellm__" + name, status: "in_progress" })
      const response = await fetch(gateway.url, { method: "POST", headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: i, method: "tools/call", params: { name } }),
      })
      const rawOutput = await response.json()
      update(i, { sessionUpdate: "tool_call_update",
        status: response.ok && !rawOutput.result?.isError ? "completed" : "failed", rawOutput })
    }
    return send({ id, result: { stopReason: "end_turn" } })
  }
  send({ id, result: {} })
})
`, { mode: 0o700 })
  process.env.PATH = [root, path].filter(Boolean).join(delimiter)
  const req = RunnerTurnRequestSchema.parse({
    sessionId: "notion-session", runId: "notion-run", writerEpoch: 1, prompt: "Search Notion", harness,
    modelId: "model", gatewayBaseUrl: origin + "/api/internal/gateway/v1",
    gatewayApiKey: "<API_KEY>", gatewayMcpToken: access.gatewayMcpToken,
    attribution: { "x-moyai-user-id": "owner", "x-moyai-session-id": "notion-session",
      "x-moyai-run-id": "notion-run", "x-moyai-harness-id": harness.id },
  })
  await bridge.runTurn(req, root, AbortSignal.timeout(5000), () => {})
  assert.equal(calls, failures.length)
  const spans = exporter.getFinishedSpans()
  for (const [i, [code, status]] of failures.entries()) {
    const span = spans.find(span => span.name === "moyai.runner.tool_call" && span.attributes["moyai.tool.call_id"] === String(i))
    assert.ok(span)
    assert.equal(span.attributes["moyai.tool.error.type"], "mcp." + code)
    assert.equal(span.attributes["http.response.status_code"], status)
    assert.deepEqual(span.status, { code: SpanStatusCode.ERROR, message: status ? `HTTP ${status}: ${code}` : code })
  }
  assert.ok(!JSON.stringify(spans.map(({ attributes, status, events }) => ({ attributes, status, events }))).includes(sentinel))
})

it("discovers and calls the authorized connector without replaying the pre-consent catalog", async t => {
  const scopes: Array<string | null> = []
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url === `${issuer}/token`) return Response.json(token)
    if (url === `${issuer}/model/info`) return Response.json({ data: [] })
    assert.equal(url, `${issuer}/mcp`)
    const { id, method } = JSON.parse(String(init?.body))
    const scope = new Headers(init?.headers).get("x-mcp-servers")
    scopes.push(scope)
    const tools = scope ? [{ name: "linear-read", inputSchema: { type: "object" } }] : []
    return Response.json({ jsonrpc: "2.0", id, result: method === "tools/list" ? { tools } : { content: [] } })
  })
  const { send, caller } = await mcpRelay(t)
  const list = { jsonrpc: "2.0", id: 1, method: "tools/list" }
  assert.deepEqual((await send(list)).json().result.tools, [])
  const resume = await caller("consent-run", "linear")
  const response = await resume(list)
  assert.equal(response.statusCode, 200, response.body)
  assert.equal(response.json().result.tools[0].name, "linear-read")
  assert.equal((await resume({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "linear-read" } })).statusCode, 200)
  assert.deepEqual(scopes, [null, "linear", "linear"])
})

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
  assert.deepEqual(failed.json(), {
    error: "LiteLLM could not complete this MCP request. (HTTP 500: upstream_error)",
    code: "upstream_error",
    status: 500,
  })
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

// Shared setup for the MCP handshake retry tests: a short per-attempt deadline
// and an upstream whose replies are scripted per call.
function handshakeUpstream(t: TestContext, timeoutMs: number, answer: (call: number, init: RequestInit) => Response | Promise<Response>) {
  const previous = process.env.MOYAI_GATEWAY_MCP_INITIALIZE_TIMEOUT_MS
  process.env.MOYAI_GATEWAY_MCP_INITIALIZE_TIMEOUT_MS = String(timeoutMs)
  t.after(() => {
    if (previous === undefined) delete process.env.MOYAI_GATEWAY_MCP_INITIALIZE_TIMEOUT_MS
    else process.env.MOYAI_GATEWAY_MCP_INITIALIZE_TIMEOUT_MS = previous
  })
  const seen = { calls: 0, closed: [] as Array<string | null> }
  const fetchActual = globalThis.fetch
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init: RequestInit = {}) => {
    const url = String(input)
    if (url === `${issuer}/token`) return Response.json(token)
    if (url === `${issuer}/model/info`) return Response.json({ data: [] })
    if (url !== `${issuer}/mcp`) return fetchActual(input, init)
    if (init.method === "DELETE") {
      seen.closed.push(new Headers(init.headers).get("mcp-session-id"))
      return new Response(null, { status: 204 })
    }
    return answer(++seen.calls, init)
  })
  return seen
}

// Headers arrive, then the body stays open until the request is aborted.
function stalledReply(init: RequestInit, session: string, fail?: (controller: ReadableStreamDefaultController) => void) {
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(": connected\n\n"))
      init.signal?.addEventListener("abort", () => controller.error(init.signal!.reason), { once: true })
      fail?.(controller)
    },
  }), { headers: { "content-type": "text/event-stream", "mcp-session-id": session } })
}

const initializeRequest = { jsonrpc: "2.0", id: 1, method: "initialize" }
const initializeResult = { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "gateway", version: "1" } } }

it("retries an MCP initialize whose reply stalls after the headers", async t => {
  const exporter = new InMemorySpanExporter()
  const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  provider.register()
  t.after(async () => {
    await provider.shutdown()
    trace.disable()
  })
  const seen = handshakeUpstream(t, 60, (call, init) => call === 1 ? stalledReply(init, "stalled-session")
    // The retried reply is an SSE stream that stays open after its response.
    : new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`event: message\ndata: ${JSON.stringify(initializeResult)}\n\n`))
      },
    }), { headers: { "content-type": "text/event-stream", "mcp-session-id": "live-session" } }))
  const { send, relayLogin, runId } = await mcpRelay(t)
  const response = await send(initializeRequest)
  assert.equal(response.statusCode, 200, response.body)
  assert.deepEqual(response.json(), initializeResult)
  assert.equal(seen.calls, 2)
  assert.equal(relayLogin.open<{ id: string }>(`mcp-session:${runId}`, String(response.headers["mcp-session-id"]))?.id, "live-session",
    "the reply carries the sealed session of the attempt that succeeded")
  assert.deepEqual(seen.closed, ["stalled-session"], "the abandoned attempt's session is closed")
  const span = exporter.getFinishedSpans().find(span => span.attributes["mcp.method"] === "initialize")
  assert.ok(span)
  assert.equal(span.attributes["moyai.gateway.mcp_initialize_retry"], "upstream_timeout")
  assert.equal(span.attributes["http.response.status_code"], 200)
  assert.equal(span.status.code, SpanStatusCode.OK)
})

it("retries an MCP initialize answered with a gateway error page", async t => {
  const seen = handshakeUpstream(t, 2000, call => call === 1
    ? new Response("<html>503</html>", { status: 503, headers: { "content-type": "text/html" } })
    : Response.json(initializeResult, { headers: { "mcp-session-id": "live-session" } }))
  const { send } = await mcpRelay(t)
  const response = await send(initializeRequest)
  assert.equal(response.statusCode, 200, response.body)
  assert.deepEqual(response.json(), initializeResult)
  assert.ok(response.headers["mcp-session-id"])
  assert.equal(seen.calls, 2)
  assert.deepEqual(seen.closed, [])
})

it("retries an MCP initialize answered without a body", async t => {
  const seen = handshakeUpstream(t, 2000, call => call === 1
    ? new Response(null, { status: 204, headers: { "mcp-session-id": "empty-session" } })
    : Response.json(initializeResult))
  const { send } = await mcpRelay(t)
  const response = await send(initializeRequest)
  assert.equal(response.statusCode, 200, response.body)
  assert.deepEqual(response.json(), initializeResult)
  assert.equal(seen.calls, 2)
  assert.deepEqual(seen.closed, ["empty-session"])
})

it("bounds an MCP initialize attempt that does not observe its deadline", async t => {
  let lateAnswered = false
  const seen = handshakeUpstream(t, 60, async call => {
    if (call === 1) {
      await new Promise(resolve => setTimeout(resolve, 300))
      lateAnswered = true
    }
    return Response.json(initializeResult, { headers: { "mcp-session-id": call === 1 ? "late-session" : "live-session" } })
  })
  const { send } = await mcpRelay(t)
  const response = await send(initializeRequest)
  assert.equal(response.statusCode, 200, response.body)
  assert.equal(lateAnswered, false, "the relay does not wait for the late attempt")
  assert.equal(seen.calls, 2)
  while (!lateAnswered) await new Promise(resolve => setTimeout(resolve, 10))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(seen.closed, ["late-session"], "a session opened by the late attempt is closed")
})

it("fails an MCP initialize fast with a typed retryable error when the retry also fails", async t => {
  let dropSecond = true
  const seen = handshakeUpstream(t, 60, (call, init) => stalledReply(init, `session-${call}`, controller => {
    if (call === 2 && dropSecond) controller.error(Object.assign(new TypeError("terminated"), { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) }))
  }))
  const { send } = await mcpRelay(t)
  const started = Date.now()
  const dropped = await send(initializeRequest)
  assert.equal(dropped.statusCode, 502, dropped.body)
  assert.deepEqual(dropped.json(), {
    error: "LiteLLM could not complete this MCP request. (upstream_connection_error)",
    code: "upstream_connection_error", status: 502, retryable: true,
  })
  assert.equal(dropped.headers["mcp-session-id"], undefined)
  dropSecond = false
  seen.calls = 0
  const stalled = await send(initializeRequest)
  assert.equal(stalled.statusCode, 504, stalled.body)
  assert.deepEqual(stalled.json(), {
    error: "LiteLLM could not complete this MCP request. (upstream_timeout)",
    code: "upstream_timeout", status: 504, retryable: true,
  })
  assert.equal(seen.calls, 2, "the handshake is retried exactly once")
  assert.ok(Date.now() - started < 2000, "both failures are bounded by the handshake deadline")
  assert.deepEqual(seen.closed, ["session-1", "session-2", "session-1", "session-2"])
})

it("hands a rate-limited connector call back with the connector's retry time instead of repeating it", async t => {
  const limited = (id: number) => ({ jsonrpc: "2.0", id, result: { isError: true, content: [{
    type: "text", text: "MCPError: Rate limit exceeded for tool get_issue_messages. Please retry after 1 seconds.",
  }] } })
  let calls = 0
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url === issuer + "/token") return Response.json(token)
    if (url === issuer + "/model/info") return Response.json({ data: [] })
    assert.equal(url, issuer + "/mcp")
    const { id, params } = JSON.parse(String(init?.body))
    calls++
    if (params.name === "pylon-search_issues") return new Response(null, { status: 429, headers: { "retry-after": "7" } })
    return params.name === "pylon-get_issue"
      ? new Response("event: message\ndata: " + JSON.stringify(limited(id)) + "\n\n", { headers: { "content-type": "text/event-stream" } })
      : Response.json(limited(id))
  })
  const { send } = await mcpRelay(t)
  for (const [id, [name, status, seconds]] of ([
    ["pylon-get_issue_messages", undefined, 1], ["pylon-get_issue", undefined, 1], ["pylon-search_issues", 429, 7],
  ] as const).entries()) {
    const response = await send({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } })
    assert.equal(response.statusCode, 200)
    const data = response.body.split(/\r?\n/).find(line => line.startsWith("data: "))
    const { result } = data ? JSON.parse(data.slice(6)) : response.json()
    assert.deepEqual(JSON.parse(result.content[0].text).error, {
      code: "rate_limited", ...(status && { status }), retryable: true, retry_after_seconds: seconds,
      message: `Connector rate limit exceeded. Wait ${seconds} second${seconds === 1 ? "" : "s"} before retrying, and send calls to this connector one at a time.`,
    })
  }
  assert.equal(calls, 3, "the relay sends each call once and leaves the repeat to the model")
})

it("never retries an MCP tool call or a session-bound request", async t => {
  const seen = handshakeUpstream(t, 60, (call, init) => {
    const { id, method } = JSON.parse(String(init.body))
    if (method === "initialize" && !new Headers(init.headers).has("mcp-session-id")) {
      return Response.json({ ...initializeResult, id }, { headers: { "mcp-session-id": "live-session" } })
    }
    if (call === 2) throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) })
    return new Response("<html>503</html>", { status: 503, headers: { "content-type": "text/html" } })
  })
  const { send } = await mcpRelay(t)
  const session = String((await send(initializeRequest)).headers["mcp-session-id"])
  const call = { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "docs_search", arguments: {} } }
  const reset = await send(call)
  assert.match(reset.body, /upstream_connection_error/)
  assert.equal(seen.calls, 2)
  const unavailable = await send(call)
  assert.match(unavailable.body, /upstream_error/)
  assert.equal(seen.calls, 3)
  const bound = await send({ ...initializeRequest, id: 3 }, { "mcp-session-id": session })
  assert.equal(bound.statusCode, 503)
  assert.equal(bound.json().retryable, undefined)
  assert.equal(seen.calls, 4)
})

it("does not retry an MCP initialize after the caller disconnects", async t => {
  let aborted: (() => void) | undefined
  const upstreamAborted = new Promise<void>(resolve => { aborted = resolve })
  const seen = handshakeUpstream(t, 5000, (_call, init) => new Promise<Response>((_resolve, reject) => {
    init.signal?.addEventListener("abort", () => {
      aborted?.()
      reject(init.signal!.reason)
    }, { once: true })
  }))
  const { app, authorize } = await mcpRelay(t)
  const access = await authorize("mcp-disconnect-run")
  const origin = await app.listen({ host: "127.0.0.1", port: 0 })
  const client = new AbortController()
  const pending = fetch(origin + "/api/internal/gateway/mcp", {
    method: "POST", signal: client.signal, body: JSON.stringify(initializeRequest),
    headers: { "content-type": "application/json", authorization: `Bearer ${access.gatewayMcpToken}` },
  })
  while (!seen.calls) await new Promise(resolve => setTimeout(resolve, 5))
  client.abort()
  await assert.rejects(pending, { name: "AbortError" })
  await upstreamAborted
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(seen.calls, 1, "a disconnected caller's handshake is not retried")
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

for (const enabled of [true, false]) {
  it(`${enabled ? "comments" : "writes nothing"} while the model thinks silently before the first streamed byte${enabled ? "" : " when keepalives are disabled"}`, { timeout: 5000 }, async t => {
    const previous = process.env.MOYAI_GATEWAY_KEEPALIVE_MS
    process.env.MOYAI_GATEWAY_KEEPALIVE_MS = enabled ? "20" : "0"
    t.after(() => {
      if (previous === undefined) delete process.env.MOYAI_GATEWAY_KEEPALIVE_MS
      else process.env.MOYAI_GATEWAY_KEEPALIVE_MS = previous
    })
    const server = await createServer({ config })
    t.after(() => server.close())
    const { app, store } = server
    const login = new GatewayLogin(config, store)
    const accounts = delegated(login, store)
    const firstEvent = 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'
    const timers: ReturnType<typeof setTimeout>[] = []
    t.after(() => timers.forEach(timer => clearTimeout(timer)))
    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
      if (url === `${issuer}/token`) return Response.json(token)
      if (url === `${issuer}/model/info`) return Response.json({ data: [] })
      assert.equal(url, `${issuer}/v1/chat/completions`)
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          const timer = setTimeout(() => {
            controller.enqueue(new TextEncoder().encode(firstEvent))
            controller.close()
          }, 120)
          timers.push(timer)
          init?.signal?.addEventListener("abort", () => {
            clearTimeout(timer)
            controller.error(init.signal!.reason)
          }, { once: true })
        },
      }), { headers: { "content-type": "text/event-stream" } })
    })
    const { url, flow } = await login.begin()
    const cookie = await login.finish(flow, new URL(url).searchParams.get("state"), "code")
    const user = await login.identify(cookie)
    const session = await server.orchestrator.createSession({ userId: user.id })
    await store.updateSession(session.id, { sandboxId: "keepalive-sandbox" })
    const run = await store.createRun({
      id: "keepalive-run", sessionId: session.id, operationKey: "keepalive-op", status: "running", prompt: "think",
      initiatorUserId: user.id, initiatorSource: "web",
      harnessId: session.harnessId, modelId: session.modelId, sandboxId: "keepalive-sandbox", writerEpoch: session.writerEpoch,
      traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
    })
    const revision = (await login.account(user.id)).revision
    const capability = accounts.seal("run", {
      userId: user.id, revision, runId: run.id, expires: Date.now() + 60_000,
    })
    const res = await app.inject({
      method: "POST", url: "/api/internal/gateway/v1/chat/completions",
      headers: { authorization: `Bearer ${capability}` },
      payload: { model: session.modelId, stream: true, messages: [] },
    })
    assert.equal(res.statusCode, 200, res.body)
    if (enabled) {
      assert.ok(res.body.startsWith(": keepalive\n\n"), res.body)
      assert.ok(res.body.endsWith(firstEvent), res.body)
      assert.equal(res.body.replaceAll(": keepalive\n\n", ""), firstEvent)
    } else {
      assert.equal(res.body, firstEvent)
    }
  })
}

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

  for (const mode of ["sign-in SSE", "sign-in JSON", "sign-in during final wait", "renewal outage", "headers stalled", "first chunk stalled", "midstream stall", "empty SSE", "slow JSON"] as const) {
    it(mode === "empty SSE" ? "completes an empty upstream SSE response"
      : mode === "slow JSON" ? "does not time out a slow non-streaming model response"
      : mode === "sign-in during final wait" ? "resumes a model request when sign-in recovers during the final wait"
      : `bounds a model request when ${mode}`, { timeout: 5000 }, async t => {
      const timeoutNames = ["MOYAI_MODEL_RENEWAL_TIMEOUT_MS", "MOYAI_GATEWAY_IDLE_TIMEOUT_MS"]
      for (const name of timeoutNames) {
        const previous = process.env[name]
        process.env[name] = "30"
        t.after(() => {
          if (previous === undefined) delete process.env[name]
          else process.env[name] = previous
        })
      }
      const server = await createServer({ config })
      t.after(() => server.close())
      const { app, store } = server
      const login = new GatewayLogin(config, store)
      const accounts = delegated(login, store)
      const authError = mode === "renewal outage" ? new RenewalUnavailable() : new SignInRequired()
      const authFailure = mode.startsWith("sign-in") || mode === "renewal outage"
      const firstEvent = 'event: message_start\ndata: {"type":"message_start"}\n\n'
      let resolutions = 0
      const timers: ReturnType<typeof setTimeout>[] = []
      t.after(() => timers.forEach(timer => clearTimeout(timer)))
      let upstreamSignal: AbortSignal | null | undefined
      t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
        if (url === `${issuer}/token`) return Response.json(token)
        if (url === `${issuer}/model/info`) return Response.json({ data: [] })
        assert.equal(url, `${issuer}/v1/messages`)
        if (mode === "sign-in during final wait" && resolutions === 2) {
          return new Response(firstEvent, { headers: { "content-type": "text/event-stream" } })
        }
        if (authFailure) throw authError
        const signal = upstreamSignal = init?.signal
        if (mode === "slow JSON") {
          await new Promise<void>(resolve => timers.push(setTimeout(resolve, 100)))
          signal?.throwIfAborted()
          return new Response(new ReadableStream<Uint8Array>({
            async pull(controller) {
              await new Promise<void>(resolve => timers.push(setTimeout(resolve, 100)))
              controller.enqueue(new TextEncoder().encode('{"result":"ready"}'))
              controller.close()
            },
          }), { headers: { "content-type": "application/json" } })
        }
        if (mode === "headers stalled") {
          return new Promise<Response>((resolve, reject) => {
            signal?.addEventListener("abort", () => reject(signal.reason), { once: true })
            timers.push(setTimeout(() => resolve(new Response("late response")), 300))
          })
        }
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            if (mode === "empty SSE") return controller.close()
            if (mode === "midstream stall") controller.enqueue(new TextEncoder().encode(firstEvent))
            const timer = setTimeout(() => controller.close(), 300)
            timers.push(timer)
            signal?.addEventListener("abort", () => {
              clearTimeout(timer)
              controller.error(signal.reason)
            }, { once: true })
          },
        }), { headers: { "content-type": "text/event-stream" } })
      })

      const { url, flow } = await login.begin()
      const cookie = await login.finish(flow, new URL(url).searchParams.get("state"), "code")
      const user = await login.identify(cookie)
      const session = await server.orchestrator.createSession({ userId: user.id })
      Object.assign(session, await store.updateSession(session.id, { sandboxId: "test-sandbox" }))
      const run = await store.createRun({
        id: "stalled-run", sessionId: session.id, operationKey: "stalled-op", status: "running", prompt: "stream",
        initiatorUserId: user.id, initiatorSource: "web",
        harnessId: session.harnessId, modelId: session.modelId, sandboxId: session.sandboxId, writerEpoch: session.writerEpoch,
        traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
      })
      const revision = (await login.account(user.id)).revision
      const capability = accounts.seal("run", {
        userId: user.id, revision, runRevision: "run-revision", runId: run.id, expires: Date.now() + 60_000,
      })
      t.mock.method(AccountLogin.prototype, "resolveRunRevision", async () => {
        if (++resolutions > 2) throw new Error("Renewal exceeded its deadline.")
        if (mode === "sign-in during final wait" && resolutions === 2) return revision
        return mode === "renewal outage" ? revision : null
      })

      exporter.reset()
      const res = await app.inject({
        method: "POST", url: "/api/internal/gateway/v1/messages",
        headers: { authorization: `Bearer ${capability}` },
        payload: { model: session.modelId, stream: !["sign-in JSON", "renewal outage", "slow JSON"].includes(mode), messages: [] },
      })
      const status = mode === "sign-in JSON" ? 401 : mode === "renewal outage" ? 503
        : mode === "headers stalled" || mode === "first chunk stalled" ? 504 : 200
      const type = mode.startsWith("sign-in") ? "authentication_error" : "api_error"
      const message = authFailure ? authError.message : "The upstream model request timed out waiting for data."
      const error = { type: "error", error: { type, message } }
      assert.equal(res.statusCode, status, res.body)
      const span = exporter.getFinishedSpans().find(s => s.name === "moyai.gateway.model_request")
      if (["headers stalled", "first chunk stalled", "midstream stall"].includes(mode)) {
        const firstToken = exporter.getFinishedSpans().find(s => s.name === "moyai.gateway.first_token")
        assert.equal(firstToken?.status.code, SpanStatusCode.ERROR)
        assert.equal(firstToken?.attributes["moyai.first_token.kind"], undefined)
      }
      if (mode === "empty SSE") {
        assert.equal(res.body, "")
        assert.deepEqual(span?.events, [])
        return
      }
      if (mode === "slow JSON") {
        assert.deepEqual(res.json(), { result: "ready" })
        assert.deepEqual(span?.events, [])
        return
      }
      if (mode === "sign-in during final wait") {
        assert.equal(res.body, ": waiting for sign-in\n\n" + firstEvent)
        assert.equal(resolutions, 2)
        return
      }
      if (status === 200) {
        assert.ok(res.body.startsWith(mode === "sign-in SSE" ? ": waiting for sign-in\n\n" : firstEvent))
        assert.ok(res.body.endsWith(`event: error\ndata: ${JSON.stringify(error)}\n\n`), res.body)
      } else {
        assert.deepEqual(res.json(), error)
      }
      if (!authFailure) assert.equal(upstreamSignal?.reason?.message, message)
      assert.equal(span?.events.find(event => event.name === "exception")?.attributes?.["exception.message"], message)
    })
  }

  it("records only effort and source", async t => {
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
    // An effort picked for the run is reported as the run's, not as a model default.
    const pinned = await store.createRun({
      ...run, id: "pinned-effort-run", operationKey: "pinned-effort-op", reasoningEffort: "max",
    })
    const pinnedAccess = await gateway.runnerAccess(user.id, pinned.id, "pinned-effort-trace")
    // A request that already carries the pinned effort is still the run's choice.
    for (const requested of ["low", "max"]) {
      exporter.reset()
      const res = await app.inject({
        method: "POST", url: "/api/internal/gateway/v1/responses",
        headers: { authorization: `Bearer ${pinnedAccess.gatewayApiKey}` },
        payload: { reasoning: { effort: requested } },
      })
      assert.equal(res.statusCode, 200)
      assert.deepEqual(forwarded.reasoning, { effort: "max" })
      const span = exporter.getFinishedSpans().find(s => s.name === "moyai.gateway.model_request")
      assert.equal(span?.attributes["moyai.gateway.thinking_effort"], "max")
      assert.equal(span?.attributes["moyai.gateway.thinking_effort_source"], "run")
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
    }).then(response => response)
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
    let stream!: ReadableStreamDefaultController<Uint8Array>
    t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
      if (url === `${issuer}/token`) return Response.json(token)
      if (url === `${issuer}/model/info`) return Response.json({ data: [] })
      if (url.endsWith("/v1/messages/count_tokens")) return Response.json({ input_tokens: 3 })
      // Upstream /v1/messages — return fragmented SSE
      assert.ok(url.endsWith("/v1/messages"), `unexpected fetch url: ${url}`)
      upstreamHeaders = new Headers(init?.headers)
      const body = new ReadableStream<Uint8Array>({
        start(ctrl) {
          stream = ctrl
          ctrl.enqueue(new TextEncoder().encode(fragment1))
          ctrl.enqueue(new TextEncoder().encode(fragment2))
          ctrl.enqueue(new TextEncoder().encode(fragment3))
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
    const count = await app.inject({
      method: "POST", url: "/api/internal/gateway/v1/messages/count_tokens",
      headers: { authorization: `Bearer ${access.gatewayApiKey}` },
      payload: { model: session.modelId, messages: [{ role: "user", content: "ping" }] },
    })
    assert.equal(count.statusCode, 200, count.body)
    assert.deepEqual(count.json(), { input_tokens: 3 })
    assert.ok(!exporter.getFinishedSpans().some(s =>
      s.name === "moyai.gateway.first_token" || s.name === "moyai.run.model_first_token"))
    exporter.reset()

    const pending = app.inject({
      method: "POST", url: "/api/internal/gateway/v1/messages",
      headers: { authorization: `Bearer ${access.gatewayApiKey}`, "x-litellm-tags": "client-tag", "user-agent": "claude-code" },
      payload: { model: session.modelId, messages: [{ role: "user", content: "ping" }] },
    })
    try {
      for (let i = 0; i < 100 && !exporter.getFinishedSpans().some(s => s.name === "moyai.gateway.first_token"); i++) {
        await new Promise(resolve => setTimeout(resolve, 5))
      }
      const spans = exporter.getFinishedSpans()
      assert.ok(!spans.some(s => s.name === "moyai.gateway.model_request" || s.name === "POST /api/internal/gateway/v1/messages"))
      const earlyParent = spans.find(s => s.name === "moyai.gateway.model_request.start")
      assert.ok(earlyParent, "relay parent should be exported before the stream ends")
      const httpStart = spans.find(s => s.name === "POST /api/internal/gateway/v1/messages.start")
      assert.ok(httpStart)
      assert.equal(earlyParent.parentSpanId, httpStart.spanContext().spanId)
      for (const name of ["moyai.gateway.model_policy", "moyai.gateway.first_token", "moyai.gateway.first_text"]) {
        const child = spans.find(s => s.name === name)
        assert.ok(child, name)
        assert.equal(child.parentSpanId, earlyParent.spanContext().spanId)
      }
      assert.equal(upstreamHeaders?.get("traceparent")?.split("-")[2], earlyParent.spanContext().spanId)
    } finally {
      stream?.close()
      await pending
    }
    const res = await pending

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
    assert.equal(firstToken.parentSpanId, relaySpan.parentSpanId)
    assert.deepEqual(firstToken.attributes, {
      "moyai.session_id": session.id, "moyai.run_id": run.id, "moyai.harness_id": run.harnessId,
      "gen_ai.request.model": session.modelId, "url.path": "/v1/messages", "moyai.first_token.kind": "thinking",
    })
    assert.deepEqual(firstToken.endTime, relaySpan.events.find(event => event.name === "sse.first_content")?.time)
    const firstText = exporter.getFinishedSpans().find(s => s.name === "moyai.gateway.first_text")
    assert.deepEqual(firstText?.endTime, relaySpan.events.find(event => event.name === "sse.first_text_delta")?.time)
    assert.notDeepEqual(firstText?.endTime, firstToken.endTime)
    const modelFirst = exporter.getFinishedSpans().find(s => s.name === "moyai.run.model_first_token")
    assert.equal(modelFirst?.attributes["moyai.first_token.kind"], "thinking")
    assert.equal(modelFirst?.attributes["moyai.run_id"], run.id)
    assert.equal(modelFirst?.events[0]?.name, "model_first_token")
    assert.deepEqual(modelFirst?.startTime, firstToken.endTime)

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
    const relayStart = spans.find(span => span.name === "moyai.gateway.model_request.start")
    assert.ok(relayStart)
    assert.equal(policy.parentSpanId, relayStart.spanContext().spanId)
    assert.equal(relay.parentSpanId, relayStart.spanContext().spanId)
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

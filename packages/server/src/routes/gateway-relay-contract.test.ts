// Characterization tests for how the relay serves a session's model calls over
// HTTP: which credential it accepts, what it sends to the gateway, and how it
// maps gateway failures back to the caller. Everything is asserted at the HTTP
// boundary, with the gateway replaced by a fetch fake, so these should keep
// passing when the client code behind the routes moves to another package.
import assert from "node:assert/strict"
import { describe, it, type TestContext } from "node:test"
import Fastify from "fastify"
import { AccountLogin } from "../auth/account-login.js"
import { loadConfig } from "../config.js"
import { LiteLLMGateway } from "../gateway/litellm.js"
import { GatewayLogin } from "../gateway/login.js"
import { createServer } from "../index.js"
import { registerGatewayRelay } from "./gateway-relay.js"

const issuer = "https://relay-contract.example.test"
const publicUrl = "https://moyai-contract.example.test"
const config = {
  ...loadConfig({
    MOYAI_CHECKPOINT_STORAGE: "local",
    MOYAI_TEMPORAL_ENABLED: "false",
    MOYAI_AUTH_MODE: "litellm",
    MOYAI_PUBLIC_URL: publicUrl,
    LITELLM_API_URL: issuer,
    MOYAI_SESSION_SECRET: "contract-test-session-secret-".repeat(3),
    LITELLM_API_KEY: "sk-deployment-key-never-forwarded",
  }),
  gatewayLoginRegistration: JSON.stringify({
    issuer, gateway: issuer, callback: `${publicUrl}/auth/litellm/callback`, authorize: `${issuer}/authorize`, client_id: "contract-client",
  }),
}
const token = {
  token_type: "DPoP", access_token: "user-gateway-access", refresh_token: "user-gateway-refresh", expires_in: 600,
  user_id: "contract-user-1", user_alias: "Contract Tester", user_role: "internal_user", team_id: "contract-team",
}

type Upstream = { url: string; method: string; headers: Headers; body: unknown }

/** A signed-in user with one running turn, and a gateway whose model route answers with `respond`. */
async function relay(t: TestContext, respond: (request: Upstream) => Response | Promise<Response> = () => Response.json({ ok: true })) {
  const server = await createServer({ config })
  t.after(() => server.close())
  const { store } = server
  const gatewayLogin = new GatewayLogin(config, store)
  const login = new AccountLogin(config, store, {
    startPath: gatewayLogin.startPath, callbackPath: gatewayLogin.callbackPath, current: async () => gatewayLogin,
  })
  const gateway = new LiteLLMGateway(config, login)
  const app = Fastify()
  t.after(() => app.close())
  registerGatewayRelay(app, login, store, gateway)

  const upstream: Upstream[] = []
  let models: unknown = { data: [] }
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input)
    if (url === `${issuer}/token`) return Response.json(token)
    if (url === `${issuer}/model/info` || url === `${issuer}/v1/model/info`) return Response.json({ data: [] })
    const request = {
      url, method: init?.method ?? "GET", headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? JSON.parse(init.body) as unknown : init?.body,
    }
    upstream.push(request)
    if (url === `${issuer}/v1/models`) return Response.json(models)
    return respond(request)
  })

  const { url, flow } = await gatewayLogin.begin()
  const cookie = await gatewayLogin.finish(flow, new URL(url).searchParams.get("state"), "code")
  const user = await gatewayLogin.identify(cookie)
  const session = await server.orchestrator.createSession({ userId: user.id })
  const sandboxId = "contract-sandbox"
  await store.updateSession(session.id, { sandboxId })
  const run = await store.createRun({
    id: "contract-run", sessionId: session.id, operationKey: "contract-op", status: "running", prompt: "go",
    initiatorUserId: user.id, initiatorSource: "web",
    harnessId: session.harnessId, modelId: session.modelId, sandboxId, writerEpoch: session.writerEpoch,
    traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null,
  })
  const access = await gateway.runnerAccess(user.id, run.id, "")
  const key = access.gatewayApiKey!
  const post = (path: string, payload: unknown, headers: Record<string, string> = { authorization: `Bearer ${key}` }) =>
    app.inject({ method: "POST", url: `/api/internal/gateway${path}`, headers: { "content-type": "application/json", ...headers },
      payload: JSON.stringify(payload) })
  const listModels = (headers: Record<string, string> = { authorization: `Bearer ${key}` }) =>
    app.inject({ method: "GET", url: "/api/internal/gateway/v1/models", headers })
  return {
    app, store, login, gateway, user, session, run, key, upstream, post, listModels,
    modelCalls: () => upstream.filter(request => !request.url.endsWith("/v1/models")),
    setModels: (value: unknown) => { models = value },
  }
}

const chat = { model: "ignored-by-relay", messages: [{ role: "user", content: "ping" }] }

describe("gateway relay run credential", () => {
  it("refuses a model call without a run credential, or with one that is not a run credential", async t => {
    const { post, listModels, modelCalls, login, run, user } = await relay(t)
    const sealedForMcp = login.seal("run-mcp", { userId: user.id, revision: "r", runId: run.id, expires: Date.now() + 60_000 })
    for (const headers of [
      {}, { authorization: "Bearer not-a-credential" }, { authorization: `Basic ${Buffer.from("user:pass").toString("base64")}` }, { "x-api-key": "not-a-credential" },
      { authorization: `Bearer ${sealedForMcp}` }, { authorization: `Bearer ${config.litellmApiKey}` },
    ] as Record<string, string>[]) {
      for (const response of [await post("/v1/chat/completions", chat, headers), await post("/v1/messages", chat, headers), await listModels(headers)]) {
        assert.equal(response.statusCode, 401, response.body)
        assert.deepEqual(response.json(), { error: "Invalid run credential" })
      }
    }
    assert.equal(modelCalls().length, 0)
  })

  it("accepts the run credential as a bearer token or as x-api-key next to a placeholder bearer", async t => {
    const { post, key, modelCalls } = await relay(t)
    assert.equal((await post("/v1/chat/completions", chat, { authorization: `Bearer ${key}` })).statusCode, 200)
    assert.equal((await post("/v1/messages", chat, { "x-api-key": key })).statusCode, 200)
    assert.equal((await post("/v1/messages", chat, { authorization: "Bearer placeholder", "x-api-key": key })).statusCode, 200)
    assert.equal(modelCalls().length, 3)
  })

  it("refuses an expired run credential without calling the gateway", async t => {
    const { post, listModels, login, user, run, modelCalls, upstream } = await relay(t)
    const revision = (await login.account(user.id)).revision
    const warn = t.mock.method(console, "warn", () => {})
    const expired = login.seal("run", { userId: user.id, revision, runId: run.id, traceparent: "", expires: Date.now() - 1 })
    const before = upstream.length
    for (const response of [await post("/v1/chat/completions", chat, { authorization: `Bearer ${expired}` }), await listModels({ authorization: `Bearer ${expired}` })]) {
      assert.equal(response.statusCode, 401)
      assert.deepEqual(response.json(), { error: "Run credential expired" })
    }
    assert.equal(modelCalls().length, 0)
    assert.equal(upstream.length, before)
    assert.equal(warn.mock.callCount(), 2)
  })

  it("answers 403 once the credential's run is gone, belongs to someone else, or left its sandbox", async t => {
    const { post, login, user, run, session, store, key, modelCalls } = await relay(t)
    t.mock.method(console, "warn", () => {})
    const revision = (await login.account(user.id)).revision
    const inactive = { error: "This run is no longer active." }
    const seal = (fields: { userId?: string; runId?: string }) => login.seal("run", {
      userId: user.id, revision, runId: run.id, traceparent: "", expires: Date.now() + 60_000, ...fields,
    })
    for (const credential of [seal({ runId: "no-such-run" }), seal({ userId: "another-user" })]) {
      const response = await post("/v1/chat/completions", chat, { authorization: `Bearer ${credential}` })
      assert.equal(response.statusCode, 403, response.body)
      assert.deepEqual(response.json(), inactive)
    }
    // The sandbox was replaced after the run started.
    await store.updateSession(session.id, { sandboxId: "replacement-sandbox" })
    const moved = await post("/v1/chat/completions", chat, { authorization: `Bearer ${key}` })
    assert.equal(moved.statusCode, 403)
    assert.deepEqual(moved.json(), inactive)
    assert.equal(modelCalls().length, 0)
  })
})

describe("gateway relay model call", () => {
  it("forwards the call to the gateway as the signed-in user, pinned to the run's model", async t => {
    const { post, key, run, session, user, modelCalls } = await relay(t, () => Response.json({ id: "chatcmpl-1", choices: [] }))
    const response = await post("/v1/chat/completions", { ...chat, temperature: 0.2, tools: [{ type: "function", function: { name: "f" } }] }, {
      authorization: `Bearer ${key}`, cookie: "session=browser", "x-custom-header": "dropped", "openai-beta": "assistants=v2", accept: "application/json",
    })
    assert.equal(response.statusCode, 200, response.body)
    assert.deepEqual(response.json(), { id: "chatcmpl-1", choices: [] })
    assert.match(String(response.headers["content-type"]), /^application\/json/)
    assert.equal(response.headers["cache-control"], "no-store")

    const [sent] = modelCalls()
    assert.equal(modelCalls().length, 1)
    assert.equal(sent.url, `${issuer}/v1/chat/completions`)
    assert.equal(sent.method, "POST")
    assert.deepEqual(sent.body, {
      model: run.modelId, messages: chat.messages, temperature: 0.2, tools: [{ type: "function", function: { name: "f" } }],
    })
    // The gateway sees the user's own sign-in, never the run credential or the deployment key.
    assert.equal(sent.headers.get("authorization"), `DPoP ${token.access_token}`)
    assert.ok(sent.headers.get("dpop"))
    const everything = JSON.stringify([...sent.headers])
    assert.ok(!everything.includes(key))
    assert.ok(!everything.includes(config.litellmApiKey!))
    assert.equal(sent.headers.get("content-type"), "application/json")
    // Attribution comes from the stored run, and only allow-listed caller headers pass.
    assert.equal(sent.headers.get("x-moyai-user-id"), user.id)
    assert.equal(sent.headers.get("x-moyai-session-id"), session.id)
    assert.equal(sent.headers.get("x-litellm-session-id"), session.id)
    assert.equal(sent.headers.get("x-moyai-run-id"), run.id)
    assert.equal(sent.headers.get("x-moyai-harness-id"), run.harnessId)
    assert.equal(sent.headers.get("x-litellm-tags"), `moyai,moyai-harness:${run.harnessId},moyai-session:${session.id}`)
    assert.equal(sent.headers.get("openai-beta"), "assistants=v2")
    assert.equal(sent.headers.get("accept"), "application/json")
    assert.equal(sent.headers.get("cookie"), null)
    assert.equal(sent.headers.get("x-custom-header"), null)
  })

  it("relays each model route to the same gateway path", async t => {
    const { post, key, run, modelCalls } = await relay(t)
    const headers = { authorization: `Bearer ${key}`, "anthropic-version": "2023-06-01", "anthropic-beta": "tools-2024" }
    for (const path of ["/v1/chat/completions", "/v1/responses", "/v1/messages", "/v1/messages/count_tokens"]) {
      const response = await post(path, { model: "other", input: "x" }, headers)
      assert.equal(response.statusCode, 200, path + response.body)
      const sent = modelCalls().at(-1)!
      assert.equal(sent.url, issuer + path)
      assert.equal((sent.body as { model: string }).model, run.modelId)
      assert.equal(sent.headers.get("anthropic-version"), "2023-06-01")
      assert.equal(sent.headers.get("anthropic-beta"), "tools-2024")
    }
    assert.equal(modelCalls().length, 4)
  })

  it("refuses a body that is not a JSON object before calling the gateway", async t => {
    const { post, modelCalls } = await relay(t)
    for (const payload of [[], [chat], "text", 7, null]) {
      const response = await post("/v1/chat/completions", payload)
      assert.equal(response.statusCode, 400, JSON.stringify(payload))
      assert.deepEqual(response.json(), { error: "Expected a model request." })
    }
    assert.equal(modelCalls().length, 0)
  })

  it("only accepts POST on model routes and GET on the model list", async t => {
    const { app, key } = await relay(t)
    const headers = { authorization: `Bearer ${key}` }
    const status = async (method: "GET" | "POST" | "DELETE" | "PUT", path: string) =>
      (await app.inject({ method, url: `/api/internal/gateway${path}`, headers })).statusCode
    assert.equal(await status("GET", "/v1/chat/completions"), 404)
    assert.equal(await status("PUT", "/v1/messages"), 404)
    assert.equal(await status("POST", "/v1/models"), 404)
    assert.equal(await status("POST", "/v1/embeddings"), 404)
    const mcp = await app.inject({ method: "GET", url: "/api/internal/gateway/mcp", headers })
    assert.equal(mcp.statusCode, 405)
    assert.equal(mcp.headers.allow, "POST, DELETE")
  })

  it("answers an unknown Gemini operation with 404 before checking the credential", async t => {
    const { post, modelCalls } = await relay(t)
    const response = await post("/v1beta/models/gemini-pro:generateContent", {}, {})
    assert.equal(response.statusCode, 404)
    assert.deepEqual(response.json(), { error: "Unknown Gemini operation." })
    assert.equal(modelCalls().length, 0)
  })
})

describe("gateway relay model list", () => {
  it("lists only the run's own model, in OpenAI list format and uncached", async t => {
    const { listModels, setModels, run, upstream } = await relay(t)
    setModels({ data: [
      { id: "some-other-model", owned_by: "openai" }, { id: run.modelId, owned_by: "anthropic", litellm_params: { api_key: "sk-hidden" } },
      { id: "default" }, { id: "anthropic/*" },
    ] })
    const response = await listModels()
    assert.equal(response.statusCode, 200, response.body)
    assert.deepEqual(response.json(), { object: "list", data: [{ id: run.modelId, object: "model", owned_by: "anthropic" }] })
    assert.equal(response.headers["cache-control"], "no-store")
    const sent = upstream.find(request => request.url === `${issuer}/v1/models`)
    assert.equal(sent?.headers.get("authorization"), `DPoP ${token.access_token}`)
  })

  it("returns an empty list when the gateway does not offer the run's model", async t => {
    const { listModels, setModels } = await relay(t)
    setModels({ data: [{ id: "some-other-model", owned_by: "openai" }] })
    const response = await listModels()
    assert.equal(response.statusCode, 200, response.body)
    assert.deepEqual(response.json(), { object: "list", data: [] })
  })
})

describe("gateway relay error mapping", () => {
  const failures: { name: string; upstream: () => Response; status: number; type: string; message: string }[] = [
    {
      name: "a typed gateway error keeps its status and type",
      upstream: () => Response.json({ error: { type: "rate_limit_error", message: "Rate limit reached for team", code: "429" } }, { status: 429 }),
      status: 429, type: "rate_limit_error", message: "Rate limit reached for team",
    },
    {
      name: "a credential in the gateway's message is redacted and only its first line is kept",
      upstream: () => Response.json({ error: { message: "Key sk-abcdefgh12345678 over budget\nTraceback (most recent call last)" } }, { status: 400 }),
      status: 400, type: "api_error", message: "Key [REDACTED] over budget",
    },
    {
      name: "a FastAPI detail string is used as the message",
      upstream: () => Response.json({ detail: "Budget has been exceeded" }, { status: 403 }),
      status: 403, type: "api_error", message: "Budget has been exceeded",
    },
    {
      name: "a plain-text error page is passed as the message",
      upstream: () => new Response("upstream connect error", { status: 503 }),
      status: 503, type: "api_error", message: "upstream connect error",
    },
    {
      name: "an empty error body gets the generic message",
      upstream: () => new Response(null, { status: 500 }),
      status: 500, type: "api_error", message: "LiteLLM could not complete this model request.",
    },
  ]

  for (const failure of failures) {
    it(`maps a gateway failure to the caller's API format: ${failure.name}`, async t => {
      const { post, run, modelCalls } = await relay(t, failure.upstream)
      const logged = t.mock.method(console, "error", () => {})
      const openai = await post("/v1/chat/completions", chat)
      assert.equal(openai.statusCode, failure.status, openai.body)
      assert.deepEqual(openai.json(), { error: { message: failure.message, type: failure.type } })
      const responses = await post("/v1/responses", { input: "x" })
      assert.equal(responses.statusCode, failure.status)
      assert.deepEqual(responses.json(), { error: { message: failure.message, type: failure.type } })
      const anthropic = await post("/v1/messages", chat)
      assert.equal(anthropic.statusCode, failure.status, anthropic.body)
      assert.deepEqual(anthropic.json(), { type: "error", error: { type: failure.type, message: failure.message } })
      // One attempt each: a failed model call is not retried by the relay.
      assert.equal(modelCalls().length, 3)
      assert.deepEqual(logged.mock.calls.map(call => call.arguments[0]), ["/v1/chat/completions", "/v1/responses", "/v1/messages"].map(path =>
        `[moyai-gateway] model request failed (HTTP ${failure.status}) run=${run.id} model=${run.modelId} path=${path}: ${failure.message}`))
    })
  }

  it("never returns the raw gateway error body to the caller", async t => {
    const { post } = await relay(t, () => Response.json({
      error: { type: "auth_error", message: "Invalid token Bearer eyJhbGciOi.secret", param: "internal-deployment-7" },
      litellm_debug: { api_base: "https://internal.example.test" },
    }, { status: 400 }))
    t.mock.method(console, "error", () => {})
    const response = await post("/v1/chat/completions", chat)
    assert.equal(response.statusCode, 400)
    assert.deepEqual(response.json(), { error: { message: "Invalid token [REDACTED]", type: "auth_error" } })
    assert.ok(!response.body.includes("internal"))
  })
})

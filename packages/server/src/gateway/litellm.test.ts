import assert from "node:assert/strict"
import { after, before, describe, it } from "node:test"
import { setImmediate } from "node:timers/promises"
import { trace } from "@opentelemetry/api"
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node"
import Fastify from "fastify"
import { AccountError } from "../auth/accounts.js"
import { loadConfig, type AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { registerIntegrationRoutes } from "../routes/integrations.js"
import { internalMcpAccess } from "../runtime/delegation-access.js"
import { createCheckpointStorage } from "../runtime/storage.js"
import { LiteLLMGateway } from "./litellm.js"
import { SignInRequired, type DelegatedGatewayLogin } from "./login.js"
import type { GatewaySettings } from "./settings.js"

const config = loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", LITELLM_API_BASE: "https://gateway.example/v1", LITELLM_API_KEY: "private-test-key" })

const catalogAccount = (id: string, revision = "current", teamId = "team") => ({
  revision, user: { id, teamId, name: "User", email: "user@example.test", role: "member" as const },
})

it("singleflights in-flight policy metadata for different models at the same scope", { timeout: 5000 }, async t => {
  const gateway = new LiteLLMGateway(config)
  let resolve!: (response: Response) => void
  const pending = new Promise<Response>(done => { resolve = done })
  let begin!: () => void
  const started = new Promise<void>(done => { begin = done })
  const fetch = t.mock.method(globalThis, "fetch", () => {
    begin()
    return pending
  })
  const first = gateway.modelPolicy("first", null)
  const second = gateway.modelPolicy("second", null)
  await started
  resolve(Response.json({ data: [{ model_name: "first", model_info: { max_output_tokens: 1024 } }] }))
  assert.equal((await first)?.maxOutputTokens, 1024)
  assert.equal(await second, undefined)
  assert.equal((await gateway.modelPolicy("first", null))?.maxOutputTokens, 1024)
  assert.equal(fetch.mock.callCount(), 1)
})

it("warms cold policy in the background with a five-second deadline", { timeout: 5000 }, async t => {
  const gateway = new LiteLLMGateway(config)
  const deadline = new AbortController()
  const timeout = t.mock.method(AbortSignal, "timeout", () => deadline.signal)
  let resolve!: (response: Response) => void
  const pending = new Promise<Response>(done => { resolve = done })
  const fetch = t.mock.method(globalThis, "fetch", (url: string, init: RequestInit) => {
    assert.equal(new URL(url).pathname, "/model/info")
    assert.equal(init.signal, deadline.signal)
    return pending
  })
  const readPolicy = () => gateway.modelPolicy("chat", null, undefined, undefined, { waitForMetadata: false })
  assert.equal(await readPolicy(), undefined)
  assert.equal(await readPolicy(), undefined)
  assert.deepEqual(timeout.mock.calls.map(call => call.arguments), [[5_000]])
  resolve(Response.json({ data: [{ model_name: "chat", model_info: { max_output_tokens: 1024 } }] }))
  await gateway.modelPolicy("chat", null)
  assert.equal((await readPolicy())?.maxOutputTokens, 1024)
  assert.equal(fetch.mock.callCount(), 1)
})

it("limits a metadata waiter to one second without canceling the background warm", { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const gateway = new LiteLLMGateway(config)
  const deadline = new AbortController()
  const timeout = t.mock.method(AbortSignal, "timeout", () => deadline.signal)
  let resolve!: (response: Response) => void
  const pending = new Promise<Response>(done => { resolve = done })
  const fetch = t.mock.method(globalThis, "fetch", (_url: string, init: RequestInit) => {
    assert.equal(init.signal, deadline.signal)
    return pending
  })
  const readPolicy = () => gateway.modelPolicy("chat", null, undefined, undefined, { waitForMetadata: false })
  assert.equal(await readPolicy(), undefined)
  assert.deepEqual(timeout.mock.calls.map(call => call.arguments), [[5_000]])
  let settled = false
  const waiter = gateway.modelPolicy("chat", null).finally(() => { settled = true })
  await setImmediate()
  t.mock.timers.tick(999)
  await setImmediate()
  assert.equal(settled, false)
  t.mock.timers.tick(1)
  assert.equal(await waiter, undefined)
  assert.equal(deadline.signal.aborted, false)
  const next = gateway.modelPolicy("chat", null)
  resolve(Response.json({ data: [{ model_name: "chat", model_info: { max_output_tokens: 1024 } }] }))
  assert.equal((await next)?.maxOutputTokens, 1024)
  assert.equal((await readPolicy())?.maxOutputTokens, 1024)
  assert.equal(fetch.mock.callCount(), 1)
})

describe("gateway request identity", () => {
  it("adds deployment tags to the model catalog request without a harness tag", async t => {
    const tags: (string | null)[] = []
    const agents: (string | null)[] = []
    t.mock.method(globalThis, "fetch", async (_url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      tags.push(headers.get("x-litellm-tags"))
      agents.push(headers.get("user-agent"))
      return Response.json({ data: [] })
    })
    const build = (overrides: Partial<AppConfig> = {}) => new LiteLLMGateway({ ...loadConfig({ MOYAI_AUTH_MODE: "dev" }), ...overrides })
    const extra = { gatewayExtraRequestTags: ["env:qa", "moyai", "env:qa", "project:tools"] }
    await build(extra).listModels()
    await build({ ...extra, gatewayRequestTagsEnabled: false }).listModels()
    await build({ ...extra, litellmApiBase: "https://api.openai.com/v1" }).listModels()
    assert.deepEqual(tags, ["moyai,env:qa,project:tools", null, null])
    assert.deepEqual(agents, ["Moyai", null, null])
  })

  it("ignores removed gateway request tag env vars in loadConfig", () => {
    const parsed = loadConfig({ MOYAI_GATEWAY_EXTRA_REQUEST_TAGS: "env:qa\r\nother: header" })
    assert.deepEqual(parsed.gatewayExtraRequestTags, [])
  })
})

describe("gateway model discovery diagnostics", () => {
  const exporter = new InMemorySpanExporter()
  const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
  before(() => { provider.register() })
  after(async () => {
    await provider.shutdown()
    trace.disable()
  })

  it("records the source, class and status without exposing the cause to clients or telemetry", async (t) => {
    const warn = t.mock.method(console, "warn", () => {})
    for (const scenario of [
      { source: "local", type: "Error", status: 503 },
      { source: "upstream", type: "HTTPError", status: 429 },
      { source: "upstream", type: "TypeError", status: undefined },
    ]) {
      const detail = "sensitive diagnostic detail"
      const login = {
        account: async (id: string) => catalogAccount(id),
        request: async (_userId: string, _path: string, _init: RequestInit, _revision?: string, onUpstreamRequest?: () => void) => {
          if (scenario.source === "local") throw Object.assign(new Error(detail), { statusCode: 503 })
          onUpstreamRequest?.()
          if (scenario.status) return new Response(detail, { status: scenario.status })
          throw new TypeError(detail)
        },
      } as unknown as DelegatedGatewayLogin
      await assert.rejects(new LiteLLMGateway(config, login).listModels("user-1"), {
        message: "Could not load your LiteLLM models.", statusCode: 502,
      })
      const span = exporter.getFinishedSpans().at(-1)
      assert.equal(span?.name, "moyai.gateway.list_models")
      assert.equal(span.attributes["moyai.gateway.error_source"], scenario.source)
      assert.equal(span.attributes["error.type"], scenario.type)
      assert.equal(span.attributes["moyai.gateway.error_status"], scenario.status)
      assert.doesNotMatch(JSON.stringify(span.events), /sensitive diagnostic detail/)
      const log = warn.mock.calls.at(-1)?.arguments
      assert.deepEqual(log?.[1], { source: scenario.source, type: scenario.type, status: scenario.status })
    }
  })

  it("attributes a model lookup deadline exceeded before dispatch to local work", async (t) => {
    const controller = new AbortController()
    t.mock.method(AbortSignal, "timeout", () => controller.signal)
    const fetch = t.mock.method(globalThis, "fetch", async (_url: string | URL | Request, init?: RequestInit) => {
      init?.signal?.throwIfAborted()
      return Response.json({ data: [] })
    })
    const warn = t.mock.method(console, "warn", () => {})
    const login = {
      account: async (id: string) => catalogAccount(id),
      async request(_userId: string, _path: string, init: RequestInit, _revision?: string, onUpstreamRequest?: () => void) {
        await Promise.resolve()
        controller.abort(new DOMException("Lookup deadline exceeded", "TimeoutError"))
        onUpstreamRequest?.()
        return globalThis.fetch("https://gateway.example/v1/models", init)
      },
    } as unknown as DelegatedGatewayLogin
    await assert.rejects(new LiteLLMGateway(config, login).listModels("user-1"), {
      message: "Could not load your LiteLLM models.", statusCode: 502,
    })
    const span = exporter.getFinishedSpans().at(-1)
    assert.equal(span?.attributes["moyai.gateway.error_source"], "local")
    assert.equal(span?.attributes["error.type"], "TimeoutError")
    assert.deepEqual(warn.mock.calls.at(-1)?.arguments[1], { source: "local", type: "TimeoutError", status: undefined })
    assert.equal(fetch.mock.callCount(), 0)
  })
})

describe("gateway model metadata", () => {
  for (const [name, load] of [
    ["HTTP failure", () => new Response(null, { status: 503 })],
    ["timeout", () => { throw new DOMException("Timed out", "TimeoutError") }],
    ["empty response", () => Response.json({ data: [] })],
  ] as const) {
    it(`retries policy metadata after ${name} during startup`, async t => {
      const gateway = new LiteLLMGateway(config)
      let calls = 0
      t.mock.method(globalThis, "fetch", async (url: string) => {
        assert.equal(new URL(url).pathname, "/model/info")
        return ++calls === 1 ? load()
          : Response.json({ data: [{ model_name: "chat", model_info: { max_output_tokens: 1024 } }] })
      })
      assert.equal(await gateway.modelPolicy("chat", null), undefined)
      assert.equal((await gateway.modelPolicy("chat", null))?.maxOutputTokens, 1024)
      assert.equal((await gateway.modelPolicy("chat", null))?.maxOutputTokens, 1024)
      assert.equal(calls, 2)
    })
  }

  it("replaces expired in-flight policy metadata and keeps the replacement on late failure", { timeout: 5000 }, async t => {
    let now = Date.now()
    t.mock.method(Date, "now", () => now)
    const gateway = new LiteLLMGateway(config)
    let start!: () => void
    const started = new Promise<void>(resolve => { start = resolve })
    let finish!: (response: Response) => void
    const stalled = new Promise<Response>(resolve => { finish = resolve })
    let calls = 0
    t.mock.method(globalThis, "fetch", async () => {
      if (++calls === 1) {
        start()
        return stalled
      }
      now += 1000
      return Response.json({ data: [{ model_name: "chat", model_info: { max_output_tokens: 1024 } }] })
    })

    const original = gateway.modelPolicy("chat", null)
    await started
    now += 5 * 60_000 - 1
    const joined = gateway.modelPolicy("chat", null)
    await Promise.resolve()
    now++
    assert.equal((await gateway.modelPolicy("chat", null))?.maxOutputTokens, 1024)
    finish(Response.json({ data: [] }))
    assert.equal(await original, undefined)
    assert.equal(await joined, undefined)
    now += 5 * 60_000 - 1
    assert.equal((await gateway.modelPolicy("chat", null))?.maxOutputTokens, 1024)
    assert.equal(calls, 2)
    now++
    assert.equal((await gateway.modelPolicy("chat", null))?.maxOutputTokens, 1024)
    assert.equal(calls, 3)
  })

  it("filters only known non-chat models and caches conservative deployment capabilities", async t => {
    const count = t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
      const path = new URL(String(input)).pathname
      if (path === "/v1/models") return Response.json({ data: ["chat", "search", "unknown", "mixed"].map(id => ({ id })) })
      if (path === "/v1/model/info") return Response.json({ data: [] })
      assert.equal(path, "/model/info")
      return Response.json({ data: [
        { model_name: "chat", model_info: { mode: "chat", supports_reasoning: true, max_output_tokens: 8192 } },
        { model_name: "chat", model_info: { mode: "responses", supports_reasoning: true, max_output_tokens: 4096 } },
        { model_name: "search", model_info: { mode: "embedding" } },
        { model_name: "mixed", model_info: { mode: "image_generation" } },
        { model_name: "mixed", model_info: { supported_endpoints: ["/v1/messages"], max_tokens: 64000 } },
        { model_name: "hidden", model_info: { mode: "chat" } },
      ] })
    })
    const gateway = new LiteLLMGateway(config)
    const [models, policy] = await Promise.all([gateway.listModels(), gateway.modelPolicy("chat")])
    assert.deepEqual(models.map(model => model.id), ["chat", "unknown", "mixed"])
    assert.deepEqual(policy, { reasoningEffort: "medium", maxOutputTokens: 4096 })
    assert.equal(await gateway.modelPolicy("mixed"), undefined)
    assert.deepEqual(await gateway.directModelMetadata("chat"), { nonChat: ["search"], policy })
    assert.equal(count.mock.calls.filter(call => new URL(String(call.arguments[0])).pathname === "/model/info").length, 1)
  })

  it("derives per-model effort levels from declared lists and capability flags", async t => {
    t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
      const path = new URL(String(input)).pathname
      if (path === "/v1/models") return Response.json({ data: [{ id: "declared" }] })
      if (path === "/v1/model/info") return Response.json({ data: [] })
      assert.equal(path, "/model/info")
      return Response.json({ data: [
        { model_name: "declared", model_info: { mode: "chat", supports_reasoning: true, reasoning_effort_levels: ["high", "low", "none", "xhigh"] } },
        { model_name: "flagged", model_info: { mode: "chat", supports_reasoning: true, supports_minimal_reasoning_effort: true, supports_xhigh_reasoning_effort: true } },
        { model_name: "adaptive", model_info: { mode: "chat", supports_adaptive_thinking: true } },
        { model_name: "plain", model_info: { mode: "chat" } },
        { model_name: "split", model_info: { mode: "chat", supports_reasoning: true, reasoning_effort_levels: ["low", "medium"] } },
        { model_name: "split", model_info: { mode: "chat", supports_reasoning: true, reasoning_effort_levels: ["medium", "high"] } },
      ] })
    })
    const gateway = new LiteLLMGateway(config)
    assert.deepEqual(await gateway.supportedEfforts("declared"), ["low", "high", "xhigh"])
    assert.deepEqual(await gateway.supportedEfforts("flagged"), ["minimal", "low", "medium", "high", "xhigh"])
    assert.deepEqual(await gateway.supportedEfforts("adaptive"), ["low", "medium", "high", "max"])
    // Adaptive-only models keep a policy so a pinned session effort has a vehicle.
    assert.deepEqual(await gateway.modelPolicy("adaptive"),
      { reasoningEffort: undefined, adaptiveThinking: true, maxOutputTokens: undefined })
    const adaptive = { maxOutputTokens: undefined, adaptiveThinking: true, reasoningEffort: "max", reasoningEffortPinned: true }
    assert.deepEqual(await gateway.modelPolicy("adaptive", undefined, undefined, "max"), adaptive)
    assert.deepEqual((await gateway.directModelMetadata("adaptive", "max"))?.policy, adaptive)
    assert.equal((await gateway.directModelMetadata("declared", "max"))?.policy?.reasoningEffortPinned, undefined)
    assert.equal((await gateway.modelPolicy("split", undefined, undefined, "low"))?.reasoningEffortPinned, undefined)
    assert.equal((await gateway.modelPolicy("declared"))?.reasoningEffort, undefined)
    assert.deepEqual(await gateway.supportedEfforts("plain"), [])
    assert.equal(await gateway.supportedEfforts("unknown"), undefined)
    // Only levels every deployment of a group accepts can be offered.
    assert.deepEqual(await gateway.supportedEfforts("split"), ["medium"])
  })

  it("scopes metadata by caller and sign-in revision and preserves the list if metadata is unavailable", async () => {
    const metadataCalls: string[] = []
    const login = {
      account: async (id: string, revision?: string) => catalogAccount(id, revision),
      request: async (userId: string, path: string, _init: RequestInit, revision?: string) => {
        if (path === "/v1/models") return Response.json({ data: [{ id: "shared" }] })
        if (path === "/v1/model/info") return Response.json({ data: [] })
        metadataCalls.push(`${userId}:${revision}`)
        if (revision === "old") return new Response("Not found", { status: 404 })
        return Response.json({ data: [{ model_name: "shared", model_info: {
          mode: userId === "user-a" ? "embedding" : "chat", supports_reasoning: false, max_output_tokens: 1024,
        } }] })
      },
    } as unknown as DelegatedGatewayLogin
    const gateway = new LiteLLMGateway(config, login)
    assert.deepEqual(await gateway.listModels("user-a"), [])
    assert.deepEqual((await gateway.listModels("user-b")).map(model => model.id), ["shared"])
    assert.deepEqual(await gateway.modelPolicy("shared", "user-b", "current"), { maxOutputTokens: 1024, reasoningEffort: undefined })
    assert.deepEqual((await gateway.listModels("user-a", "old")).map(model => model.id), ["shared"])
    assert.equal(await gateway.modelPolicy("shared", "user-a", "old"), undefined)
    assert.deepEqual(metadataCalls, ["user-a:current", "user-b:current", "user-a:old", "user-a:old"])
  })
})

describe("gateway model catalog cache", () => {
  it("drops cached and in-flight lists after a model change, for one person or everyone", async () => {
    let ids = ["old"]
    let release: (() => void) | undefined
    const calls: string[] = []
    const login = {
      account: async (id: string, revision?: string) => catalogAccount(id, revision),
      request: async (userId: string, path: string) => {
        if (path !== "/v1/models") return Response.json({ data: [] })
        calls.push(userId)
        const data = ids.map(id => ({ id }))
        if (release === undefined && userId === "slow") await new Promise<void>(resolve => { release = resolve })
        return Response.json({ data })
      },
    } as unknown as DelegatedGatewayLogin
    const gateway = new LiteLLMGateway(config, login)
    const list = async (user: string) => (await gateway.listModels(user)).map(model => model.id)
    assert.deepEqual(await list("user-a"), ["old"])
    assert.deepEqual(await list("user-b"), ["old"])
    ids = ["old", "new"]
    assert.deepEqual(await list("user-a"), ["old"], "served from the short cache")
    gateway.forgetModelCatalogs("user-a")
    assert.deepEqual(await list("user-a"), ["old", "new"])
    assert.deepEqual(await list("user-b"), ["old"], "another person's list is left alone")
    gateway.forgetModelCatalogs()
    assert.deepEqual(await list("user-b"), ["old", "new"])

    // A load that started before the change must not be handed to later callers or cached.
    ids = ["stale"]
    const early = list("slow")
    // The mocked request is reached in a few microtasks, so yielding without timers is enough.
    for (let turn = 0; turn < 100 && !release; turn++) await Promise.resolve()
    assert.ok(release, "the first load is waiting on the gateway")
    ids = ["fresh"]
    gateway.forgetModelCatalogs()
    assert.deepEqual(await list("slow"), ["fresh"])
    release()
    assert.deepEqual(await early, ["stale"])
    assert.deepEqual(await list("slow"), ["fresh"])
  })

  it("reports a failed discovery instead of default models when the caller needs the real list", async t => {
    const gateway = new LiteLLMGateway(loadConfig({ LITELLM_API_BASE: "https://gateway.example.test/v1", LITELLM_API_KEY: "sk-test" }))
    let models: Array<{ id: string }> | undefined
    t.mock.method(globalThis, "fetch", async () => models ? Response.json({ data: models }) : new Response(null, { status: 500 }))
    assert.ok((await gateway.listModels()).length)
    await assert.rejects(gateway.listModels(undefined, undefined, undefined, { fallback: false }), /Unable to load models/)
    models = []
    assert.deepEqual(await gateway.listModels(undefined, undefined, undefined, { fallback: false }), [])
  })

  it("does not cache a catalog fallback when its metadata waiter times out", { timeout: 5000 }, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    let resolveMetadata!: (response: Response) => void
    const metadata = new Promise<Response>(resolve => { resolveMetadata = resolve })
    const request = t.mock.fn(async (_id: string, path: string) => {
      if (path === "/model/info") return metadata
      assert.equal(path, "/v1/models")
      return Response.json({ data: [{ id: "chat" }, { id: "search" }] })
    })
    const login = { account: async (id: string) => catalogAccount(id), request } as unknown as DelegatedGatewayLogin
    const gateway = new LiteLLMGateway(config, login)
    const list = () => gateway.listModels("user", "current", "sender", { includeAutoRouterLabels: false })
    assert.equal(await gateway.modelPolicy("chat", "user", "current", undefined, { waitForMetadata: false }), undefined)
    const first = list()
    await setImmediate()
    t.mock.timers.tick(1000)
    assert.deepEqual((await first).map(model => model.id), ["chat", "search"])
    resolveMetadata(Response.json({ data: [{ model_name: "search", model_info: { mode: "embedding" } }] }))
    assert.deepEqual((await list()).map(model => model.id), ["chat"])
    assert.deepEqual((await list()).map(model => model.id), ["chat"])
    assert.deepEqual(request.mock.calls.map(call => call.arguments[1]), ["/model/info", "/v1/models", "/v1/models"])
  })

  it("deduplicates concurrent loads, skips auto-router enrichment for membership, and filters non-chat models", async t => {
    const paths: string[] = []
    let release!: () => void
    let onStart!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    const started = new Promise<void>(resolve => { onStart = resolve })
    const account = t.mock.fn(async (id: string) => catalogAccount(id))
    const login = {
      account,
      async request(_id: string, path: string) {
        paths.push(path)
        if (path === "/model/info") return Response.json({ data: [{ model_name: "search", model_info: { mode: "embedding" } }] })
        if (path === "/v1/model/info") return Response.json({ data: [{ model_name: "chat", litellm_params: { model: "auto_router/route" } }] })
        assert.equal(path, "/v1/models")
        onStart()
        await pending
        return Response.json({ data: [{ id: "chat" }, { id: "search" }] })
      },
    } as unknown as DelegatedGatewayLogin
    const gateway = new LiteLLMGateway(config, login)
    const membership = () => gateway.listModels("user", "sender-revision", "sender", { includeAutoRouterLabels: false })
    const first = membership()
    await started
    const second = membership()
    await setImmediate()
    release()
    const [models, shared] = await Promise.all([first, second])
    assert.deepEqual(models.map(model => model.id), ["chat"])
    assert.deepEqual(shared, models)
    assert.equal(shared[0].isAutoRouter, undefined)
    assert.deepEqual(await membership(), models)
    assert.deepEqual(paths, ["/v1/models", "/model/info"])
    assert.equal(account.mock.callCount(), 3)
    assert.equal((await gateway.listModels("user", "sender-revision", "sender"))[0].isAutoRouter, true)
    assert.deepEqual(paths, ["/v1/models", "/model/info", "/v1/models", "/v1/model/info"])
  })

  it("refreshes after expiry or a user, team, grant, or connection change and never reuses a rejected lookup", async t => {
    let now = Date.now()
    t.mock.method(Date, "now", () => now)
    t.mock.method(console, "warn", () => {})
    let revision = "grant-1", team = "team-1", connectionRevision = "connection-1"
    let revoked = false, unavailable = false
    const requests = t.mock.fn(async (_id: string, path: string) => {
      if (path === "/model/info") return Response.json({ data: [] })
      assert.equal(path, "/v1/models")
      return unavailable ? new Response(null, { status: 503 }) : Response.json({ data: [] })
    })
    const login = {
      account: async (id: string) => {
        if (revoked) throw new SignInRequired()
        return catalogAccount(id, revision, team)
      },
      request: requests,
    } as unknown as DelegatedGatewayLogin
    const settings = { current: async () => ({ url: "https://gateway.example", revision: connectionRevision }) } as unknown as GatewaySettings
    const gateway = new LiteLLMGateway(config, login, settings)
    const count = () => requests.mock.calls.filter(call => call.arguments[1] === "/v1/models").length
    assert.deepEqual(await gateway.listModels("user"), [])
    now += 29_999
    await gateway.listModels("user")
    assert.equal(count(), 1)
    now++
    await gateway.listModels("user")
    assert.equal(count(), 2)
    revision = "grant-2"
    await gateway.listModels("user")
    team = "team-2"
    await gateway.listModels("user")
    await gateway.listModels("other-user")
    connectionRevision = "connection-2"
    await gateway.listModels("other-user")
    assert.equal(count(), 6)

    revoked = true
    await assert.rejects(gateway.listModels("other-user"), SignInRequired)
    assert.equal(count(), 6)
    revoked = false
    unavailable = true
    await assert.rejects(gateway.listModels("new-user"), { statusCode: 502 })
    unavailable = false
    assert.deepEqual(await gateway.listModels("new-user"), [])
    assert.equal(count(), 8)
  })
})

describe("auto router discovery", () => {
  it("marks model groups backed by auto_router deployments via /v1/model/info", async (t) => {
    const paths: string[] = []
    t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
      const url = String(input)
      paths.push(url)
      if (url === "https://gateway.example/v1/models") {
        return Response.json({ data: [{ id: "smart-router", owned_by: "openai" }, { id: "gpt-6.2-sol", owned_by: "openai" }] })
      }
      if (url === "https://gateway.example/v1/model/info") {
        return Response.json({ data: [
          { model_name: "smart-router", litellm_params: { model: "auto_router/complexity_router" } },
          { model_name: "gpt-6.2-sol", litellm_params: { model: "openai/gpt-6.2-sol" } },
        ] })
      }
      throw new Error(`unexpected request ${url}`)
    })
    const models = await new LiteLLMGateway(config).listModels()
    assert.deepEqual(models, [
      { id: "smart-router", provider: "openai", ownedBy: "openai", isAutoRouter: true },
      { id: "gpt-6.2-sol", provider: "openai", ownedBy: "openai" },
    ])
    assert.deepEqual(paths.sort(), ["https://gateway.example/model/info", "https://gateway.example/v1/model/info", "https://gateway.example/v1/models"])
  })

  it("falls back to conventional auto-router names when model info is unavailable", async (t) => {
    t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
      const url = String(input)
      if (url === "https://gateway.example/v1/models") {
        return Response.json({ data: [{ id: "auto_router/dev", owned_by: "openai" }, { id: "smart-router", owned_by: "openai" }] })
      }
      return new Response("Forbidden", { status: 403 })
    })
    const models = await new LiteLLMGateway(config).listModels()
    assert.deepEqual(models.map(m => [m.id, m.isAutoRouter ?? false]), [["auto_router/dev", true], ["smart-router", false]])
  })

  it("never fails the model listing because auto-router metadata failed", async (t) => {
    let metadataAvailable = false
    const fetch = t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
      const url = String(input)
      if (url === "https://gateway.example/v1/models") {
        return Response.json({ data: [{ id: "gpt-6.2-sol", owned_by: "openai" }] })
      }
      if (metadataAvailable) return Response.json({ data: [] })
      throw new Error("model info exploded")
    })
    const gateway = new LiteLLMGateway(config)
    assert.deepEqual(await gateway.listModels(), [{ id: "gpt-6.2-sol", provider: "openai", ownedBy: "openai" }])
    metadataAvailable = true
    await gateway.listModels()
    await gateway.listModels()
    assert.equal(fetch.mock.calls.filter(call => String(call.arguments[0]).endsWith("/v1/models")).length, 2)
  })
})

describe("gateway MCP registry", () => {
  it("reads the remote connector catalog and degrades to undefined without one", async (t) => {
    const paths: string[] = []
    const fetch = t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
      paths.push(String(input))
      return Response.json({ servers: [{ name: "GitHub", category: "Developer tools", icon: "github", url: "https://api.example/mcp", auth_type: "oauth2" }] })
    })
    assert.deepEqual(await new LiteLLMGateway(config).listMcpCatalog(), [
      { name: "GitHub", category: "Developer tools", icon: "github", url: "https://api.example/mcp", authType: "oauth2" },
    ])
    assert.deepEqual(paths, ["https://gateway.example/v1/mcp/discover?deployment_mode=remote"])
    fetch.mock.mockImplementation(async () => new Response("Not found", { status: 404 }))
    assert.equal(await new LiteLLMGateway(config).listMcpCatalog(), undefined)
    fetch.mock.mockImplementation(async () => { throw new Error("gateway down") })
    assert.equal(await new LiteLLMGateway(config).listMcpCatalog(), undefined)
    fetch.mock.mockImplementation(async () => Response.json({ detail: "unexpected" }))
    assert.equal(await new LiteLLMGateway(config).listMcpCatalog(), undefined)
    fetch.mock.mockImplementation(async () => { throw new AccountError("Sign in with your password.", 403) })
    assert.equal(await new LiteLLMGateway(config).listMcpCatalog(), undefined)
    fetch.mock.mockImplementation(async () => { throw new SignInRequired() })
    assert.equal(await new LiteLLMGateway(config).listMcpCatalog(), undefined)
  })

  it("distinguishes an empty registry from a failed request", async (t) => {
    t.mock.method(globalThis, "fetch", async () => Response.json([]))
    assert.deepEqual(await new LiteLLMGateway(config).listMcpServers(), [])
  })

  it("falls back to the alternate endpoint and accepts a wrapped list", async (t) => {
    const paths: string[] = []
    t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
      paths.push(String(input))
      if (paths.length === 1) return new Response("Not found", { status: 404 })
      return Response.json({ data: [{ server_id: "docs", alias: "Documentation", transport: "http" }] })
    })
    assert.deepEqual(await new LiteLLMGateway(config).listMcpServers(), [{ id: "docs", name: "Documentation", transport: "http" }])
    assert.deepEqual(paths, ["https://gateway.example/v1/mcp/server", "https://gateway.example/mcp/server"])
  })

  it("discovers logos from mcp_info and flags servers awaiting a user connection", async (t) => {
    t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
      const url = String(input)
      if (url === "https://gateway.example/v1/mcp/server") return Response.json([
        { server_id: "linear", alias: "linear", auth_type: "oauth2", oauth2_flow: "authorization_code",
          mcp_info: { logo_url: "/ui/assets/logos/linear.svg" } },
        { server_id: "docs", alias: "docs", mcp_info: { logo_url: "javascript:alert(1)" } },
        { server_id: "notion", alias: "notion", auth_type: "oauth2", oauth2_flow: "authorization_code",
          mcp_info: { logo_url: "https://logos.example/notion.png" } },
        { server_id: "crm", alias: "crm", is_byok: true, has_user_credential: false },
      ])
      if (url === "https://gateway.example/v1/mcp/user-credentials") return Response.json([
        { server_id: "notion", credential_type: "oauth2", has_credential: true },
      ])
      throw new Error("unexpected request: " + url)
    })
    assert.deepEqual(await new LiteLLMGateway(config).listMcpServers(), [
      { id: "linear", name: "linear", logoUrl: "https://gateway.example/ui/assets/logos/linear.svg", userConnection: "needed" },
      { id: "docs", name: "docs" },
      { id: "notion", name: "notion", logoUrl: "https://logos.example/notion.png", userConnection: "connected" },
      { id: "crm", name: "crm", byok: true, userConnection: "needed" },
    ])
  })

  it("keeps the gateway path prefix when resolving gateway-relative logos", async (t) => {
    const prefixed = loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", LITELLM_API_BASE: "https://gateway.example/litellm/v1", LITELLM_API_KEY: "private-test-key" })
    t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
      const url = String(input)
      if (url === "https://gateway.example/litellm/v1/mcp/server") return Response.json([
        { server_id: "docs", alias: "docs", mcp_info: { logo_url: "/ui/assets/logos/docs.svg" } },
      ])
      throw new Error("unexpected request: " + url)
    })
    assert.deepEqual(await new LiteLLMGateway(prefixed).listMcpServers(), [
      { id: "docs", name: "docs", logoUrl: "https://gateway.example/litellm/ui/assets/logos/docs.svg" },
    ])
  })

  it("claims nothing about connections when the credential list is unavailable", async (t) => {
    t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
      const url = String(input)
      if (url === "https://gateway.example/v1/mcp/server") return Response.json([
        { server_id: "linear", alias: "linear", auth_type: "oauth2", oauth2_flow: "authorization_code" },
      ])
      return new Response("Not found", { status: 404 })
    })
    assert.deepEqual(await new LiteLLMGateway(config).listMcpServers(), [{ id: "linear", name: "linear" }])
  })

  it("rejects malformed responses instead of showing an empty registry", async (t) => {
    t.mock.method(globalThis, "fetch", async () => Response.json({ data: [null, { message: "unexpected response" }] }))
    await assert.rejects(new LiteLLMGateway(config).listMcpServers(), /MCP registry unavailable/)
  })

  it("returns a retryable, sanitized API error when the gateway is unavailable", async (t) => {
    t.mock.method(globalThis, "fetch", async () => { throw new Error("private-test-key: upstream details") })
    const app = Fastify()
    registerIntegrationRoutes(app, config, {} as Store, new LiteLLMGateway(config))
    try {
      const response = await app.inject({ method: "GET", url: "/api/integrations/mcps" })
      assert.equal(response.statusCode, 502)
      assert.match(response.json().error, /Could not load MCP servers/)
      assert.doesNotMatch(response.body, /private-test-key|upstream details/)
    } finally {
      await app.close()
    }
  })
})

describe("internal sandbox callback URL", () => {
  const login = {
    publicUrl: "https://moyai.example.test",
    account: async (userId: string) => ({
      revision: "rev-1",
      user: { id: userId, email: "u@example.test", name: "User", role: "member" as const, teamId: null },
    }),
    seal: (purpose: string) => `sealed-${purpose}`,
  } as unknown as DelegatedGatewayLogin

  it("omits delegated automation tools for an SSO owner in personal-key mode", async () => {
    const sso = { ...login, account: async () => ({ revision: "rev", user: { subject: "member" } }) } as unknown as DelegatedGatewayLogin
    const settings = { current: async () => ({ method: "personal-key" }) } as unknown as GatewaySettings
    const gateway = new LiteLLMGateway(config, sso, settings)
    await assert.rejects(gateway.runnerAccess("member", "run", "trace", false, undefined, undefined, "automation"), SignInRequired)
    await assert.rejects(gateway.runnerAccess("member", "run", "trace", false, undefined, undefined, "inherited"), SignInRequired)
    await assert.rejects(gateway.runnerAccess("member", "run", "trace", false, undefined, undefined, "task"), { statusCode: 403 })
    await assert.rejects(gateway.runnerAccess("member", "run", "trace", true), { statusCode: 403 })
  })

  it("mints a task-scoped MCP token for an inherited child-turn grant", async () => {
    const account = { ...login, seal: (purpose: string, value: unknown) => purpose === "run-mcp" ? JSON.stringify(value) : purpose } as unknown as DelegatedGatewayLogin
    const gateway = new LiteLLMGateway(config, account)
    const access = await gateway.runnerAccess("member", "run", "trace", false, undefined, undefined, "inherited")
    const grant = JSON.parse(access.gatewayMcpToken!)
    assert.equal(grant.task, true)
    assert.equal(grant.userId, "member")
    assert.equal(access.skills, undefined)
    assert.equal(access.gatewayImageToken, undefined)
  })

  it("keeps personal-key connector wakes scoped to the requested server", async () => {
    const settings = { current: async () => ({ method: "personal-key" }), personal: async () => ({}) } as unknown as GatewaySettings
    const account = { ...login, seal: (purpose: string, value: unknown) => purpose === "run-mcp" ? JSON.stringify(value) : purpose }
    const gateway = new LiteLLMGateway({ ...config, authMode: "accounts" }, account, settings)
    const wake = await gateway.runnerAccess("member", "run", "trace", false, undefined, undefined, { connectorId: "calendar" })
    const grant = JSON.parse(wake.gatewayMcpToken!)
    assert.equal(grant.connectorId, "calendar")
    assert.equal(grant.perUser, true)
    assert.equal(wake.skills, undefined)
  })

  it("never offers image generation with a deployment key", async () => {
    const local = new LiteLLMGateway(config)
    assert.equal((await local.runnerAccess("member", "run", "trace", true)).gatewayImageToken, undefined)
    const deploymentGateway = new LiteLLMGateway(config, login)
    assert.equal((await deploymentGateway.runnerAccess("member", "run", "trace", true)).gatewayImageToken, undefined)
  })

  it("uses MOYAI_INTERNAL_URL for sandbox relay, delegation, and checkpoint callbacks when set", async () => {
    const internalConfig = loadConfig({
      MOYAI_CHECKPOINT_STORAGE: "local",
      MOYAI_AUTH_MODE: "accounts",
      MOYAI_PUBLIC_URL: "https://moyai.example.test",
      MOYAI_INTERNAL_URL: "http://moyai-v2.moyai.svc.cluster.local:8787/",
      MOYAI_SESSION_SECRET: "a".repeat(32),
      OPENSANDBOX_DOMAIN: "opensandbox.devin.svc.cluster.local",
    })
    const access = await new LiteLLMGateway(internalConfig, login).runnerAccess("user-1", "run-1", "00-trace-span-01")
    assert.equal(access.gatewayBaseUrl, "http://moyai-v2.moyai.svc.cluster.local:8787/api/internal/gateway/v1")
    assert.equal(internalMcpAccess(internalConfig, "delegation", {
      runId: "run-1", sessionId: "sess-1", userId: "user-1", sandboxId: "sbx-1", writerEpoch: 1,
    }).url, "http://moyai-v2.moyai.svc.cluster.local:8787/api/internal/delegation/run-1")
    const uploadUrl = await createCheckpointStorage(internalConfig).getUploadUrl("sess-1/cp.tar.gz")
    assert.ok(uploadUrl.startsWith("http://moyai-v2.moyai.svc.cluster.local:8787/api/internal/checkpoints/"))
  })

  it("falls back to MOYAI_PUBLIC_URL when MOYAI_INTERNAL_URL is unset", async () => {
    const fallbackConfig = loadConfig({
      MOYAI_CHECKPOINT_STORAGE: "local",
      MOYAI_AUTH_MODE: "accounts",
      MOYAI_PUBLIC_URL: "https://moyai.example.test/",
      MOYAI_SESSION_SECRET: "a".repeat(32),
      OPENSANDBOX_DOMAIN: "opensandbox.devin.svc.cluster.local",
    })
    const access = await new LiteLLMGateway(fallbackConfig, login).runnerAccess("user-1", "run-1", "00-trace-span-01")
    assert.equal(access.gatewayBaseUrl, "https://moyai.example.test/api/internal/gateway/v1")
    assert.equal(internalMcpAccess(fallbackConfig, "delegation", {
      runId: "run-1", sessionId: "sess-1", userId: "user-1", sandboxId: "sbx-1", writerEpoch: 1,
    }).url, "https://moyai.example.test/api/internal/delegation/run-1")
  })
})

describe("gateway MCP connector OAuth endpoints", () => {
  const loginFor = (handler: (path: string, init: RequestInit) => Response | Promise<Response>) => ({
    gatewayUiRoot: "https://gateway.example/prefix",
    connectorRequest: async (_userId: string, path: string, init: RequestInit = {}) => handler(path, init),
    request: async (_userId: string, path: string, init: RequestInit = {}) => handler(path, init),
  }) as unknown as DelegatedGatewayLogin

  it("keeps the gateway's auth_type on listed MCP servers", async () => {
    const login = loginFor(() => Response.json([
      { server_id: "linear-1", alias: "Linear", url: "https://gateway.example/mcp", transport: "http", auth_type: "oauth2", oauth2_flow: "authorization_code" },
      { server_id: "docs-1", alias: "Docs" },
    ]))
    const servers = await new LiteLLMGateway(config, login).listMcpServers("user-1")
    assert.deepEqual(servers.map(server => server.authType), ["oauth2", undefined])
  })

  it("reads this user's credential status and treats missing endpoints as unknown", async () => {
    const paths: string[] = []
    const login = loginFor(path => {
      paths.push(path)
      return path.includes("missing")
        ? new Response("not found", { status: 404 })
        : Response.json({ has_credential: true, is_expired: false, connected_at: "2026-12-17T00:00:00Z" })
    })
    const gateway = new LiteLLMGateway(config, login)
    const status = await gateway.mcpAuthStatus("user-1", "linear/1")
    assert.equal(status?.has_credential, true)
    assert.equal(await gateway.mcpAuthStatus("user-1", "missing"), null)
    assert.equal(paths[0], "/v1/mcp/server/linear%2F1/oauth-user-credential/status")
  })

  const authorizeParams = { redirectUri: "https://app.example/cb", state: "state-1", codeChallenge: "challenge" }

  it("sends the browser straight to the provider with the link the gateway returns for this user", async () => {
    const requests: Array<{ path: string; init: RequestInit }> = []
    const login = loginFor((path, init) => {
      requests.push({ path, init })
      return Response.json({ authorization_url: "https://provider.example/authorize?state=handle" })
    })
    const location = await new LiteLLMGateway(config, login).mcpAuthorizeLocation("user-1", "linear/1", authorizeParams)
    assert.equal(location, "https://provider.example/authorize?state=handle")
    assert.equal(requests.length, 1)
    assert.equal(requests[0]!.path, "/v1/mcp/server/oauth/linear%2F1/authorize")
    assert.equal(requests[0]!.init.method, "POST")
    assert.deepEqual(JSON.parse(String(requests[0]!.init.body)), {
      redirect_uri: "https://app.example/cb",
      state: "state-1",
      code_challenge: "challenge",
    })
  })

  it("uses the gateway sign-in when the link would return the browser to an address only this server can reach", async () => {
    for (const [callback, direct] of [["https://gateway.example/callback", true], ["http://litellm.internal:4000/callback", false]] as const) {
      const login = loginFor((path, init) => init.method === "POST"
        ? Response.json({ authorization_url: "https://provider.example/authorize?state=handle", callback_url: callback })
        : Response.json({ has_credential: false }))
      const location = new URL(await new LiteLLMGateway(config, login).mcpAuthorizeLocation("user-1", "linear-1", authorizeParams))
      assert.equal(location.origin, direct ? "https://provider.example" : "https://gateway.example")
      assert.equal(location.pathname, direct ? "/authorize" : "/prefix/sso/key/generate")
    }
  })

  for (const status of [400, 404, 405, 503]) {
    it(`falls back to the gateway sign-in when the gateway cannot return the link (${status})`, async () => {
      const login = loginFor((path, init) => {
        if (init.method === "POST") return new Response("unavailable", { status })
        assert.ok(path.endsWith("/oauth-user-credential/status"))
        return Response.json({ has_credential: false })
      })
      const signIn = new URL(await new LiteLLMGateway(config, login).mcpAuthorizeLocation("user-1", "linear-1", authorizeParams))
      assert.equal(signIn.origin + signIn.pathname, "https://gateway.example/prefix/sso/key/generate")
      const returnTo = signIn.searchParams.get("return_to")!
      assert.match(returnTo, /^\/prefix\//)
      const url = new URL(returnTo, signIn)
      assert.equal(url.pathname, "/prefix/v1/mcp/server/oauth/linear-1/authorize")
      assert.equal(url.searchParams.get("state"), "state-1")
      assert.equal(url.searchParams.get("code_challenge_method"), "S256")
    })
  }

  it("never falls back to the browser route when the gateway refuses this user or returns a bad link", async () => {
    const answers = [
      new Response("forbidden", { status: 403 }),
      Response.json({ authorization_url: "javascript:alert(1)" }),
      Response.json({}),
    ]
    for (const answer of answers) {
      const paths: string[] = []
      const login = loginFor(path => {
        paths.push(path)
        return answer
      })
      await assert.rejects(
        new LiteLLMGateway(config, login).mcpAuthorizeLocation("user-1", "linear-1", authorizeParams),
        (error: { statusCode?: number }) => error.statusCode === 502,
      )
      assert.deepEqual(paths, ["/v1/mcp/server/oauth/linear-1/authorize"])
    }
    const expired = loginFor(() => new Response("expired", { status: 401 }))
    await assert.rejects(
      new LiteLLMGateway(config, expired).mcpAuthorizeLocation("user-1", "linear-1", authorizeParams),
      SignInRequired,
    )
  })

  it("scopes a connector wake to MCP without enabling other interactive capabilities", async () => {
    const login = {
      account: async () => ({ revision: "rev", user: { subject: "user-1" } }),
      publicUrl: "https://app.example",
      seal: (purpose: string, value: { connectorId?: string }) => purpose + ":" + value.connectorId,
    } as unknown as DelegatedGatewayLogin
    const gateway = new LiteLLMGateway(config, login)
    const wake = await gateway.runnerAccess("user-1", "run", "trace", false, undefined, undefined, { connectorId: "linear" })
    assert.equal(wake.gatewayMcpToken, "run-mcp:linear")
    assert.equal(wake.gatewayImageToken, undefined)
    assert.equal(wake.gatewayScriptToken, undefined)
    assert.equal(wake.skills, undefined)
    assert.equal((await gateway.runnerAccess("user-1", "run", "trace")).gatewayMcpToken, undefined)
  })

  it("exchanges the code as a form post and stores the credential as JSON", async () => {
    const requests: Array<{ path: string; init: RequestInit }> = []
    const login = loginFor((path, init) => {
      requests.push({ path, init })
      return path.endsWith("/token")
        ? Response.json({ access_token: "token-1", refresh_token: "refresh-1", expires_in: 3600, scope: "read write" })
        : Response.json({ ok: true })
    })
    const gateway = new LiteLLMGateway(config, login)
    const token = await gateway.mcpExchangeCode("user-1", "linear-1", {
      code: "code-1", redirectUri: "https://moyai.example/cb", codeVerifier: "verifier-1",
    })
    assert.equal(token.access_token, "token-1")
    const exchange = requests[0]!
    assert.equal(new Headers(exchange.init.headers).get("content-type"), "application/x-www-form-urlencoded")
    const form = new URLSearchParams(String(exchange.init.body))
    assert.equal(form.get("grant_type"), "authorization_code")
    assert.equal(form.get("code_verifier"), "verifier-1")
    await gateway.mcpStoreCredential("user-1", "linear-1", token)
    const stored = requests[1]!
    assert.equal(stored.path, "/v1/mcp/server/linear-1/oauth-user-credential")
    assert.deepEqual(JSON.parse(String(stored.init.body)), {
      access_token: "token-1", refresh_token: "refresh-1", expires_in: 3600, scopes: ["read", "write"],
    })
  })
})

describe("gateway MCP metadata cache", () => {
  it("coalesces only concurrent connector visibility lookups per user, revision and selection", async () => {
    let fail = false
    let connected = false
    const requests: string[] = []
    const login = {
      connectorRequest: async (_userId: string, path: string) => {
        requests.push(path)
        if (fail) return new Response("gateway down", { status: 503 })
        if (path === "/v1/mcp/server") return Response.json([
          { server_id: "docs", alias: "docs" },
          { server_id: "linear", alias: "linear", auth_type: "oauth2", oauth2_flow: "authorization_code" },
        ])
        if (path === "/v1/mcp/user-credentials") return Response.json(connected ? [{ server_id: "linear", has_credential: true }] : [])
        if (path === "/v1/mcp/user-env-vars/status") return Response.json([])
        return new Response("not found", { status: 404 })
      },
    } as unknown as DelegatedGatewayLogin
    const gateway = new LiteLLMGateway(config, login)
    const discoveries = () => requests.filter(path => path === "/v1/mcp/server").length

    const first = gateway.connectedMcpScope("user-1", "rev-1", "docs,linear")
    const duplicate = gateway.connectedMcpScope("user-1", "rev-1", "docs,linear")
    assert.equal(discoveries(), 1, "identical concurrent requests must share a lookup")
    const otherUser = gateway.connectedMcpScope("user-2", "rev-1", "docs,linear")
    assert.equal(discoveries(), 2, "another user must resolve its own scope")
    const otherRevision = gateway.connectedMcpScope("user-1", "rev-2", "docs,linear")
    assert.equal(discoveries(), 3, "another credential revision must resolve its own scope")
    const otherSelection = gateway.connectedMcpScope("user-1", "rev-1", "docs")
    assert.equal(discoveries(), 4, "a different requested selection must resolve its own scope")
    assert.deepEqual(await Promise.all([first, duplicate, otherUser, otherRevision, otherSelection]),
      ["docs", "docs", "docs", "docs", "docs"])

    connected = true
    assert.equal(await gateway.connectedMcpScope("user-1", "rev-1", "docs,linear"), "docs,linear")
    connected = false
    assert.equal(await gateway.connectedMcpScope("user-1", "rev-1", "docs,linear"), "docs")
    assert.equal(discoveries(), 6, "each later request must see connector changes without a credential rotation")

    fail = true
    await assert.rejects(gateway.connectedMcpScope("user-3", "rev-1", "docs"), /MCP registry unavailable/)
    fail = false
    assert.equal(await gateway.connectedMcpScope("user-3", "rev-1", "docs"), "docs")
    assert.equal(await gateway.connectedMcpScope("user-3", "rev-1", "docs"), "docs")
  })

  it("stops a caller with a wait limit from waiting on a stalled connector visibility lookup", { timeout: 5000 }, async t => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
    let release!: () => void
    const stalled = new Promise<void>(done => { release = done })
    let lookups = 0
    const login = {
      connectorRequest: async (_userId: string, path: string) => {
        if (path === "/v1/mcp/server") {
          lookups++
          // Credential work ahead of the request takes no abort signal.
          if (lookups === 1) await stalled
          return Response.json([{ server_id: "docs", alias: "docs" }])
        }
        if (path === "/v1/mcp/user-env-vars/status") return Response.json([])
        return new Response("not found", { status: 404 })
      },
    } as unknown as DelegatedGatewayLogin
    const gateway = new LiteLLMGateway(config, login)
    const settled: string[] = []
    const watch = (name: string, scope: Promise<string | undefined>) => scope.then(
      value => { settled.push(`${name}: ${value}`) },
      error => { settled.push(`${name}: ${error instanceof Error ? error.message : error}`) })

    const patient = watch("patient", gateway.connectedMcpScope("user-1", "rev-1", "docs"))
    const first = watch("first", gateway.connectedMcpScope("user-1", "rev-1", "docs", 10_000))
    await setImmediate()
    t.mock.timers.tick(4_000)
    const joined = watch("joined", gateway.connectedMcpScope("user-1", "rev-1", "docs", 10_000))
    t.mock.timers.tick(5_999)
    await setImmediate()
    assert.deepEqual(settled, [], "nobody is cut off before the limit")
    t.mock.timers.tick(1)
    await Promise.all([first, joined])
    assert.deepEqual(settled, ["first: AI gateway MCP registry timed out", "joined: AI gateway MCP registry timed out"],
      "the limit counts from when the shared lookup began, so a later caller does not wait a full one")

    await watch("late", gateway.connectedMcpScope("user-1", "rev-1", "docs", 10_000))
    assert.equal(settled.at(-1), "late: AI gateway MCP registry timed out", "a caller after the limit does not wait at all")
    assert.equal(lookups, 1, "a stalled lookup is never repeated while it is still running")

    release()
    await patient
    assert.equal(settled.at(-1), "patient: docs", "a caller without a limit still gets the slow answer")
    assert.equal(await gateway.connectedMcpScope("user-1", "rev-1", "docs", 10_000), "docs")
    assert.equal(lookups, 2, "once the stalled lookup settles, the next caller starts a new one")
  })

  it("keeps connectors whose access token expired, which the gateway renews on use", async () => {
    const oauth = { auth_type: "oauth2", oauth2_flow: "authorization_code" }
    const login = {
      connectorRequest: async (_userId: string, path: string) => {
        if (path === "/v1/mcp/server") return Response.json(["pylon", "notion", "linear"]
          .map(id => ({ server_id: id, alias: id, ...oauth })))
        if (path === "/v1/mcp/user-credentials") return Response.json([
          { server_id: "pylon", has_credential: true, expires_at: new Date(Date.now() - 1_000).toISOString() },
          { server_id: "notion", has_credential: true, expires_at: new Date(Date.now() + 3_600_000).toISOString() },
        ])
        if (path === "/v1/mcp/user-env-vars/status") return Response.json([])
        return new Response("not found", { status: 404 })
      },
    } as unknown as DelegatedGatewayLogin
    const gateway = new LiteLLMGateway(config, login)
    assert.equal(await gateway.connectedMcpScope("user-1", "rev-1", "pylon,notion,linear"), "pylon,notion",
      "only the connector with no stored sign-in is left out")
  })

  it("refreshes listed MCP tools after a connector change without a login revision change", async () => {
    let connected = false
    const discovered: string[] = []
    const terminated: Array<string | null> = []
    const mcpServer = async (_userId: string, path: string, init: RequestInit) => {
      assert.equal(path, "/mcp")
      if (init.method === "DELETE") {
        terminated.push(new Headers(init.headers).get("mcp-session-id"))
        return new Response(null, { status: 200 })
      }
      const body = JSON.parse(String(init.body)) as { id?: number; method: string }
      if (body.method === "initialize") {
        return Response.json({ jsonrpc: "2.0", id: body.id, result: {
          protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "gateway", version: "1" },
        } }, { headers: { "mcp-session-id": `discovery-${discovered.length}` } })
      }
      if (body.id === undefined) return new Response(null, { status: 202 })
      assert.equal(body.method, "tools/list")
      const server = new Headers(init.headers).get("x-mcp-servers")!
      discovered.push(server)
      return Response.json({ jsonrpc: "2.0", id: body.id, result: {
        tools: connected ? [{ name: `${server}_search`, description: "Search", inputSchema: { type: "object" } }] : [],
      } })
    }
    const login = {
      publicUrl: "https://moyai.example.test",
      account: async (userId: string) => catalogAccount(userId, "rev-1"),
      request: mcpServer,
      connectorRequest: mcpServer,
    } as unknown as DelegatedGatewayLogin
    const gateway = new LiteLLMGateway(config, login)

    for (const boundRevision of [undefined, "rev-1"]) {
      connected = false
      assert.deepEqual(await gateway.listMcpTools("user-1", "docs", boundRevision), [])
      connected = true
      assert.deepEqual(await gateway.listMcpTools("user-1", "docs", boundRevision), [{ name: "docs_search", description: "Search" }])
      connected = false
      assert.deepEqual(await gateway.listMcpTools("user-1", "docs", boundRevision), [])
    }
    assert.deepEqual(discovered, Array(6).fill("docs"))
    assert.deepEqual(terminated, discovered.map((_, index) => `discovery-${index}`))
  })
})

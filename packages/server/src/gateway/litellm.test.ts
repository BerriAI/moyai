import assert from "node:assert/strict"
import { after, before, describe, it } from "node:test"
import { trace } from "@opentelemetry/api"
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node"
import Fastify from "fastify"
import { loadConfig } from "../config.js"
import type { Store } from "../db/store.js"
import type { AutomationScheduler } from "../routes/automations.js"
import { registerIntegrationRoutes } from "../routes/integrations.js"
import { delegationAccess } from "../runtime/delegation-access.js"
import { createCheckpointStorage } from "../runtime/storage.js"
import { LiteLLMGateway } from "./litellm.js"
import type { DelegatedGatewayLogin } from "./login.js"

const config = loadConfig({ MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_AUTH_MODE: "dev", LITELLM_API_BASE: "https://gateway.example/v1", LITELLM_API_KEY: "private-test-key" })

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

describe("gateway MCP registry", () => {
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

  it("extracts safe https logo URLs from mcp_info or top-level fields and ignores unsafe values", async (t) => {
    t.mock.method(globalThis, "fetch", async () => Response.json([
      {
        server_id: "linear",
        alias: "linear",
        transport: "http",
        mcp_info: { logo_url: "https://cdn.simpleicons.org/linear" },
      },
      {
        server_id: "granola",
        alias: "kb_granola",
        icon_url: "https://www.granola.ai/favicon/favicon.svg",
      },
      {
        server_id: "unsafe-js",
        alias: "unsafe_js",
        mcp_info: { logo_url: "javascript:alert(1)" },
      },
      {
        server_id: "unsafe-http",
        alias: "unsafe_http",
        logo_url: "http://internal.example/logo.png",
      },
      {
        server_id: "unsafe-creds",
        alias: "unsafe_creds",
        logo_url: ["https://", "u", ":", "p", "@cdn.example/logo.png"].join(""),
      },
      {
        server_id: "relative-logo",
        alias: "kb_slack",
        mcp_info: { logo_url: "/ui/assets/logos/slack.svg" },
      },
    ]))
    const servers = await new LiteLLMGateway(config).listMcpServers()
    assert.deepEqual(servers, [
      { id: "linear", name: "linear", transport: "http", logoUrl: "https://cdn.simpleicons.org/linear" },
      { id: "granola", name: "kb_granola", logoUrl: "https://www.granola.ai/favicon/favicon.svg" },
      { id: "unsafe-js", name: "unsafe_js" },
      { id: "unsafe-http", name: "unsafe_http" },
      { id: "unsafe-creds", name: "unsafe_creds" },
      { id: "relative-logo", name: "kb_slack" },
    ])
  })

  it("rejects malformed responses instead of showing an empty registry", async (t) => {
    t.mock.method(globalThis, "fetch", async () => Response.json({ data: [null, { message: "unexpected response" }] }))
    await assert.rejects(new LiteLLMGateway(config).listMcpServers(), /MCP registry unavailable/)
  })

  it("returns a retryable, sanitized API error when the gateway is unavailable", async (t) => {
    t.mock.method(globalThis, "fetch", async () => { throw new Error("private-test-key: upstream details") })
    const app = Fastify()
    registerIntegrationRoutes(app, config, {} as Store, {} as AutomationScheduler, new LiteLLMGateway(config))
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
    assert.equal(delegationAccess(internalConfig, "run-1").url, "http://moyai-v2.moyai.svc.cluster.local:8787/api/internal/delegation/run-1")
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
    assert.equal(delegationAccess(fallbackConfig, "run-1").url, "https://moyai.example.test/api/internal/delegation/run-1")
  })
})

import assert from "node:assert/strict"
import { describe, it } from "node:test"
import Fastify from "fastify"
import { loadConfig } from "../config.js"
import type { Store } from "../db/store.js"
import type { AutomationScheduler } from "../routes/automations.js"
import { registerIntegrationRoutes } from "../routes/integrations.js"
import { delegationAccess } from "../runtime/delegation-access.js"
import { createCheckpointStorage } from "../runtime/storage.js"
import { LiteLLMGateway } from "./litellm.js"
import type { DelegatedGatewayLogin } from "./login.js"

const config = loadConfig({ MOYAI_AUTH_MODE: "dev", LITELLM_API_BASE: "https://gateway.example/v1", LITELLM_API_KEY: "private-test-key" })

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

  it("uses MOYAI_INTERNAL_URL for sandbox relay, delegation, and checkpoint callbacks when set", async () => {
    const internalConfig = loadConfig({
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

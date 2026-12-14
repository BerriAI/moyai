import assert from "node:assert/strict"
import { describe, it } from "node:test"
import Fastify from "fastify"
import { loadConfig } from "../config.js"
import type { Store } from "../db/store.js"
import type { AutomationScheduler } from "../routes/automations.js"
import { registerIntegrationRoutes } from "../routes/integrations.js"
import { LiteLLMGateway } from "./litellm.js"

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

// Characterization tests for how the server turns a caller into a platform
// role and registers only the tools that role may use.
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { describe, it } from "node:test"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { PLATFORM_TOOLS_CATALOG, resolveAllowedPlatformTools } from "@moyai/shared"
import { loadConfig } from "../config.js"
import { createServer } from "../index.js"
import { WarmEndpointPoolProvider } from "./opensandbox.js"
import { PlatformToolRegistry, platformToolCatalog, resolveCallerRole } from "./platform-tools.js"

/** Records what reaches the MCP server's registerTool. */
function recordingServer() {
  const registered: unknown[][] = []
  const handle = { registered: true }
  const server = { registerTool: (...args: unknown[]) => { registered.push(args); return handle } } as unknown as McpServer
  return { server, registered, handle }
}

describe("platform caller role", () => {
  it("treats a background turn as background even in a bot session, and a live bot turn as bot", () => {
    assert.equal(resolveCallerRole(false, false), "interactive_user")
    assert.equal(resolveCallerRole(false, true), "bot")
    assert.equal(resolveCallerRole(true, false), "background")
    assert.equal(resolveCallerRole(true, true), "background")
  })
})

describe("platform tool registry", () => {
  it("registers a tool only when the caller's role allows it, passing the definition through unchanged", () => {
    const { server, registered, handle } = recordingServer()
    const registerTool = new PlatformToolRegistry("bot").registrar(server)
    const config = { description: "List", inputSchema: {} }
    const handler = async () => ({ content: [] })

    assert.equal(registerTool("list_automations", config, handler), handle)
    assert.deepEqual(registered, [["list_automations", config, handler]])
    assert.equal(registered[0]![1], config)
    assert.equal(registered[0]![2], handler)
    // A refused tool never reaches the server, and the call reports nothing registered.
    for (const name of ["create_automation", "moyai_api", "moyai_api_routes", "not_in_the_catalog"]) {
      assert.equal(registerTool(name, config, handler), undefined, name)
    }
    assert.equal(registered.length, 1)
  })

  it("answers allows() from the same table the shared catalog resolves", () => {
    for (const role of ["interactive_user", "bot", "background"] as const) {
      const registry = new PlatformToolRegistry(role)
      const allowed = new Set(resolveAllowedPlatformTools(role).allowedTools)
      assert.deepEqual(registry.resolved, resolveAllowedPlatformTools(role))
      for (const feature of Object.values(PLATFORM_TOOLS_CATALOG.features)) {
        for (const tool of feature.tools) assert.equal(registry.allows(tool.name), allowed.has(tool.name), `${role} ${tool.name}`)
      }
      assert.equal(registry.allows("not_in_the_catalog"), false)
    }
    assert.equal(new PlatformToolRegistry("interactive_user").allows("moyai_api"), true)
    assert.equal(new PlatformToolRegistry("bot").allows("moyai_api"), false)
    assert.equal(new PlatformToolRegistry("background").allows("create_automation"), false)
  })

  it("narrows to the enabled features without widening the role", () => {
    const { server, registered } = recordingServer()
    const registry = new PlatformToolRegistry("interactive_user", new Set(["automations"]))
    const registerTool = registry.registrar(server)
    registerTool("create_automation", {}, async () => ({ content: [] }))
    registerTool("create_session", {}, async () => ({ content: [] }))
    assert.deepEqual(registered.map(args => args[0]), ["create_automation"])
    assert.equal(registry.allows("create_session"), false)
    // A bot stays read-only on automations however the features are narrowed.
    assert.equal(new PlatformToolRegistry("bot", new Set(["automations"])).allows("create_automation"), false)
  })
})

describe("platform tool catalog for a deployment", () => {
  it("drops only the watch tool when no Git provider can deliver webhooks", async () => {
    assert.equal(await platformToolCatalog({ webhookConfigured: async () => true }), PLATFORM_TOOLS_CATALOG)

    const shippedSchedules = PLATFORM_TOOLS_CATALOG.features.schedules.tools.map(tool => tool.name)
    const without = await platformToolCatalog({ webhookConfigured: async () => false })
    assert.deepEqual(without.features.schedules.tools.map(tool => tool.name), shippedSchedules.filter(name => name !== "watch"))
    assert.deepEqual({ ...without, features: { ...without.features, schedules: PLATFORM_TOOLS_CATALOG.features.schedules } }, PLATFORM_TOOLS_CATALOG)
    // The shipped catalog itself is left as it was.
    assert.deepEqual(PLATFORM_TOOLS_CATALOG.features.schedules.tools.map(tool => tool.name), shippedSchedules)
    assert.ok(shippedSchedules.includes("watch"))
    for (const role of ["interactive_user", "bot", "background"] as const) {
      assert.equal(new PlatformToolRegistry(role, undefined, without).allows("watch"), false)
      assert.equal(new PlatformToolRegistry(role, undefined, without).allows("schedule_task"), true)
    }
  })
})

describe("GET /api/platform/tools", () => {
  const fixture = (mode: string) => createServer({
    config: loadConfig({
      MOYAI_CHECKPOINT_STORAGE: "local",
      MOYAI_AUTH_MODE: mode,
      MOYAI_TEMPORAL_ENABLED: "false",
      MOYAI_PUBLIC_URL: "https://moyai.example.test",
      MOYAI_AUTH_PROXY_SECRET: randomBytes(24).toString("hex"),
      MOYAI_SESSION_SECRET: randomBytes(24).toString("hex"),
    }),
    sandboxes: new WarmEndpointPoolProvider([]),
  })

  it("resolves the requested role, defaults to a person's own turn and rejects an unknown role", async t => {
    const { app, close } = await fixture("dev")
    t.after(close)
    const get = (query = "") => app.inject({ method: "GET", url: `/api/platform/tools${query}` })

    const byDefault = (await get()).json()
    assert.equal(byDefault.resolved.role, "interactive_user")
    for (const role of ["interactive_user", "bot", "background"] as const) {
      const response = await get(`?role=${role}`)
      assert.equal(response.statusCode, 200)
      const body = response.json()
      assert.deepEqual(Object.keys(body).sort(), ["catalog", "resolved"])
      assert.equal(body.resolved.role, role)
      // No webhook is configured here, so the catalog it answers with has no watch tool.
      assert.ok(!body.resolved.allowedTools.includes("watch"))
      assert.deepEqual(body.resolved.allowedTools, resolveAllowedPlatformTools(role).allowedTools.filter(name => name !== "watch"))
      assert.equal(body.resolved.allowedTools.includes("moyai_api"), role === "interactive_user")
    }

    const invalid = await get("?role=admin")
    assert.equal(invalid.statusCode, 400)
    assert.deepEqual(invalid.json(), { error: "Invalid role. Expected interactive_user, bot, or background." })
  })

  it("requires a signed-in user", async t => {
    const { app, close } = await fixture("proxy")
    t.after(close)
    const response = await app.inject({ method: "GET", url: "/api/platform/tools?role=bot" })
    assert.equal(response.statusCode, 401)
    assert.equal(response.json().catalog, undefined)
  })
})

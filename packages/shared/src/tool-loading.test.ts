import assert from "node:assert/strict"
import { it } from "node:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import { ALWAYS_LOAD_TOOL_META, alwaysLoadTools } from "./tool-loading.js"

it("lists every tool of an always-load server with the Claude Code upfront mark", async t => {
  const plain = new McpServer({ name: "plain", version: "1.0.0" })
  plain.registerTool("deferred", { inputSchema: { name: z.string() } }, () => ({ content: [] }))
  const server = alwaysLoadTools(plain)
  server.registerTool("load_skill", { inputSchema: { name: z.string() } }, () => ({ content: [] }))
  server.registerTool("noted", { _meta: { note: "kept" } }, () => ({ content: [] }))
  const [near, far] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: "test", version: "1.0.0" })
  await Promise.all([server.connect(near), client.connect(far)])
  t.after(() => client.close())

  const tools = new Map((await client.listTools()).tools.map(tool => [tool.name, tool]))
  assert.deepEqual(ALWAYS_LOAD_TOOL_META, { "anthropic/alwaysLoad": true })
  assert.deepEqual(tools.get("load_skill")?._meta, ALWAYS_LOAD_TOOL_META)
  assert.deepEqual(tools.get("load_skill")?.inputSchema.required, ["name"])
  assert.deepEqual(tools.get("noted")?._meta, { note: "kept", ...ALWAYS_LOAD_TOOL_META })
  assert.equal(tools.get("deferred")?._meta, undefined)
})

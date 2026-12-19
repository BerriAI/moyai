import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { readFile, stat } from "node:fs/promises"
import { test } from "node:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import Fastify from "fastify"
import { z } from "zod"
import { registerOnePassword } from "./onepassword.js"

test("MCP returns metadata and a turn-local path, redacts the field and removes it at turn end", async t => {
  const app = Fastify()
  const runner = Fastify()
  const token = randomUUID()
  const value = randomUUID()
  app.post<{ Body: { field?: string } }>("/api/internal/onepassword", async request => {
    assert.equal(request.headers.authorization, `Bearer ${token}`)
    return request.body.field ? { value } : { entries: [{ id: "v", title: "Test", value }] }
  })
  const url = await app.listen({ host: "localhost", port: 0 })
  const tools = registerOnePassword(runner, url)
  const client = new Client({ name: "test", version: "1" })
  t.after(async () => {
    await client.close()
    await Promise.all([app.close(), runner.close()])
  })
  await runner.listen({ host: "localhost", port: 0 })
  const redacted: string[] = []
  const controller = new AbortController()
  const grant = tools.begin(token, controller.signal, field => redacted.push(field))
  assert.ok(grant)
  const headers = { authorization: `Bearer ${grant.token}` }
  await client.connect(new StreamableHTTPClientTransport(new URL(grant.url), { requestInit: { headers } }))
  const list = await client.callTool({ name: "list_onepassword", arguments: {} })
  assert.ok(JSON.stringify(list).includes("Test"))
  assert.ok(!JSON.stringify(list).includes(value))
  const result = await client.callTool({ name: "use_onepassword_field", arguments: { vault: "v", item: "item", field: "key" } })
  assert.ok(!JSON.stringify(result).includes(value))
  assert.ok(!JSON.stringify(result).includes(token))
  const text = z.array(z.object({ text: z.string() })).parse(result.content)[0].text
  const { path } = z.object({ path: z.string() }).parse(JSON.parse(text))
  assert.deepEqual(redacted, [value])
  assert.equal(await readFile(path, "utf8"), value)
  assert.equal((await stat(path)).mode & 0o007, 0)
  controller.abort()
  await assert.rejects(stat(path), { code: "ENOENT" })
  await assert.rejects(client.callTool({ name: "list_onepassword", arguments: {} }))
  tools.end()
})

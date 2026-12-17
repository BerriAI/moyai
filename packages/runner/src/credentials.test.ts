import assert from "node:assert/strict"
import { test } from "node:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import Fastify from "fastify"
import { registerCredentials } from "./credentials.js"

test("one turn-scoped request tool returns pending immediately and filters private metadata", async t => {
  const app = Fastify()
  const credentials = registerCredentials(app)
  let count = 0
  app.post("/broker", async request => {
    count++
    assert.equal(request.headers.authorization, "Bearer private-broker")
    return { status: "pending", name: "private account", value: "private field" }
  })
  const url = await app.listen({ host: "127.0.0.1", port: 0 })
  const access = credentials.begin({ url: `${url}/broker`, token: "private-broker" }, new AbortController().signal)!
  const client = new Client({ name: "credential-test", version: "1" })
  t.after(async () => { await client.close(); await app.close() })
  await client.connect(new StreamableHTTPClientTransport(new URL(access.url), {
    requestInit: { headers: { authorization: `Bearer ${access.token}` } },
  }))
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ["request_credential"])
  const input = { name: "request_credential", arguments: { target: "staging", reason: "read order" } }
  const result = await client.callTool(input)
  assert.deepEqual(result.content, [{ type: "text", text: JSON.stringify({ status: "pending" }) }])
  credentials.end()
  await assert.rejects(client.callTool(input))
  assert.equal(count, 1)
})

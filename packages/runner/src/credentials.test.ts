import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import Fastify from "fastify"
import { registerCredentials } from "./credentials.js"

test("one turn-scoped request tool returns pending immediately and filters private metadata", async t => {
  const app = Fastify()
  const broker = Fastify()
  const runId = `run-${randomUUID()}`
  let count = 0
  broker.post(`/api/internal/credentials/${runId}`, async request => {
    count++
    assert.equal(request.headers.authorization, "Bearer private-broker")
    return { status: "pending", name: "private account", value: "private field" }
  })
  const url = await broker.listen({ host: "127.0.0.1", port: 0 })
  t.after(() => broker.close())
  const credentials = registerCredentials(app, url)
  await app.listen({ host: "127.0.0.1", port: 0 })
  const grant = { token: "private-broker", services: [{ id: "staging", host: "staging.example.com", method: "GET", path: "/orders/{id}" }] }
  const signal = new AbortController().signal
  assert.equal(credentials.begin(grant, "../other", signal), undefined)
  const access = credentials.begin(grant, runId, signal)!
  const client = new Client({ name: "credential-test", version: "1" })
  t.after(async () => { await client.close(); await app.close() })
  await client.connect(new StreamableHTTPClientTransport(new URL(access.url), {
    requestInit: { headers: { authorization: `Bearer ${access.token}` } },
  }))
  const [tool, ...others] = (await client.listTools()).tools
  assert.deepEqual([tool.name, others], ["request_credential", []])
  assert.match(tool.description ?? "", /staging: GET https:\/\/staging\.example\.com\/orders\/\{id\}/)
  const input = { name: "request_credential", arguments: { target: "staging", reason: "read order" } }
  const result = await client.callTool(input)
  assert.deepEqual(result.content, [{ type: "text", text: JSON.stringify({ status: "pending" }) }])
  credentials.end()
  await assert.rejects(client.callTool(input))
  assert.equal(count, 1)
})

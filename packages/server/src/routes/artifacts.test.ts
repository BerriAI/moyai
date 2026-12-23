import assert from "node:assert/strict"
import { it } from "node:test"
import Fastify from "fastify"
import { injectAsUser } from "../auth/auth.js"
import { publishedArtifact, registerArtifacts } from "./artifacts.js"

for (const stream of [true, false]) it("captures a completed gateway publish, stream=" + stream, async () => {
  const artifact_id = crypto.randomUUID()
  const url = "https://example.org/ui/artifact?id=" + artifact_id
  const content = [{ type: "text", text: JSON.stringify({ artifact_id, url }) }]
  const messages: string[] = []
  const call = (isError: boolean) => {
    const message = { jsonrpc: "2.0", id: 1, result: { content, isError } }
    const response = stream ? new Response("data: " + JSON.stringify(message) + "\n\n", {
      headers: { "content-type": "text/event-stream" },
    }) : Response.json(message)
    return publishedArtifact(response, 1, "https://example.com", async id => { messages.push(id) })
  }
  await call(true)
  assert.equal(messages.length, 0)
  const page = await call(false)
  assert.deepEqual(messages, [artifact_id])
  assert.ok(JSON.stringify(page).includes("https://example.com/artifacts/" + artifact_id))
  assert.ok(!JSON.stringify(page).includes(url))
})

it("relays artifact comments to the gateway as the signed-in reader", async () => {
  const artifact = crypto.randomUUID()
  const thread = crypto.randomUUID()
  const calls: { path: string; method?: string; body?: unknown }[] = []
  const threads = { threads: [{ thread_id: thread, anchor: { content_hash: "a".repeat(64), start: 1, end: 5, quote: "page" }, resolved: false,
    messages: [{ message_id: thread, author: "reader@example.com", body: "Why?", created_at: "2026-12-22T00:00:00Z", can_delete: true }] }] }
  let status = 200
  const app = Fastify()
  registerArtifacts(app, { authMode: "accounts" } as never, { login: {
    account: async () => ({ revision: "r1" }),
    connectorRequest: async (userId: string, path: string, init: RequestInit) => {
      assert.equal(userId, "reader")
      calls.push({ path, method: init.method, body: init.body ? JSON.parse(String(init.body)) : undefined })
      if (status !== 200) return new Response("{}", { status })
      return Response.json(init.method === "GET" ? threads : init.method === "PATCH" ? { resolved: true } : { comment_id: thread })
    },
  } } as never)
  const send = (request: { method?: "POST" | "PATCH" | "DELETE"; url: string; payload?: object }) =>
    injectAsUser({ id: "reader" } as never, headers => app.inject({ ...request, headers }))
  const base = "/api/artifacts/" + artifact + "/comments"

  assert.deepEqual((await send({ url: base })).json(), threads)
  assert.equal((await send({ method: "POST", url: base, payload: { body: " Agreed ", parent_id: thread } })).statusCode, 200)
  assert.equal((await send({ method: "PATCH", url: base + "/" + thread, payload: { resolved: true } })).statusCode, 200)
  assert.equal((await send({ method: "DELETE", url: base + "/" + thread })).statusCode, 200)
  assert.deepEqual(calls, [
    { path: "/artifact/" + artifact + "/comments", method: "GET", body: undefined },
    { path: "/artifact/" + artifact + "/comments", method: "POST", body: { body: "Agreed", parent_id: thread } },
    { path: "/artifact/" + artifact + "/comments/" + thread, method: "PATCH", body: { resolved: true } },
    { path: "/artifact/" + artifact + "/comments/" + thread, method: "DELETE", body: undefined },
  ])

  // Malformed input never reaches the gateway.
  for (const request of [
    { method: "POST" as const, url: base, payload: { body: "" } },
    { method: "POST" as const, url: base, payload: { body: "hi", anchor: {} } },
    { method: "DELETE" as const, url: base + "/..%2F..%2Fkey" },
  ]) assert.ok((await send(request)).statusCode >= 400)
  assert.equal(calls.length, 4)

  // A gateway without comments, or an artifact the reader lost, reports 404 so the viewer hides the button.
  status = 404
  assert.equal((await send({ url: base })).statusCode, 404)
  await app.close()
})

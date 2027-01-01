import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { DEFAULT_HARNESSES, RunnerStreamEventSchema } from "@moyai/shared"
import Fastify from "fastify"
import { z } from "zod"
import { AcpBridge } from "./acp-bridge.js"
import { createRunnerApp } from "./index.js"
import { registerOnePassword } from "./onepassword.js"
import { readToolErrorClass } from "./tool-errors.js"

test("MCP returns metadata and a turn-local path, redacts the field and removes it at turn end", async t => {
  const app = Fastify()
  const runner = Fastify()
  const token = randomUUID()
  const value = randomUUID()
  app.post<{ Body: { field?: string; query?: string; vault?: string } }>("/api/internal/onepassword", async request => {
    assert.equal(request.headers.authorization, `Bearer ${token}`)
    if (request.body.query || request.body.vault === "empty") return { entries: [] }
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
  assert.ok(!JSON.stringify(list).includes("Nothing matched"))
  const none = await client.callTool({ name: "list_onepassword", arguments: { query: "none" } })
  assert.equal(none.isError, false)
  assert.match(JSON.stringify(none), /\\"entries\\":\[\].*Nothing matched/)
  // Without a filter there is nothing to drop, so the note says the container is empty.
  const empty = await client.callTool({ name: "list_onepassword", arguments: { vault: "empty" } })
  assert.equal(empty.isError, false)
  assert.match(JSON.stringify(empty), /That vault has no items/)
  assert.ok(!JSON.stringify(empty).includes("Drop the query"))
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

test("a lookup miss, a refused grant, a dropped connection and a cancelled turn each return their own error class", async t => {
  const app = Fastify()
  const runner = Fastify()
  const turn = new AbortController()
  let answer: number | "drop" | "end turn" = 404
  const privateDetail = randomUUID()
  let miss: object | undefined
  app.post("/api/internal/onepassword", async (request, reply) => {
    if (answer === "drop") return request.raw.destroy()
    if (answer === "end turn") return turn.abort()
    return reply.code(answer).send(miss ?? { error: privateDetail })
  })
  const url = await app.listen({ host: "localhost", port: 0 })
  const tools = registerOnePassword(runner, url)
  const client = new Client({ name: "test", version: "1" })
  t.after(async () => {
    tools.end()
    await client.close()
    await Promise.all([app.close(), runner.close()])
  })
  await runner.listen({ host: "localhost", port: 0 })
  const grant = tools.begin(randomUUID(), turn.signal, () => {})
  assert.ok(grant)
  const headers = { authorization: `Bearer ${grant.token}` }
  await client.connect(new StreamableHTTPClientTransport(new URL(grant.url), { requestInit: { headers } }))
  const call = async (name: string, args: Record<string, string>, status?: number) => {
    const result = await client.callTool({ name, arguments: args })
    assert.equal(result.isError, true)
    const { text } = z.array(z.object({ text: z.string() })).parse(result.content)[0]
    assert.ok(!text.includes(privateDetail))
    if (status) assert.ok(text.includes(`(HTTP ${status})`), text)
    return readToolErrorClass(`mcp__onepassword__${name}`, text)
  }
  assert.equal(await call("list_onepassword", { vault: "nope" }), "onepassword.no_match")
  assert.equal(await call("use_onepassword_field", { vault: "v", item: "i", field: "nope" }), "onepassword.no_match")
  // A described miss stays an error, and tells the agent what to pick in one step.
  const said = async (name: string, args: Record<string, string>) => {
    const result = await client.callTool({ name, arguments: args })
    assert.equal(result.isError, true)
    const { text } = z.array(z.object({ text: z.string() })).parse(result.content)[0]
    assert.equal(readToolErrorClass(`mcp__onepassword__${name}`, text), "onepassword.no_match")
    assert.ok(!text.includes(privateDetail))
    return text
  }
  miss = { missing: "vault", entries: [{ id: "v1", title: "Engineering" }], value: privateDetail }
  assert.match(await said("list_onepassword", { vault: "engineering" }),
    /No unique vault named "engineering"\. .*Retry with one of these vault IDs: \[\{"id":"v1","title":"Engineering"\}\]\.$/)
  assert.match(await said("list_onepassword", { item: "Deploy key" }), /An item needs its vault\. Retry with one of these vault IDs/)
  miss = { missing: "item", entries: [{ id: "i1", title: "Deploy key" }], more: true }
  assert.match(await said("list_onepassword", { vault: "v1", item: "deploy" }),
    /No unique item named "deploy" in that vault\. .*"id":"i1".* call list_onepassword with only this vault to page through them\.$/)
  miss = { missing: "vault", entries: [{ id: "v1", title: "Engineering" }], more: true }
  assert.match(await said("list_onepassword", { vault: "eng" }), /call list_onepassword with no arguments to page through them\.$/)
  miss = { missing: "field", entries: [{ id: "f1", title: "password" }], more: true }
  assert.match(await said("use_onepassword_field", { vault: "v1", item: "i1", field: "token" }),
    /"id":"f1".* call list_onepassword with this vault and item to page through them\.$/)
  miss = { missing: "field", entries: [] }
  assert.match(await said("use_onepassword_field", { vault: "v1", item: "i1", field: "token" }),
    /No unique field named "token" with a value in that item\. .*There are no fields with a value in that item to pick from\.$/)
  miss = undefined
  answer = 403
  assert.equal(await call("list_onepassword", {}, answer), "onepassword.access_denied")
  answer = 401
  assert.equal(await call("list_onepassword", {}, answer), "onepassword.access_denied")
  answer = 400
  assert.equal(await call("list_onepassword", {}, answer), "onepassword.invalid_request")
  answer = 502
  assert.equal(await call("use_onepassword_field", { vault: "v", item: "i", field: "key" }, answer), "onepassword.upstream_error")
  answer = 429
  assert.equal(await call("list_onepassword", {}, answer), "onepassword.unavailable")
  answer = "drop"
  assert.equal(await call("list_onepassword", {}), "onepassword.lookup_failed")
  answer = "end turn"
  assert.equal(await call("list_onepassword", {}), "onepassword.cancelled")
})

test("a field read retires native history even on recovery, replay and a racing interrupt", async t => {
  const workspaceDir = await mkdtemp(join(tmpdir(), "moyai-onepassword-test-"))
  const broker = Fastify()
  const value = randomUUID()
  broker.post("/api/internal/onepassword", async () => ({ value }))
  const previous = process.env.MOYAI_INTERNAL_URL
  process.env.MOYAI_INTERNAL_URL = await broker.listen({ host: "localhost", port: 0 })
  const runner = createRunnerApp({ workspaceDir })
  t.after(async () => {
    if (previous === undefined) delete process.env.MOYAI_INTERNAL_URL
    else process.env.MOYAI_INTERNAL_URL = previous
    await Promise.all([runner.close(), broker.close(), rm(workspaceDir, { recursive: true, force: true })])
  })
  await runner.listen({ host: "localhost", port: 0 })
  const clear = t.mock.method(AcpBridge.prototype, "clear")
  const resumeIds: Array<string | null> = []
  const runTurn: AcpBridge["runTurn"] = async (req, _dir, _signal, emit) => {
    resumeIds.push(req.nativeSessionId)
    if (req.runId.startsWith("failed")) throw new Error("Adapter failed before session creation")
    if (req.runId === "fresh") emit({ type: "native_session", nativeSessionId: "replacement" })
    if (req.runId === "read") {
      const server = req.additionalServers?.onepassword
      assert.ok(server)
      const client = new Client({ name: "test", version: "1" })
      const headers = { authorization: `Bearer ${server.token}` }
      await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers } }))
      const result = await client.callTool({ name: "use_onepassword_field", arguments: { vault: "v", item: "i", field: "f" } })
      await client.close()
      assert.equal(result.isError, false)
      // The model repeats the field across two deltas, so neither holds all of it.
      emit({ type: "delta", text: `It is ${value.slice(0, 8)}` })
      emit({ type: "delta", text: `${value.slice(8)}.` })
      emit({ type: "tool_result", callId: "print", output: value, isError: false })
      emit({ type: "native_session", nativeSessionId: "late-recovery-id" })
    }
    emit({ type: "complete", text: "ok" })
  }
  t.mock.method(AcpBridge.prototype, "runTurn", runTurn)
  const turn = (runId: string, nativeSessionId = "previous") => runner.inject({
    method: "POST", url: "/turns", payload: {
      sessionId: "session", runId, writerEpoch: 1, prompt: "test", modelId: "model",
      nativeSessionId, onePasswordGrant: ["unused", "read"].includes(runId) ? "grant" : undefined,
      harness: DEFAULT_HARNESSES[0], gatewayBaseUrl: "https://gateway.example", gatewayApiKey: "",
      attribution: { "x-moyai-user-id": "user", "x-moyai-session-id": "session", "x-moyai-run-id": runId, "x-moyai-harness-id": "claude-code" },
    },
  })
  assert.equal((await turn("unused")).json().type, "complete")
  assert.equal(clear.mock.callCount(), 0)
  const response = await turn("read")
  const events = response.body.trim().split("\n").map(line => RunnerStreamEventSchema.parse(JSON.parse(line)))
  assert.deepEqual(events, [
    { type: "native_session", nativeSessionId: null },
    { type: "delta", text: "It is " },
    { type: "delta", text: "[REDACTED]." },
    { type: "tool_result", callId: "print", output: "[REDACTED]", isError: false },
    { type: "complete", text: "ok" },
  ])
  assert.equal(clear.mock.callCount(), 1)
  assert.equal((await runner.inject("/turns/read/events?sessionId=session&epoch=1&after=0")).body, response.body)
  const interrupt = await runner.inject({ method: "POST", url: "/turns/read/interrupt" })
  assert.equal(interrupt.json().nativeSessionId, null)
  // Simulate a worker missing the retirement, then failing twice before it
  // can persist a replacement. Even a delayed retry must reject the old ID.
  assert.equal((await turn("failed-1")).json().type, "error")
  assert.equal((await turn("failed-2")).json().type, "error")
  assert.match((await turn("fresh")).body, /"nativeSessionId":"replacement"/)
  assert.equal((await turn("stale")).json().type, "complete")
  assert.equal((await turn("resumed", "replacement")).json().type, "complete")
  assert.deepEqual(resumeIds, ["previous", "previous", null, null, null, null, "replacement"])
})

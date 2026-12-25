import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { DEFAULT_HARNESSES, RunnerStreamEventSchema, Secret } from "@moyai/shared"
import Fastify from "fastify"
import { z } from "zod"
import { AcpBridge } from "./acp-bridge.js"
import { createRunnerApp } from "./index.js"
import { isRelayPort } from "./loopback-relay.js"
import { registerSecretSources } from "./secret-sources.js"
import { readToolErrorClass } from "./tool-errors.js"

const onePassword = (token: string) => ({ id: "onepassword", label: "1Password", levels: ["vault", "item", "field"], token: new Secret(token) })
const noRelay = { hold: () => assert.fail("nothing here has a host") }
const listing = { source: "onepassword", path: [] as string[] }
const field = { source: "onepassword", path: ["v", "item", "key"] }

test("MCP returns metadata and a turn-local path, redacts the field and removes it at turn end", async t => {
  const app = Fastify()
  const runner = Fastify()
  const token = randomUUID()
  const value = randomUUID()
  app.post<{ Body: { action: string } }>("/api/internal/secrets", async request => {
    assert.equal(request.headers.authorization, `Bearer ${token}`)
    return request.body.action === "read" ? { value } : { entries: [{ id: "v", title: "Test", value }] }
  })
  const url = await app.listen({ host: "localhost", port: 0 })
  const tools = registerSecretSources(runner, noRelay, url)
  const client = new Client({ name: "test", version: "1" })
  t.after(async () => {
    await client.close()
    await Promise.all([app.close(), runner.close()])
  })
  await runner.listen({ host: "localhost", port: 0 })
  const redacted: string[] = []
  const controller = new AbortController()
  const grant = tools.begin([onePassword(token)], controller.signal, field => redacted.push(field))
  assert.ok(grant)
  const headers = { authorization: `Bearer ${grant.token}` }
  await client.connect(new StreamableHTTPClientTransport(new URL(grant.url), { requestInit: { headers } }))
  const list = await client.callTool({ name: "list_secrets", arguments: listing })
  assert.ok(JSON.stringify(list).includes("Test"))
  assert.ok(!JSON.stringify(list).includes(value))
  const result = await client.callTool({ name: "use_secret", arguments: field })
  assert.ok(!JSON.stringify(result).includes(value))
  assert.ok(!JSON.stringify(result).includes(token))
  const text = z.array(z.object({ text: z.string() })).parse(result.content)[0].text
  const { path } = z.object({ path: z.string() }).parse(JSON.parse(text))
  assert.deepEqual(redacted, [value])
  assert.equal(await readFile(path, "utf8"), value)
  assert.equal((await stat(path)).mode & 0o007, 0)
  controller.abort()
  await assert.rejects(stat(path), { code: "ENOENT" })
  await assert.rejects(client.callTool({ name: "list_secrets", arguments: listing }))
  tools.end()
})

test("one pair of tools serves every connected manager, each with its own grant and path", async t => {
  const app = Fastify()
  const runner = Fastify()
  const asked: unknown[] = []
  app.post("/api/internal/secrets", async (request, reply) => {
    asked.push([request.headers.authorization, request.body])
    return reply.code(403).send()
  })
  const url = await app.listen({ host: "localhost", port: 0 })
  const tools = registerSecretSources(runner, noRelay, url)
  const client = new Client({ name: "test", version: "1" })
  t.after(async () => {
    tools.end()
    await client.close()
    await Promise.all([app.close(), runner.close()])
  })
  await runner.listen({ host: "localhost", port: 0 })
  assert.equal(tools.begin([], new AbortController().signal, () => {}), undefined, "no manager, no tools")
  const nested = { id: "folders", label: "Folders", levels: ["project", "environment", "secret"], token: new Secret("second-grant") }
  const grant = tools.begin([onePassword("first-grant"), nested], new AbortController().signal, () => {})
  assert.ok(grant)
  const headers = { authorization: `Bearer ${grant.token}` }
  await client.connect(new StreamableHTTPClientTransport(new URL(grant.url), { requestInit: { headers } }))

  const { tools: offered } = await client.listTools()
  assert.deepEqual(offered.map(tool => tool.name), ["list_secrets", "use_secret"])
  for (const part of ["1Password", "vault, item, field", "Folders", "project, environment, secret"]) {
    assert.ok(offered[0].description?.includes(part), `the agent is told about ${part}`)
  }
  const deep = { source: "folders", path: ["shop", "prod", "db", "password"] }
  const refused = await client.callTool({ name: "use_secret", arguments: deep })
  assert.match(JSON.stringify(refused.content), /Folders access was denied/)
  await client.callTool({ name: "list_secrets", arguments: listing })
  assert.deepEqual(asked, [
    ["Bearer second-grant", { action: "read", ...deep }],
    ["Bearer first-grant", { action: "list", ...listing }],
  ])
  const unknown = await client.callTool({ name: "use_secret", arguments: { ...deep, source: "elsewhere" } })
  assert.equal(unknown.isError, true)
  assert.equal(asked.length, 2, "an unknown manager is never asked for")
})

test("a lookup miss, a refused grant, a dropped connection and a cancelled turn each return their own error class", async t => {
  const app = Fastify()
  const runner = Fastify()
  const turn = new AbortController()
  let answer: number | "drop" | "end turn" = 404
  const privateDetail = randomUUID()
  app.post("/api/internal/secrets", async (request, reply) => {
    if (answer === "drop") return request.raw.destroy()
    if (answer === "end turn") return turn.abort()
    return reply.code(answer).send({ error: privateDetail })
  })
  const url = await app.listen({ host: "localhost", port: 0 })
  const tools = registerSecretSources(runner, noRelay, url)
  const client = new Client({ name: "test", version: "1" })
  t.after(async () => {
    tools.end()
    await client.close()
    await Promise.all([app.close(), runner.close()])
  })
  await runner.listen({ host: "localhost", port: 0 })
  const grant = tools.begin([onePassword(randomUUID())], turn.signal, () => {})
  assert.ok(grant)
  const headers = { authorization: `Bearer ${grant.token}` }
  await client.connect(new StreamableHTTPClientTransport(new URL(grant.url), { requestInit: { headers } }))
  const call = async (name: string, args: Record<string, unknown>, status?: number) => {
    const result = await client.callTool({ name, arguments: args })
    assert.equal(result.isError, true)
    const { text } = z.array(z.object({ text: z.string() })).parse(result.content)[0]
    assert.ok(!text.includes(privateDetail))
    if (status) assert.ok(text.includes(`(HTTP ${status})`), text)
    return readToolErrorClass(`mcp__secrets__${name}`, text)
  }
  assert.equal(await call("list_secrets", listing), "secrets.no_match")
  assert.equal(await call("use_secret", field), "secrets.no_match")
  answer = 403
  assert.equal(await call("list_secrets", listing, answer), "secrets.access_denied")
  answer = 401
  assert.equal(await call("list_secrets", listing, answer), "secrets.access_denied")
  answer = 400
  assert.equal(await call("list_secrets", listing, answer), "secrets.invalid_request")
  answer = 422
  assert.equal(await call("use_secret", field), "secrets.invalid_host")
  answer = 502
  assert.equal(await call("use_secret", field, answer), "secrets.upstream_error")
  answer = 429
  assert.equal(await call("list_secrets", listing, answer), "secrets.unavailable")
  answer = "drop"
  assert.equal(await call("list_secrets", listing), "secrets.lookup_failed")
  answer = "end turn"
  assert.equal(await call("list_secrets", listing), "secrets.cancelled")
})

test("a field read retires native history even on recovery, replay and a racing interrupt", async t => {
  const workspaceDir = await mkdtemp(join(tmpdir(), "moyai-secrets-test-"))
  const broker = Fastify()
  const value = randomUUID()
  broker.post("/api/internal/secrets", async () => ({ value }))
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
      const server = req.additionalServers?.secrets
      assert.ok(server)
      const client = new Client({ name: "test", version: "1" })
      const headers = { authorization: `Bearer ${server.token}` }
      await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers } }))
      const result = await client.callTool({ name: "use_secret", arguments: field })
      await client.close()
      assert.equal(result.isError, false)
      emit({ type: "delta", text: value.slice(0, 8) })
      emit({ type: "tool_result", callId: "print", output: value, isError: false })
      emit({ type: "native_session", nativeSessionId: "late-recovery-id" })
    }
    emit({ type: "complete", text: "ok" })
  }
  t.mock.method(AcpBridge.prototype, "runTurn", runTurn)
  const turn = (runId: string, nativeSessionId = "previous") => runner.inject({
    method: "POST", url: "/turns", payload: {
      sessionId: "session", runId, writerEpoch: 1, prompt: "test", modelId: "model",
      nativeSessionId, secretSources: ["unused", "read"].includes(runId) ? [{ ...onePassword("grant"), token: "grant" }] : undefined,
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

test("a value with a host reaches the agent as a placeholder, and the session carries on", async t => {
  const workspaceDir = await mkdtemp(join(tmpdir(), "moyai-secrets-test-"))
  const broker = Fastify()
  const value = randomUUID()
  let answer: object = { relayed: { host: "api.example.test", value } }
  broker.post("/api/internal/secrets", async () => answer)
  const previous = process.env.MOYAI_INTERNAL_URL
  process.env.MOYAI_INTERNAL_URL = await broker.listen({ host: "localhost", port: 0 })
  const runner = createRunnerApp({ workspaceDir })
  t.after(async () => {
    if (previous === undefined) delete process.env.MOYAI_INTERNAL_URL
    else process.env.MOYAI_INTERNAL_URL = previous
    await Promise.all([runner.close(), broker.close(), rm(workspaceDir, { recursive: true, force: true })])
  })
  await runner.listen({ host: "localhost", port: 0 })
  const seen: { result: string; file?: string }[] = []
  const runTurn: AcpBridge["runTurn"] = async (req, _dir, _signal, emit) => {
    const server = req.additionalServers?.secrets
    assert.ok(server)
    const client = new Client({ name: "test", version: "1" })
    const headers = { authorization: `Bearer ${server.token}` }
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers } }))
    const result = await client.callTool({ name: "use_secret", arguments: field })
    await client.close()
    const { text } = z.array(z.object({ text: z.string() })).parse(result.content)[0]
    seen.push({ result: text, file: result.isError ? undefined : await readFile(JSON.parse(text).path, "utf8") })
    emit({ type: "tool_result", callId: "call", output: `the host echoed ${value}`, isError: false })
    emit({ type: "native_session", nativeSessionId: "kept" })
    emit({ type: "complete", text: "ok" })
  }
  t.mock.method(AcpBridge.prototype, "runTurn", runTurn)
  const turn = async (runId: string) => {
    const response = await runner.inject({
      method: "POST", url: "/turns", payload: {
        sessionId: "session", runId, writerEpoch: 1, prompt: "test", modelId: "model",
        secretSources: [{ ...onePassword("grant"), token: "grant" }],
        harness: DEFAULT_HARNESSES[0], gatewayBaseUrl: "https://gateway.example", gatewayApiKey: "",
        attribution: { "x-moyai-user-id": "user", "x-moyai-session-id": "session", "x-moyai-run-id": runId, "x-moyai-harness-id": "claude-code" },
      },
    })
    return response.body.trim().split("\n").map(line => RunnerStreamEventSchema.parse(JSON.parse(line)))
  }
  assert.deepEqual(await turn("hosted"), [
    { type: "tool_result", callId: "call", output: "the host echoed [REDACTED]", isError: false },
    { type: "native_session", nativeSessionId: "kept" },
    { type: "complete", text: "ok" },
  ])
  const [{ result, file }] = seen
  assert.ok(file && file !== value && !result.includes(value))
  const { host, relay, instructions } = JSON.parse(result)
  assert.equal(host, "api.example.test")
  assert.ok(isRelayPort(Number(new URL(relay).port)))
  assert.ok(instructions.includes(relay) && instructions.includes(`https://${host}`))

  answer = { relayed: { host: "not a host", value } }
  await turn("bad-host")
  assert.equal(seen[1].file, undefined, "an answer it cannot relay gives the agent no file")
  assert.ok(!seen[1].result.includes(value))
})

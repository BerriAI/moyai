import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "node:test"
import Fastify from "fastify"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { DEFAULT_HARNESSES, RunnerTurnRequestSchema, type RunnerStreamEvent } from "@moyai/shared"
import { AcpBridge, turnMcpServers } from "./acp-bridge.js"
import { Computer } from "./computer/computer.js"
import { Capture } from "./computer/capture.js"
import { Display } from "./computer/display.js"
import { CaptureFiles } from "./computer/files.js"
import { createRunnerApp } from "./index.js"
import { registerComputer } from "./computer/routes.js"
import { computerEvents } from "./computer/events.js"
import { openAttachment } from "./attachments.js"

const req = RunnerTurnRequestSchema.parse({
  sessionId: "session", runId: "first", writerEpoch: 1, prompt: "Test desktop",
  harness: DEFAULT_HARNESSES[0], modelId: "test", computerKey: randomUUID(),
  gatewayBaseUrl: "https://gateway.example.test/v1", gatewayApiKey: "example",
  attribution: { "x-moyai-user-id": "sample", "x-moyai-session-id": "session", "x-moyai-run-id": "first", "x-moyai-harness-id": "claude-code" },
})

it("allows MCP discovery only inside the current turn and never starts a desktop for discovery", async t => {
  const app = Fastify()
  const computer = registerComputer(app)
  await app.listen({ port: 0, host: "localhost" })
  t.after(() => app.close())
  const first = new AbortController()
  const local = computer.begin(req, first.signal)!
  const turn = { ...req, computer: local }
  assert.deepEqual(turnMcpServers(turn), [])
  assert.deepEqual(turnMcpServers(turn, { mcpCapabilities: { http: true } }).map(s => s.name), ["computer"])
  assert.ok(!("computer" in RunnerTurnRequestSchema.parse(turn)), "a wire request cannot supply a local endpoint")
  const headers = { authorization: "Bearer " + local.token }
  const client = new Client({ name: "test-client", version: "1" })
  await client.connect(new StreamableHTTPClientTransport(new URL(local.url), { requestInit: { headers } }))
  assert.match(client.getInstructions() ?? "", /start_recording.*stop_recording.*Computer panel/)
  const tools = (await client.listTools()).tools
  assert.deepEqual(tools.map(t => t.name), ["browser", "desktop", "capture", "request_handoff"])
  assert.match(tools.find(t => t.name === "browser")?.description ?? "", /Work directly in the browser/)
  assert.match(tools.find(t => t.name === "request_handoff")?.description ?? "", /only the user can perform/)
  await client.close()
  assert.equal((await app.inject({ method: "GET", url: "/computer", headers })).statusCode, 403)
  const owner = { "x-moyai-computer": req.computerKey! }
  const state = await app.inject({ method: "GET", url: "/computer", headers: owner })
  assert.equal(state.json().running, false)
  const probe = () => app.inject({ method: "POST", url: "/computer/mcp", headers, payload: {} })
  first.abort()
  assert.equal((await probe()).statusCode, 403)
  await computer.end()
  const next = computer.begin({ ...req, runId: "second" }, new AbortController().signal)!
  assert.ok(next.token !== local.token)
  assert.equal((await probe()).statusCode, 403)
  await computer.end()
  assert.throws(() => computer.begin({ ...req, computerKey: randomUUID() }, first.signal), /binding changed/)
  await computer.reset()
  assert.equal((await app.inject({ method: "GET", url: "/computer", headers: owner })).statusCode, 403)
})

it("only a turn with computer access can attach a published desktop capture", async t => {
  const dir = await mkdtemp(join(tmpdir(), "desktop-attachment-"))
  const app = Fastify()
  const desktop = registerComputer(app)
  await app.listen({ port: 0 })
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }) })
  t.mock.method(Display, "start", async () => ({ dir, close: async () => {} }))
  let path = ""
  t.mock.method(Capture.prototype, "screenshot", async function (this: Capture) {
    const data = Buffer.from("captured")
    path = await this.files.save("screenshot", file => writeFile(file, data))
    return { data, path }
  })
  const first = desktop.begin(req, new AbortController().signal)!
  const capture = await app.inject({ method: "POST", url: "/computer", headers: { "x-moyai-computer": req.computerKey! },
    payload: { action: "screenshot" } })
  assert.equal(capture.statusCode, 200)
  await desktop.end()
  assert.equal(desktop.begin({ ...req, runId: "second", computerKey: undefined }, new AbortController().signal), undefined)
  const probe = await app.inject({ method: "POST", url: "/computer/mcp",
    headers: { authorization: "Bearer " + first.token }, payload: {} })
  assert.equal(probe.statusCode, 403)
  const attach = () => openAttachment(join(dir, "workspace"), path, desktop.readCapture)
  await assert.rejects(attach)
  const next = new AbortController()
  assert.ok(desktop.begin({ ...req, runId: "third" }, next.signal))
  const file = await attach()
  try { assert.equal(await file.handle.readFile("utf8"), "captured") }
  finally { await file.handle.close() }
  next.abort()
  await assert.rejects(attach)
  await desktop.end()
  await desktop.reset()
  assert.ok(desktop.begin({ ...req, runId: "fresh" }, new AbortController().signal))
  await assert.rejects(attach)
  await desktop.end()
})

it("keeps benchmark captures until removed and never serves a replacement symlink", async t => {
  const dir = await mkdtemp(join(tmpdir(), "captures-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const files = new CaptureFiles(dir)
  const paths = []
  for (let i = 0; i < 100; i++) {
    paths.push(await files.save("screenshot", path => writeFile(path, String(i))))
  }
  const saved = await files.list()
  assert.equal(saved.length, 100)
  assert.equal(await readFile(paths[0], "utf8"), "0")
  await rm(paths[0])
  await rm(paths[1])
  await symlink(paths[2], paths[1])
  assert.equal(await files.read(saved[0].id), undefined)
  assert.equal(await files.read(saved[1].id), undefined)
  assert.deepEqual(await files.list(), saved.slice(2))
})

it("cleans partial captures after a write failure without losing earlier work", async t => {
  const dir = await mkdtemp(join(tmpdir(), "captures-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const files = new CaptureFiles(dir)
  await files.save("screenshot", path => writeFile(path, "saved"))
  const before = await readdir(dir)
  await assert.rejects(files.save("screenshot", async path => {
    await writeFile(path, "partial")
    throw new Error("Disk full")
  }), /Disk full/)
  assert.deepEqual(await readdir(dir), before)
  assert.equal((await files.list()).length, 1)
})

it("finishes an unrelated turn while the desktop is still starting", async t => {
  const computer = new Computer()
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  t.mock.method(Display, "start", async () => {
    await pending
    throw new Error("Display unavailable")
  })
  const opening = assert.rejects(computer.action({ action: "open" }), /Display unavailable/)
  const done = computer.finishTurn().then(() => true)
  const immediate = await Promise.race([done, new Promise(resolve => setImmediate(resolve, false))])
  release()
  await opening
  assert.equal(immediate, true)
  assert.equal(computer.busy, false)
})

it("reports a recording failure without replacing the adapter result", async t => {
  const home = await mkdtemp(join(tmpdir(), "moyai-recording-home-"))
  const originalHome = process.env.HOME
  process.env.HOME = home
  t.after(async () => {
    if (originalHome === undefined) delete process.env.HOME
    else process.env.HOME = originalHome
    await rm(home, { recursive: true, force: true })
  })
  const app = createRunnerApp({ computer: true })
  await app.listen({ port: 0, host: "localhost" })
  t.after(() => app.close())
  t.mock.method(Computer.prototype, "finishTurn", async () => { throw new Error("encoder failed") })
  const results: RunnerStreamEvent[] = [{ type: "complete", text: "Done" }, { type: "error", message: "Agent error" }]
  t.mock.method(AcpBridge.prototype, "runTurn", async (...[turn, , , emit]: Parameters<AcpBridge["runTurn"]>) => {
    emit(results.find(result => result.type === turn.runId)!)
  })
  for (const result of results) {
    const response = await app.inject({ method: "POST", url: "/turns", payload: { ...req, runId: result.type } })
    const events = response.body.trim().split("\n").map(line => JSON.parse(line))
    assert.deepEqual(events.at(-1), result)
    assert.deepEqual(events.slice(0, -2), result.type === "complete" ? [{ type: "knowledge", entries: [] }] : [])
    assert.equal(events.at(-2).type, "status")
    assert.match(events.at(-2).message, /recording/)
  }
})

it("removes raw screen data and keyboard input from ACP events but preserves other tools", () => {
  const events: RunnerStreamEvent[] = []
  const emit = computerEvents(e => events.push(e))
  const input = { action: "fill", value: "private example" }
  emit({ type: "tool_call", callId: "1", name: "computer: browser", input })
  emit({ type: "tool_call", callId: "2", name: "Guardian Review", input: { action: { server: "computer", input } } })
  emit({ type: "tool_result", callId: "2", output: "private review", isError: false })
  emit({ type: "tool_result", callId: "1", output: "private screen", isError: false })
  emit({ type: "approval_request", approvalId: "3", toolName: "mcp__computer__desktop", input, summary: "edit" })
  emit({ type: "tool_call", callId: "5", name: "computer_browser", input })
  emit({ type: "tool_result", callId: "5", output: "private browser content", isError: false })
  const other = { type: "tool_result", callId: "4", output: "lint passed", isError: false } as const
  emit(other)
  assert.equal(events.length, 8)
  assert.ok(!JSON.stringify(events).includes("private"))
  assert.deepEqual(events.at(-1), other)
})

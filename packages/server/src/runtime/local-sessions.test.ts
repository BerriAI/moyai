import assert from "node:assert/strict"
import { spawn, type ChildProcess } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"
import { connect, createServer as createTcpServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { Readable, type Duplex } from "node:stream"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { it, type TestContext } from "node:test"
import { WebSocket } from "ws"
import { CALLBACK_TARGET, ComputerCommand, ComputerId, LocalRunnerTarget, UPLOAD_CONTENT_TYPE, type Session, type SessionEvent } from "@moyai/shared"
import { Tunnel } from "@moyai/shared/tunnel"
import { loadConfig } from "../config.js"
import { MemoryStore } from "../db/store.js"
import { createServer } from "../index.js"
import { injectAsUser } from "../auth/auth.js"
import { internalMcpAccess } from "./delegation-access.js"
import { accountComputerId, LocalSessions, localizeRunnerRequest } from "./local-sessions.js"

const runnerEntry = fileURLToPath(new URL("../../../runner/src/index.ts", import.meta.url))

const harness = `#!${process.execPath}
const fs = require("node:fs")
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\\n")
const say = text => send({ method: "session/update", params: { sessionId: "native", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } })
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
let stopped = false
require("node:readline").createInterface({ input: process.stdin }).on("line", async line => {
  const { id, method, params } = JSON.parse(line)
  if (method === "session/cancel") { stopped = true; return }
  if (id === undefined) return
  if (method === "initialize") return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
  if (method === "session/new") return send({ id, result: { sessionId: "native" } })
  if (method !== "session/prompt") return send({ id, result: {} })
  const prompt = params.prompt[0].text
  if (prompt.includes("SLOW")) for (let i = 1; i <= 8 && !stopped; i++) { fs.appendFileSync("ticks.txt", i + "\\n"); say("tick" + i + " "); await wait(400) }
  else if (prompt.includes("CALLBACK")) {
    const base = process.env.MOYAI_INTERNAL_URL
    const status = async path => (await fetch(base + path, { method: "POST", headers: { cookie: "moyai_session=x" } })).status
    say(JSON.stringify([await status("/api/internal/slack"), await status("/api/sessions"), await status("/api/internal/computers/streams")]))
  } else { fs.writeFileSync("made.txt", process.cwd()); say("done " + (process.env.GITHUB_TOKEN || "no-token")) }
  send({ id, result: { stopReason: stopped ? "cancelled" : "end_turn" } })
})
`

/** Stands in for the desktop app: dials out, starts real runner processes and carries bytes. */
class TestComputer {
  readonly installId = randomUUID()
  /** Moyai's id for it, known once connected. */
  id: string = randomUUID()
  readonly released: string[] = []
  answersReleases = true
  readonly runners = new Map<string, Promise<{ port: number; process: ChildProcess }>>()
  socket?: WebSocket
  tunnel?: Tunnel
  closeCode?: number
  private callbackPort = 0
  private readonly callbacks = createTcpServer(socket => {
    const stream = this.tunnel!.open(CALLBACK_TARGET)
    pair(socket, stream)
  })

  constructor(public origin: string, private readonly root: string, private readonly path: string) {}

  async listen() {
    this.callbacks.listen(0, "127.0.0.1")
    await once(this.callbacks, "listening")
    this.callbackPort = (this.callbacks.address() as AddressInfo).port
  }

  async connect() {
    const socket = this.socket = new WebSocket(this.origin.replace("http", "ws") + "/api/computers/connect", { origin: this.origin })
    socket.once("close", code => { this.closeCode = code; this.tunnel?.close() })
    await once(socket, "open")
    let accepted!: () => void
    const ready = new Promise<void>((resolve, reject) => { accepted = resolve; socket.once("close", () => reject(new Error("closed"))) })
    const tunnel = this.tunnel = new Tunnel({ send: data => { if (socket.readyState === 1) socket.send(data) }, close: () => socket.close() }, "computer", {
      open: (target, stream) => void this.serve(LocalRunnerTarget.parse(JSON.parse(target)), stream).catch(() => stream.destroy()),
      message: value => {
        const command = ComputerCommand.parse(value)
        if (command.type === "release") {
          this.released.push(command.sandboxId)
          if (this.answersReleases) tunnel.message({ type: "released", sandboxId: command.sandboxId })
          return
        }
        this.id = command.computerId
        accepted()
      },
    })
    socket.on("message", (data, binary) => { if (binary) tunnel.receive(data as Buffer) })
    tunnel.message({ type: "hello", computerId: this.installId, name: "Test Mac", platform: "darwin", version: "1", callbackUrl: `http://127.0.0.1:${this.callbackPort}` })
    await ready
  }

  async drop() { this.socket!.terminate(); await once(this.socket!, "close").catch(() => {}) }

  /** Answers streams directly, to play a computer that misbehaves. */
  serveRaw?: (stream: Duplex) => void

  private async serve(target: LocalRunnerTarget, stream: Duplex) {
    if (this.serveRaw) return this.serveRaw(stream)
    let runner = this.runners.get(target.sandboxId)
    if (!runner) this.runners.set(target.sandboxId, runner = this.start(target))
    pair(connect((await runner).port, "127.0.0.1"), stream)
  }

  private async start({ sandboxId, folder, accessKey }: LocalRunnerTarget) {
    const probe = createTcpServer().listen(0, "127.0.0.1")
    await once(probe, "listening")
    const { port } = probe.address() as AddressInfo
    probe.close()
    const child = spawn(process.execPath, ["--import", "tsx", runnerEntry], { stdio: ["pipe", "pipe", "inherit"], env: {
      PATH: this.path, HOME: this.root, PORT: String(port), MOYAI_PROJECT_DIR: folder ?? join(this.root, "home"),
      MOYAI_WORKSPACE_DIR: join(this.root, "state", sandboxId), MOYAI_RUNNER_ACCESS_KEY: accessKey, OPENSANDBOX_ID: sandboxId,
      MOYAI_INTERNAL_URL: `http://127.0.0.1:${this.callbackPort}`,
    } })
    await once(child.stdout!, "data")
    return { port, process: child }
  }

  async stopRunner(sandboxId: string) {
    const { process: child } = await this.runners.get(sandboxId)!
    this.runners.delete(sandboxId)
    child.kill("SIGKILL")
    await once(child, "exit")
  }

  async close() {
    this.socket?.terminate()
    this.callbacks.close()
    for (const id of [...this.runners.keys()]) await this.stopRunner(id)
  }
}

function pair(a: Duplex, b: Duplex) {
  const close = () => { a.destroy(); b.destroy() }
  for (const stream of [a, b]) stream.on("error", close).once("close", close)
  a.pipe(b).pipe(a)
}

async function setup(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "moyai-local-sessions-")))
  await mkdir(join(root, "bin"))
  await mkdir(join(root, "home", "code"), { recursive: true })
  await writeFile(join(root, "home", "keep.txt"), "mine")
  await writeFile(join(root, "bin", "moyai-custom-acp"), harness)
  await chmod(join(root, "bin", "moyai-custom-acp"), 0o755)
  const store = new MemoryStore()
  const server = await createServer({ store, config: loadConfig({ MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false", MOYAI_CHECKPOINT_STORAGE: "local" }) })
  const origin = await server.app.listen({ port: 0, host: "127.0.0.1" })
  const computer = new TestComputer(origin, root, join(root, "bin") + delimiter + process.env.PATH)
  await computer.listen()
  t.after(async () => { await computer.close(); await server.close(); await rm(root, { recursive: true, force: true }) })
  const api = async (method: string, path: string, body?: object) => {
    const response = await fetch(origin + path, { method, ...(body && { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) })
    return { status: response.status, body: await response.json() as any }
  }
  const enable = (settings: object = { enabled: true }) => api("PUT", "/api/admin/settings/local-sessions", settings)
  const start = (prompt: string, folder?: string) => api("POST", "/api/sessions", { prompt, harnessId: "custom", modelId: "model", computer: { id: computer.id, folder } })
  const settled = async (id: string, statuses = ["idle", "failed"]) => {
    for (let i = 0; i < 300; i++) {
      const session = await store.getSession(id)
      if (session && statuses.includes(session.status) && !(await store.listRuns(id)).some(run => !run.finishedAt)) return session
      await delay(50)
    }
    assert.fail(`Session did not settle: ${JSON.stringify((await store.listEvents(id)).slice(-4))}`)
  }
  const until = async (check: () => Promise<boolean>, tries = 200) => {
    for (let i = 0; i < tries; i++) { if (await check()) return; await delay(50) }
    assert.fail("Timed out")
  }
  const reply = (events: SessionEvent[]) => events.filter(event => event.kind === "assistant_message").at(-1)?.payload.text
  return { root, store, server, computer, api, enable, start, settled, until, reply }
}

/** How the server reaches a session's runner. */
const runnerOf = (server: Awaited<ReturnType<typeof createServer>>, session: Session) =>
  (server.orchestrator as unknown as { runner(of: Session): Promise<{ endpoint: string; headers: Record<string, string> }> }).runner(session)

it("stays off until an admin turns it on, and turning it off disconnects computers", async t => {
  const { computer, api, enable, start } = await setup(t)
  await assert.rejects(computer.connect(), /closed/)
  assert.equal(computer.closeCode, 4403)
  assert.equal((await start("hi")).status, 403)
  const saved = await enable()
  assert.equal(saved.status, 200)
  assert.deepEqual(saved.body, (await api("GET", "/api/admin/settings/local-sessions")).body)
  assert.equal(saved.body.enabled, true)
  assert.equal((await start("hi")).status, 404)
  await computer.connect()
  const { body } = await api("GET", "/api/computers")
  assert.deepEqual(body.computers, [{ id: computer.id, name: "Test Mac", platform: "darwin", online: true }])
  assert.equal((await api("POST", "/api/sessions", { prompt: "x", computer: { id: computer.id }, parentSessionId: "sess-1" })).status, 400)
  await enable({ enabled: false })
  assert.equal((await start("hi")).status, 403)
})

it("preserves disabled app access when an older settings page saves", async t => {
  const { enable, api } = await setup(t)
  assert.equal((await enable({ enabled: true, computerUse: false })).status, 200)
  const saved = await enable({ enabled: true, requireApproval: true })
  assert.equal(saved.status, 200)
  assert.deepEqual(saved.body, { enabled: true, requireApproval: true, computerUse: false })
  assert.deepEqual((await api("GET", "/api/admin/settings/local-sessions")).body, saved.body)
  assert.equal((await enable({ enabled: true, computerUse: true })).body.computerUse, true)
})

it("keeps valid output and the terminal event around a malformed journal entry", async () => {
  const upstream = Readable.from([Buffer.from('{"type":"delta"}\nbad\n{"type":"complete"}\n')]) as IncomingMessage
  let output = "", seen = 0
  const response = { write(chunk: Buffer) { output += chunk.toString(); return true } } as ServerResponse
  const result = await LocalSessions.prototype["pump"](upstream, response, () => { seen++ })
  assert.equal(output, '{"type":"delta"}\n{"type":"complete"}\n')
  assert.equal(seen, 3)
  assert.equal(result, "finished")
})

it("reuses a local upload after disconnect and after local sessions are disabled", async t => {
  const { server, computer, enable, api, settled } = await setup(t)
  await enable()
  await computer.connect()
  const upload = await server.app.inject({ method: "POST", url: "/api/uploads?name=notes.md",
    payload: Buffer.from("notes"), headers: { "content-type": UPLOAD_CONTENT_TYPE } })
  assert.equal(upload.statusCode, 201, upload.body)
  const operationKey = randomUUID()
  const send = (key = operationKey) => api("POST", "/api/sessions", { computer: { id: computer.id }, prompt: "read notes",
    harnessId: "custom", modelId: "model", operationKey: key, uploadIds: [upload.json().id] })
  const first = await send()
  assert.equal(first.status, 201, JSON.stringify(first.body))
  await settled(first.body.session.id)
  await computer.drop()
  const checkRetry = async () => {
    const retry = await send()
    assert.equal(retry.status, 201, JSON.stringify(retry.body))
    assert.equal(retry.body.session.id, first.body.session.id)
    assert.equal(retry.body.run.id, first.body.run.id)
  }
  assert.equal((await send(randomUUID())).status, 409)
  await checkRetry()
  await enable({ enabled: false })
  assert.equal((await send(randomUUID())).status, 403)
  await checkRetry()
})

it("runs several sessions on the person's own files and keeps them across a restart", async t => {
  const { root, store, computer, api, enable, start, settled, reply } = await setup(t)
  await enable()
  await computer.connect()
  const [home, code] = await Promise.all([start("write it"), start("write it", join(root, "home", "code"))])
  assert.equal(home.status, 201, JSON.stringify(home.body))
  const first = await settled(home.body.session.id), second = await settled(code.body.session.id)
  assert.equal(reply(await store.listEvents(first.id)), "done no-token", JSON.stringify(await store.listEvents(first.id)))
  assert.equal(await readFile(join(root, "home", "made.txt"), "utf8"), join(root, "home"))
  assert.equal(await readFile(join(root, "home", "code", "made.txt"), "utf8"), join(root, "home", "code"))
  assert.equal(second.sandboxId, `local-${second.id}`)
  assert.equal((await api("POST", `/api/sessions/${first.id}/checkpoint`)).status, 409)
  const files = await api("GET", `/api/sessions/${first.id}/workspace/files?path=.`)
  assert.ok(files.body.entries?.some((entry: { name: string }) => entry.name === "keep.txt"), JSON.stringify(files))

  await computer.stopRunner(first.sandboxId!)
  await api("POST", `/api/sessions/${first.id}/messages`, { content: "write it again" })
  await delay(100)
  const again = await settled(first.id)
  assert.equal(again.status, "idle", JSON.stringify((await store.listEvents(first.id)).at(-1)))
  assert.equal(again.nativeSessionId, "native")
  assert.ok(!(await store.listEvents(first.id)).some(event => event.payload.code === "sandbox_restarted" || event.kind === "sandbox_released"))
  assert.deepEqual((await readdir(join(root, "home"))).sort(), ["code", "keep.txt", "made.txt"])
})

it("continues a turn after the connection drops, without repeating or losing output", async t => {
  const { root, store, computer, enable, start, settled, until, reply } = await setup(t)
  await enable()
  await computer.connect()
  const { body } = await start("SLOW")
  const id = body.session.id as string
  await until(async () => (await store.listEvents(id)).some(event => String(event.payload.text).includes("tick2")))
  await computer.drop()
  await delay(1200)
  assert.equal((await store.getSession(id))!.status, "running")
  await computer.connect()
  await settled(id)
  const events = await store.listEvents(id)
  const ticks = Array.from({ length: 8 }, (_, i) => `tick${i + 1}`)
  assert.deepEqual(events.filter(event => event.kind === "assistant_delta").map(event => event.payload.text).join("").trim().split(" "), ticks)
  assert.equal(String(reply(events)).trim(), ticks.join(" "))
  assert.equal(await readFile(join(root, "home", "ticks.txt"), "utf8"), "1\n2\n3\n4\n5\n6\n7\n8\n")
})

it("lets a restarted server wait for a computer that is asleep", async t => {
  const { store, server, computer, enable, start, settled, until } = await setup(t)
  await enable()
  await computer.connect()
  const id = (await start("SLOW")).body.session.id as string
  await until(async () => (await store.listEvents(id)).some(event => String(event.payload.text).includes("tick2")))
  const { endpoint, headers } = await runnerOf(server, (await store.getSession(id))!)
  const [run] = await store.listRuns(id)
  await computer.drop()
  await delay(300)
  const resumed = fetch(`${endpoint}/turns/${run.id}/events?${new URLSearchParams({ sessionId: id, epoch: String(run.writerEpoch), after: "0" })}`, { headers })
  assert.equal((await resumed).status, 200)
  await computer.connect()
  assert.match(await (await resumed).text(), /tick8[\s\S]*"type":"complete"/)
  await settled(id)
})

it("stops a turn while the computer is away, and tells the computer when it returns", async t => {
  const { root, store, computer, api, enable, start, settled, until } = await setup(t)
  await enable()
  await computer.connect()
  const { body } = await start("SLOW")
  const id = body.session.id as string
  await until(async () => (await store.listEvents(id)).some(event => String(event.payload.text).includes("tick2")))
  await computer.drop()
  await delay(300)
  assert.equal((await api("POST", `/api/sessions/${id}/interrupt`)).status, 200)
  await settled(id)
  assert.equal((await store.listRuns(id))[0].status, "interrupted")
  const offline = await api("POST", `/api/sessions/${id}/messages`, { content: "write it" })
  assert.equal(offline.status, 202)
  await delay(100)
  await settled(id)
  assert.match(String((await store.listEvents(id)).at(-1)!.payload.message), /Test Mac is offline/)
  assert.equal((await store.listLocalStops(computer.id)).length, 1)
  await computer.connect()
  await until(async () => (await store.listLocalStops(computer.id)).length === 0)
  assert.ok((await readFile(join(root, "home", "ticks.txt"), "utf8")).length <= 16)
  await api("POST", `/api/sessions/${id}/messages`, { content: "write it" })
  await delay(100)
  assert.equal((await settled(id)).status, "idle", JSON.stringify((await store.listEvents(id)).at(-1)))
})

it("keeps a stop when the connection breaks before the computer answers", async t => {
  const { store, computer, api, enable, start, settled, until } = await setup(t)
  await enable()
  await computer.connect()
  const { body } = await start("SLOW")
  const id = body.session.id as string
  await until(async () => (await store.listEvents(id)).some(event => String(event.payload.text).includes("tick2")))
  // A sleeping computer looks connected until the next heartbeat.
  computer.serveRaw = stream => { stream.destroy() }
  assert.equal((await api("POST", `/api/sessions/${id}/interrupt`)).status, 200)
  assert.equal((await store.listLocalStops(computer.id)).length, 1)
  computer.serveRaw = undefined
  await computer.drop()
  await computer.connect()
  await settled(id)
  assert.equal((await store.listRuns(id))[0].status, "interrupted")
})

it("still stops a turn that reconnects before it sees the stop", async t => {
  const { root, store, computer, api, enable, start, settled, until } = await setup(t)
  await enable()
  await computer.connect()
  const { body } = await start("SLOW")
  const id = body.session.id as string
  await until(async () => (await store.listEvents(id)).some(event => String(event.payload.text).includes("tick2")))
  // The waiting turn never learns about the stop, as if it had reconnected just before it was recorded.
  t.mock.method(store, "hasLocalStop", async () => false)
  await computer.drop()
  await delay(200)
  assert.equal((await api("POST", `/api/sessions/${id}/interrupt`)).status, 200)
  await computer.connect()
  await settled(id)
  assert.equal((await store.listRuns(id))[0].status, "interrupted")
  assert.ok((await readFile(join(root, "home", "ticks.txt"), "utf8")).length < 16)
})

it("delivers a stop even when the runners of earlier ones hang or fail", async t => {
  const { store, computer, enable, start, settled, until } = await setup(t)
  await enable()
  await computer.connect()
  const { body } = await start("hello")
  const id = body.session.id as string
  await settled(id)
  await computer.drop()
  for (const runId of ["hangs", "fails", "works"]) await store.requestLocalStop({ runId, sandboxId: `local-${id}`, computerId: computer.id })
  let hanging = 0
  computer.serveRaw = stream => {
    stream.once("data", request => {
      if (String(request).includes("/turns/hangs/")) hanging++
      else if (String(request).includes("/turns/works/")) stream.end("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n{}")
      else stream.destroy()
    })
  }
  await computer.connect()
  await until(async () => (await store.listLocalStops(computer.id)).length === 2)
  assert.deepEqual((await store.listLocalStops(computer.id)).map(stop => stop.runId), ["hangs", "fails"])
  // The next heartbeat retries the one that failed, and leaves the one still under way alone.
  await store.requestLocalStop({ runId: "works", sandboxId: `local-${id}`, computerId: computer.id })
  await until(async () => (await store.listLocalStops(computer.id)).length === 2, 400)
  assert.equal(hanging, 1)
})

it("ends a turn whose computer sends an endless event", async t => {
  const { store, computer, enable, start, settled } = await setup(t)
  await enable()
  await computer.connect()
  computer.serveRaw = stream => {
    stream.once("data", request => {
      if (!String(request).startsWith("POST /turns ")) return void stream.end("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n{}")
      stream.write("HTTP/1.1 200 OK\r\ncontent-type: application/x-ndjson\r\n\r\n")
      const chunk = Buffer.alloc(1024 * 1024, 120)
      const more = () => { if (!stream.destroyed) stream.write(chunk, () => setImmediate(more)) }
      more()
    })
  }
  const { body } = await start("hi")
  assert.equal((await settled(body.session.id)).status, "failed")
  assert.match(String((await store.listEvents(body.session.id)).at(-1)!.payload.message), /too large/)
})

it("does not let Always allow skip required approvals", async t => {
  const { store, api, computer, enable, start, settled } = await setup(t)
  await enable()
  await computer.connect()
  const { body } = await start("write it")
  const session = await settled(body.session.id)
  await enable({ enabled: true, requireApproval: true })
  assert.equal((await api("PATCH", `/api/sessions/${session.id}`, { permissionMode: "yolo" })).status, 403)
  const run = (await store.listRuns(session.id))[0]
  await store.updateRun(run.id, { finishedAt: null, status: "running" })
  await store.createApproval({ id: "ap-1", sessionId: session.id, runId: run.id, toolName: "Bash", summary: "", input: {}, status: "pending", decidedBy: null, decidedAt: null, createdAt: new Date().toISOString() })
  assert.equal((await api("POST", "/api/approvals/ap-1/decide", { approved: true, always: true })).status, 403)
  assert.equal((await store.getApproval("ap-1"))?.status, "pending")
})

it("lets other sessions read a session on a computer, and only its owner work in it", async t => {
  const { root, store, server, computer, api, enable, start, settled } = await setup(t)
  await enable()
  await computer.connect()
  const id = (await start("hello")).body.session.id as string
  const session = await settled(id)
  // Every turn writes this file, so it shows whether one ran.
  await rm(join(root, "home", "made.txt"))
  const cloud = (await api("POST", "/api/sessions", { title: "cloud" })).body.session.id as string
  const { userId, teamId } = session
  const refused = /only the owner can work in it/

  // Another session's tools, called as its agent would.
  const running = async (runId: string, sessionId: string, sandboxId: string, writerEpoch: number) => {
    await store.updateSession(sessionId, { sandboxId, writerEpoch })
    await store.createRun({ id: runId, sessionId, operationKey: runId, status: "running", prompt: "x", harnessId: "custom", modelId: "model", sandboxId, writerEpoch,
      initiatorUserId: userId, initiatorSource: "web", traceId: null, error: null, startedAt: new Date().toISOString(), finishedAt: null })
    const { token } = internalMcpAccess(server.config, "orchestration", { runId, sessionId, userId, writerEpoch, sandboxId })
    return async (method: string, params: object) => {
      const response = await server.app.inject({ method: "POST", url: `/api/internal/orchestration/${runId}`,
        headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream" }, payload: { jsonrpc: "2.0", id: 1, method, params } })
      assert.equal(response.statusCode, 200, response.body)
      return JSON.parse(response.body).result
    }
  }
  const other = await running("run-cloud", cloud, "sbx-cloud", 1)
  const tool = (name: string, args: object = {}) => other("tools/call", { name, arguments: { sessionId: id, ...args } }).then(result => JSON.stringify(result.content))
  assert.match(await tool("read_session"), /done|hello/)
  assert.match(await tool("send_message", { prompt: "write it" }), refused)
  assert.match(await tool("interrupt_session"), refused)
  assert.match(await tool("delete_session"), refused)

  // The web API, called by an agent as the owner.
  const owner = { id: userId, teamId, email: "", name: "", role: "admin" as const }
  const acting = (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, payload?: object) =>
    injectAsUser(owner, headers => server.app.inject({ method, url, headers, payload }))
  const localRunId = (await store.listRuns(id))[0].id
  const input = { command: "git status" }
  await store.appendEvent(id, localRunId, "approval_request", { approvalId: "ap-private", toolName: "Bash", input })
  await store.createApproval({ id: "ap-private", sessionId: id, runId: localRunId, toolName: "Bash", summary: "", input,
    status: "pending", decidedBy: null, decidedAt: null, createdAt: new Date().toISOString() })
  for (const url of [`/api/sessions/${id}`, "/api/approvals"]) {
    const response = await acting("GET", url)
    assert.equal(response.statusCode, 200)
    assert.deepEqual(response.json().approvals, [], url)
    if (url === `/api/sessions/${id}`) {
      const events: SessionEvent[] = response.json().events
      assert.deepEqual(events.find(event => event.payload.approvalId === "ap-private")?.payload.input, input)
    }
    assert.equal((await api("GET", url)).body.approvals.length, 1, url)
  }
  await store.changeApproval((await store.getApproval("ap-private"))!, session, { status: "denied", decidedBy: userId, decidedAt: new Date().toISOString() })
  for (const [method, url, body] of [
    ["POST", `/api/sessions/${id}/messages`, { content: "write it" }], ["PATCH", `/api/sessions/${id}`, { permissionMode: "yolo" }],
    ["GET", `/api/sessions/${id}/workspace/files`], ["GET", `/api/sessions/${id}/git/patch`], ["DELETE", `/api/sessions/${id}`],
    ["PUT", "/api/admin/settings/local-sessions", { enabled: true, requireApproval: false }],
  ] as const) assert.equal((await acting(method, url, body)).statusCode, 403, `${method} ${url}`)

  // Turns that no person typed into Moyai.
  const turn = { sessionId: id, userId, teamId, prompt: "write it", operationKey: "op-x", interactive: true, userAuthored: true }
  const web = { source: "web" as const, userId }
  for (const [name, change] of Object.entries({
    agent: { initiator: web, userAuthored: false }, background: { initiator: web, background: true }, followup: { initiator: web, followup: true },
    slack: { initiator: { source: "slack" as const, userId } }, someone: { initiator: { ...web, userId: "someone" } }, nobody: {},
  })) await assert.rejects(server.orchestrator.startTurn({ ...turn, ...change }), refused, name)
  assert.equal((await store.listRuns(id)).length, 1)
  assert.ok(!(await readdir(join(root, "home"))).includes("made.txt"))

  // Its own agent cannot arrange for it to be woken later.
  await store.saveWake({ id: "wake-1", sessionId: id, userId, teamId, slack: false, originRunId: (await store.listRuns(id))[0].id, prompt: "write it", dueAt: new Date(0).toISOString(), authorized: true })
  await server.orchestrator.wakes.tick()
  assert.deepEqual(await store.sessionWakes({ sessionId: id }), [])
  assert.equal((await store.listRuns(id)).length, 1)
  const own = await running("run-local", id, session.sandboxId!, session.writerEpoch)
  const names = (await own("tools/list", {})).tools.map((item: { name: string }) => item.name) as string[]
  assert.ok(names.includes("read_session"))
  for (const name of ["schedule_task", "goal_create", "create_session", "delegate_to_bot"]) assert.ok(!names.includes(name), name)

  // Its owner still can.
  await store.updateRun("run-local", { status: "completed", finishedAt: new Date().toISOString() })
  assert.equal((await api("POST", `/api/sessions/${id}/messages`, { content: "write it" })).status, 202)
  await delay(100)
  assert.equal((await settled(id)).status, "idle")
  assert.ok((await readdir(join(root, "home"))).includes("made.txt"))
})

it("reports a turn as failed when the app restarted while it ran", async t => {
  const { store, server, computer, enable, start, settled, until } = await setup(t)
  await enable()
  await computer.connect()
  const { body } = await start("SLOW")
  const id = body.session.id as string
  await until(async () => (await store.listEvents(id)).some(event => String(event.payload.text).includes("tick2")))
  await computer.stopRunner(`local-${id}`)
  const session = await settled(id)
  assert.equal(session.status, "failed")
  assert.match(String((await store.listEvents(id)).findLast(event => event.kind === "error")!.payload.message), /app on your computer restarted/)
  assert.equal(session.sandboxId, `local-${id}`)

  // A restarted server resumes the turn with a new request, and gets the same answer.
  const { endpoint, headers } = await runnerOf(server, session)
  const [run] = await store.listRuns(id)
  const resumed = await fetch(`${endpoint}/turns/${run.id}/events?${new URLSearchParams({ sessionId: id, epoch: String(run.writerEpoch), after: "2" })}`, { headers })
  assert.equal(resumed.status, 200)
  assert.match(await resumed.text(), /app on your computer restarted/)
})

it("lets runners reach only Moyai's internal routes, without a browser session", async t => {
  const { store, computer, enable, start, settled, reply } = await setup(t)
  await enable()
  await computer.connect()
  const { body } = await start("CALLBACK")
  await settled(body.session.id)
  const [slack, sessions, streams] = JSON.parse(String(reply(await store.listEvents(body.session.id))))
  assert.notEqual(slack, 502)
  assert.equal(sessions, 404)
  assert.equal(streams, 404)
})

it("reaches a computer connected to another replica", async t => {
  const { store, server, enable, computer, settled, reply, until } = await setup(t)
  await enable()
  const secret = "s".repeat(32)
  const config = () => loadConfig({ MOYAI_AUTH_MODE: "dev", MOYAI_TEMPORAL_ENABLED: "false", MOYAI_CHECKPOINT_STORAGE: "local", MOYAI_SESSION_SECRET: secret })
  const [holder, other] = await Promise.all([createServer({ store, config: config() }), createServer({ store, config: config() })])
  t.after(async () => { await holder.close(); await other.close() })
  computer.origin = await holder.app.listen({ port: 0, host: "0.0.0.0" }).then(url => url.replace("0.0.0.0", "127.0.0.1"))
  const elsewhere = await other.app.listen({ port: 0, host: "127.0.0.1" })
  await computer.connect()
  const response = await fetch(elsewhere + "/api/sessions", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ prompt: "SLOW", harnessId: "custom", modelId: "model", computer: { id: computer.id } }),
  })
  const { session } = await response.json() as { session: { id: string } }
  await until(async () => (await store.listEvents(session.id)).some(event => String(event.payload.text).includes("tick2")))
  await computer.drop()
  await delay(300)
  await computer.connect()
  await settled(session.id)
  assert.match(String(reply(await store.listEvents(session.id))), /^tick1 tick2 .*tick8/)

  // A request can be larger than one message between replicas may be.
  const { endpoint, headers } = await runnerOf(other, (await store.getSession(session.id))!)
  const size = 3 * 1024 * 1024
  computer.serveRaw = stream => {
    let received = 0
    stream.on("data", chunk => {
      received += chunk.length
      if (received > size) stream.end("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok")
    })
  }
  const large = await fetch(`${endpoint}/preview`, { method: "POST", headers, body: Buffer.alloc(size) })
  assert.equal(await large.text(), "ok")
  computer.serveRaw = undefined

  // Stop reaches a replica that is not the one waiting for the computer.
  await fetch(`${elsewhere}/api/sessions/${session.id}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ content: "SLOW" }) })
  await until(async () => (await store.listEvents(session.id)).filter(event => String(event.payload.text).includes("tick2")).length > 2)
  await computer.drop()
  await delay(300)
  assert.equal((await fetch(`${computer.origin}/api/sessions/${session.id}/interrupt`, { method: "POST" })).status, 200)
  await settled(session.id)
  assert.equal((await store.listRuns(session.id)).filter(run => run.status === "interrupted").length, 1)
  // Only a sealed grant from a replica opens a stream.
  const stranger = new WebSocket(computer.origin.replace("http", "ws") + "/api/internal/computers/streams", { headers: { authorization: "Bearer nope" } })
  assert.equal((await once(stranger, "close"))[0], 1008)
  assert.ok(server)
})

it("keeps a computer with its owner and drops a replaced connection", async t => {
  const { store, computer, enable } = await setup(t)
  await enable()
  await computer.connect()
  const old = computer.socket!
  const closed = once(old, "close")
  await computer.connect()
  assert.equal((await closed)[0], 4409)
  assert.equal((await store.listComputers({ id: computer.id }))[0].online, true)
  const other = { id: computer.id, userId: "someone-else", name: "x", platform: "x", callbackUrl: "http://127.0.0.1:1", connectionId: "c", replicaUrl: null }
  assert.equal(await store.connectComputer(other), false)
  assert.equal(await store.touchComputer(computer.id, "stale", true), false)
})

it("knows one computer as a separate one for each account", () => {
  const install = randomUUID(), [first, second] = ["ada", "grace"].map(user => accountComputerId(user, install))
  assert.notEqual(first, second)
  assert.equal(accountComputerId("ada", install), first)
  assert.ok(ComputerId.safeParse(first).success)
})

it("cleans up on the computer only after a session is deleted, even if it was away", async t => {
  const { store, computer, api, enable, start, settled, until } = await setup(t)
  await enable()
  await computer.connect()
  const kept = (await start("hello")).body.session.id as string, deleted = (await start("hello")).body.session.id as string
  await settled(kept)
  await settled(deleted)
  await computer.drop()
  // A release that did not come from a deletion, such as one for a sandbox binding that went stale.
  await store.requestLocalStop({ runId: `local-${kept}`, sandboxId: `local-${kept}`, computerId: computer.id })
  assert.equal((await api("DELETE", `/api/sessions/${deleted}`)).status, 200)
  computer.answersReleases = false
  await computer.connect()
  await until(async () => computer.released.length === 1)
  // It dropped before it could clean up, so it is asked again.
  await computer.drop()
  computer.answersReleases = true
  await computer.connect()
  await until(async () => (await store.listLocalStops(computer.id)).length === 1)
  assert.deepEqual(computer.released, [`local-${deleted}`, `local-${deleted}`])
  assert.deepEqual((await store.listLocalStops(computer.id)).map(stop => stop.sandboxId), [`local-${kept}`])
})

it("removes sandbox-only parts of a turn and rewrites callback addresses", () => {
  const config = { internalUrl: "http://moyai.svc:8787", publicUrl: "https://moyai.example.com" }
  const body = localizeRunnerRequest("/turns", Buffer.from(JSON.stringify({
    env: { GITHUB_TOKEN: "t", MISE_DATA_DIR: "/workspace/x", ANTHROPIC_API_KEY: "k" }, gitHubRefresh: { capability: "c" }, workspacePreparation: {},
    delegation: { url: "http://moyai.svc:8787/api/internal/delegation/1" }, prompt: "see http://moyai.svc:8787/api/internal/delegation/1",
  })), config, "http://127.0.0.1:5000")
  assert.deepEqual(JSON.parse(body.toString()), {
    env: { ANTHROPIC_API_KEY: "k" }, delegation: { url: "http://127.0.0.1:5000/api/internal/delegation/1" }, prompt: "see http://moyai.svc:8787/api/internal/delegation/1",
  })
  const push = localizeRunnerRequest("/git/push", Buffer.from('{"relay":{"url":"https://moyai.example.com/api/internal/git/a/b.git"}}'), config, "http://127.0.0.1:5000")
  assert.equal(push.toString(), '{"relay":{"url":"http://127.0.0.1:5000/api/internal/git/a/b.git"}}')
  const upload = Buffer.from([0xff, 0xfe, 0x00, 0x80])
  assert.ok(localizeRunnerRequest("/preview/upload", upload, config, "http://127.0.0.1:5000").equals(upload))
})

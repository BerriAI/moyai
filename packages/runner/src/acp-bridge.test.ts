import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { after, before, describe, it, test } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import type { ToolCallUpdate } from "@agentclientprotocol/sdk/unstable"
import { trace } from "@opentelemetry/api"
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node"
import { RunnerStreamEventSchema, TOOL_ACTIVITY_LIMITS, DEFAULT_HARNESSES, RunnerTurnRequestSchema, type RunnerStreamEvent } from "@moyai/shared"
import { AcpBridge, normalizePlanEntries, normalizeToolActivity } from "./acp-bridge.js"
import { createRunnerApp } from "./index.js"
import { withRedactedSecrets } from "./telemetry.js"

const adapter = `#!${process.execPath}
const fs = require("node:fs")
const { execFileSync, spawn } = require("node:child_process")
const { join } = require("node:path")
const { createInterface } = require("node:readline")
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\\n")
let active
let mcp, mcpId
let approval
createInterface({ input: process.stdin }).on("line", async line => {
  const { id, method, params, result } = JSON.parse(line)
  if (id === "approve") {
    if (result?.outcome?.outcome === "selected") send({ id: approval, result: { stopReason: "end_turn" } })
    return
  }
  fs.appendFileSync(process.env.ACP_TEST_LOG, JSON.stringify({
    pid: process.pid, method, nativeId: params?.sessionId, processCwd: process.cwd(), setupCwd: params?.cwd,
    mcpStartupWait: process.env.CLAUDE_CODE_MCP_STARTUP_WAIT_MS,
  }) + "\\n")
  const reply = result => send({ id, result })
  if (method === "initialize") {
    const flag = join(process.cwd(), "fault")
    const fault = fs.existsSync(flag) && fs.readFileSync(flag, "utf8")
    if (fault) {
      fs.unlinkSync(flag)
      if (fault === "crash") process.exit(1)
      return
    }
    reply({ protocolVersion: 1, agentCapabilities: {
      sessionCapabilities: { resume: {} }, mcpCapabilities: { http: true },
      ...(process.env.ACP_TEST_PROVIDERS === "1" ? { providers: {} } : {}),
    } })
  } else if (method === "providers/set") {
    const models = await fetch(params.baseUrl + "/models", { headers: params.headers })
    if (!models.ok) {
      send({ id, error: { code: -32603, message: "Model catalog unavailable" } })
      return
    }
    await models.json()
    reply({})
  } else if (method === "session/new") {
    mcp = params.mcpServers.find(server => server.name === "litellm")?.url
    const configOptions = process.env.MOCK_CONFIG_OPTIONS === "1"
      ? [{ id: "model", category: "model", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }] }]
      : undefined
    reply({ sessionId: "native-" + process.pid, ...(configOptions ? { configOptions } : {}) })
  } else if (method === "session/resume") {
    if (params?.sessionId === "missing-native") {
      send({ id, error: { code: -32002, message: "Resource not found" } })
      return
    }
    const configOptions = process.env.MOCK_CONFIG_OPTIONS === "1"
      ? [{ id: "model", category: "model", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }] }]
      : undefined
    reply({ ...(configOptions ? { configOptions } : {}) })
  } else if (method === "_providers/models") {
    const gatewayStatus = await fetch(process.env.OPENAI_BASE_URL + "/models").then(response => response.status)
    if (gatewayStatus !== 403 || process.env.GH_TOKEN || fs.existsSync(process.env.MOYAI_GITHUB_CREDENTIAL_FILE)) process.exit(1)
    reply({ knownModels: [], knownCandidates: [] })
  } else if (method === "session/set_model") {
    reply({})
  } else if (method === "moyai/health") {
    const flag = join(process.cwd(), "hang-when-probed")
    if (fs.existsSync(flag)) { fs.unlinkSync(flag); return }
    send({ id, error: { code: -32601, message: "Method not found" } })
  } else if (method === "session/prompt") {
    let text = params.prompt[0].text
    if (text.startsWith("approve:")) {
      approval = id
      send({ id: "approve", method: "session/request_permission", params: {
        sessionId: params.sessionId, toolCall: { toolCallId: "tool", title: text.slice(8) },
        options: [{ optionId: "yes", name: "Approve", kind: "allow_once" }],
      } })
      return
    }
    if (text === "gateway-error") {
      const res = await fetch(process.env.ANTHROPIC_BASE_URL + "/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: process.env.ANTHROPIC_MODEL, messages: [{ role: "user", content: "hi" }] }),
      })
      await res.text()
      process.stderr.write("adapter diagnostic secret=" + process.env.ACP_TEST_SECRET + " status=" + res.status + "\\n")
      send({ id, error: { code: -32603, message: "Internal error" } })
      return
    }
    if (text === "proxy") {
      const request = (method, sessionId) => fetch(mcp, {
        method: "POST",
        headers: { "content-type": "application/json", ...(sessionId && { "mcp-session-id": sessionId }) },
        body: JSON.stringify({ jsonrpc: "2.0", method }),
      })
      if (!mcpId) {
        const initialized = await request("initialize")
        mcpId = initialized.headers.get("mcp-session-id")
        await initialized.text()
        await (await request("notifications/initialized", mcpId)).text()
      }
      const tools = await request("tools/list", mcpId)
      const model = await fetch(process.env.OPENAI_BASE_URL + "/models")
      const git = fs.readFileSync(process.env.MOYAI_GITHUB_CREDENTIAL_FILE, "utf8")
      const credential = execFileSync("git", ["credential", "fill"], {
        input: "protocol=https\\nhost=github.com\\npath=sample/repo.git\\n\\n", encoding: "utf8",
      })
      text = JSON.stringify({ mcp, gateway: process.env.OPENAI_BASE_URL, tools: await tools.text(),
        model: await model.text(), git: JSON.parse(git).token, gitFile: process.env.MOYAI_GITHUB_CREDENTIAL_FILE,
        credential,
        childEnv: process.env.GH_TOKEN ?? null })
    }
    if (text === "progress") {
      send({ method: "session/update", params: { sessionId: params.sessionId, update: {
        sessionUpdate: "tool_call", toolCallId: "prog-1", title: "Bash", kind: "execute", status: "in_progress",
        rawInput: { command: "npm test" },
      } } })
      send({ method: "session/update", params: { sessionId: params.sessionId, update: {
        sessionUpdate: "tool_call_update", toolCallId: "prog-1", status: "in_progress",
        rawOutput: { stdout: "running suite 1\\n" },
      } } })
      send({ method: "session/update", params: { sessionId: params.sessionId, update: {
        sessionUpdate: "tool_call_update", toolCallId: "prog-1", status: "completed",
        rawOutput: { stdout: "running suite 1\\nall passed\\n" },
      } } })
    }
    if (text.startsWith("thought-plan:")) {
      const secret = text.slice("thought-plan:".length)
      const split = Math.floor(secret.length / 2)
      send({ method: "session/update", params: { sessionId: params.sessionId, update: {
        sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Checking token " + secret.slice(0, split) },
      } } })
      send({ method: "session/update", params: { sessionId: params.sessionId, update: {
        sessionUpdate: "agent_thought_chunk", content: { type: "text", text: secret.slice(split) + "\\nReady to edit.\\n" },
      } } })
      send({ method: "session/update", params: { sessionId: params.sessionId, update: {
        sessionUpdate: "plan", entries: [
          { content: "Inspect " + secret, status: "completed", priority: "high" },
          { content: "Apply fix", status: "in_progress", priority: "medium" },
        ],
      } } })
    }
    if (text === "background") {
      const helper = spawn(process.execPath, ["-e", 'setTimeout(() => require("node:fs").writeFileSync("background", "ran"), 400)'], { stdio: "ignore" })
      helper.unref()
    }
    active = id
    const update = update => send({ method: "session/update", params: { sessionId: params.sessionId, update } })
    const chunk = text => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } })
    const thought = text => update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } })
    if (text.startsWith("thought-timer:")) {
      const secret = text.slice("thought-timer:".length)
      const split = Math.floor(secret.length / 2)
      for (let i = 0; i < 50; i++) thought("think ")
      thought(secret.slice(0, split))
      await new Promise(resolve => setTimeout(resolve, 600))
      thought(secret.slice(split) + " before answering")
      chunk("Answer")
      reply({ stopReason: "end_turn" })
      return
    }
    if (text.startsWith("thought-exit:")) {
      thought("Buffered thought")
      if (text.endsWith("error")) send({ id, error: { code: -32603, message: "fixture failed" } })
      else if (text.endsWith("complete")) reply({ stopReason: "end_turn" })
      else update({ sessionUpdate: "plan", entries: [{ content: "Cancel now", status: "in_progress", priority: "medium" }] })
      return
    }
    if (text === "segmented" || text === "tool only") {
      if (text === "segmented") chunk("Running tests.")
      else chunk("  ")
      update({ sessionUpdate: "tool_call", toolCallId: "test", title: "Run tests", status: "pending" })
      if (text === "segmented") chunk("Ren")
      update({ sessionUpdate: "tool_call_update", toolCallId: "test", status: "completed" })
      if (text === "segmented") {
        update({ sessionUpdate: "tool_call", toolCallId: "test", title: "Run tests", status: "completed" })
        chunk("amed the file.")
      }
    } else {
      chunk(text)
    }
    if (text !== "hang") reply({ stopReason: "end_turn" })
  } else if (method === "session/cancel") {
    send({ id: active, result: { stopReason: "cancelled" } })
  }
})
`

describe("ACP process reuse", () => {
  let root: string
  let log: string
  let count = 0
  const originalPath = process.env.PATH
  const [claude, codex] = DEFAULT_HARNESSES

  before(async () => {
    root = await mkdtemp(join(tmpdir(), "moyai-acp-test-"))
    log = join(root, "rpc.log")
    for (const harness of [claude, codex]) {
      await writeFile(join(root, harness.command), adapter, { mode: 0o700 })
    }
    process.env.PATH = [root, originalPath].filter(Boolean).join(delimiter)
  })

  after(async () => {
    if (originalPath === undefined) delete process.env.PATH
    else process.env.PATH = originalPath
    await rm(root, { recursive: true, force: true })
  })

  async function messages() {
    return (await readFile(log, "utf8")).trim().split("\n")
      .map(line => JSON.parse(line) as { pid: number; method: string; nativeId?: string; processCwd: string; setupCwd?: string; mcpStartupWait?: string })
  }

  function request() {
    const sessionId = `session-${++count}`
    return RunnerTurnRequestSchema.parse({
      sessionId, runId: "first", writerEpoch: 1, prompt: "hello", harness: claude, modelId: "model",
      gatewayBaseUrl: "https://gateway.example/v1", gatewayApiKey: "<API_KEY>",
      attribution: { "x-moyai-user-id": "owner", "x-moyai-session-id": sessionId,
        "x-moyai-run-id": "first", "x-moyai-harness-id": claude.id },
      env: { ACP_TEST_LOG: log },
    })
  }

  async function turn(bridge: AcpBridge, req: ReturnType<typeof request>, workspace = root, expectedPrompt = req.prompt) {
    const events: RunnerStreamEvent[] = []
    await bridge.runTurn(req, workspace, new AbortController().signal, event => events.push(event))
    assert.deepEqual(events.at(-1), { type: "complete", text: expectedPrompt, usage: undefined })
    return events.find(event => event.type === "native_session")?.nativeSessionId ?? req.nativeSessionId
  }

  async function waitForExit(pid: number) {
    for (let i = 0; i < 100; i++) {
      try { process.kill(pid, 0) } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return
        throw error
      }
      await delay(20)
    }
    assert.fail(`ACP process ${pid} did not exit`)
  }

  it("separates ACP phases without splitting a word around a tool result", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const events: RunnerStreamEvent[] = []
    const req = { ...request(), prompt: "segmented", env: { ACP_TEST_LOG: join(root, "phases.log") } }
    await bridge.runTurn(req, root, new AbortController().signal, event => events.push(event))
    assert.deepEqual(events.filter(e => e.type === "delta").map(e => e.text), ["Running tests.", "Ren", "amed the file."])
    const complete = events.at(-1)
    assert.deepEqual(complete, {
      type: "complete", text: "Running tests.\n\nRenamed the file.",
      segments: ["Running tests.", "Renamed the file."], usage: undefined,
    })
    assert.deepEqual(RunnerStreamEventSchema.parse(complete), complete)
  })

  it("does not store an empty ACP phase as an answer", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const events: RunnerStreamEvent[] = []
    const req = { ...request(), prompt: "tool only", env: { ACP_TEST_LOG: join(root, "phases.log") } }
    await bridge.runTurn(req, root, new AbortController().signal, event => events.push(event))
    assert.deepEqual(events.at(-1), { type: "complete", text: "", usage: undefined })
  })

  it("probes before a warm prompt and replaces the adapter for model, credentials and harness changes", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const req = request()
    const nativeSessionId = await turn(bridge, req)
    const initial = (await messages()).slice(-4)
    assert.deepEqual(initial.map(line => line.method), ["initialize", "session/new", "session/set_model", "session/prompt"])
    const resumed = { ...req, runId: "follow-up", nativeSessionId }
    await turn(bridge, resumed)
    assert.deepEqual((await messages()).slice(initial.length).map(line => [line.method, line.pid]), [
      ["moyai/health", initial[0].pid], ["session/prompt", initial[0].pid],
    ])
    for (const change of [
      { modelId: "other" },
      { gatewayApiKey: "<ROTATED_API_KEY>" },
      { harness: codex, nativeSessionId: null },
    ]) {
      const priorPid = (await messages()).at(-1)!.pid
      await turn(bridge, { ...resumed, ...change })
      assert.notEqual((await messages()).at(-1)!.pid, priorPid)
      await waitForExit(priorPid)
    }
  })

  it("adopts a credential-free idle adapter on the first matching turn", async t => {
    const bridge = new AcpBridge({ maxProcesses: 1 })
    t.after(() => bridge.close())
    const oldLog = process.env.ACP_TEST_LOG
    process.env.ACP_TEST_LOG = log
    t.after(() => {
      if (oldLog === undefined) delete process.env.ACP_TEST_LOG
      else process.env.ACP_TEST_LOG = oldLog
    })
    const req = { ...request(), modelId: "claude-model", gatewayBaseUrl: "http://127.0.0.1/api/internal/gateway/v1" }
    const before = (await messages()).length
    assert.equal(await bridge.prewarm(root, req.modelId, false, AbortSignal.timeout(1000)), true)
    assert.equal(await bridge.prewarm(root, req.modelId, false, AbortSignal.timeout(1000)), false)
    const idle = (await messages()).slice(before)
    assert.deepEqual(idle.map(line => line.method), ["initialize", "_providers/models"])
    const nativeSessionId = await turn(bridge, req)
    await turn(bridge, { ...req, runId: "follow-up", nativeSessionId })
    const active = (await messages()).slice(before + idle.length)
    assert.deepEqual(active.map(line => line.method), ["moyai/health", "session/new", "session/set_model",
      "session/prompt", "moyai/health", "session/prompt"])
    assert.ok(active.every(line => line.pid === idle[0].pid))
  })

  it("defaults relayed Claude startup to no MCP wait and honors an explicit override", async t => {
    const bridge = new AcpBridge({ maxProcesses: 1 })
    t.after(() => bridge.close())
    const key = "CLAUDE_CODE_MCP_STARTUP_WAIT_MS"
    const previous = process.env[key]
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
    delete process.env[key]
    const req = { ...request(), modelId: "claude-model", gatewayBaseUrl: "http://127.0.0.1/api/internal/gateway/v1" }
    await turn(bridge, req)
    assert.equal((await messages()).at(-1)!.mcpStartupWait, "0")
    await turn(bridge, { ...req, env: { ...req.env, [key]: "500" } })
    assert.equal((await messages()).at(-1)!.mcpStartupWait, "500")
  })

  it("adopts the prepared Codex adapter and configures its provider with the first turn grant", async t => {
    const bridge = new AcpBridge({ maxProcesses: 1 })
    t.after(() => bridge.close())
    const requests: { url: string | undefined; authorization: string | undefined }[] = []
    const upstream = createServer((req, res) => {
      requests.push({ url: req.url, authorization: req.headers.authorization })
      res.setHeader("content-type", "application/json")
      res.end(JSON.stringify({ data: [{ id: "codex-model" }] }))
    })
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve))
    t.after(() => { upstream.closeAllConnections(); upstream.close() })
    const gatewayBaseUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}/api/internal/gateway/v1`
    const env = { ACP_TEST_LOG: log, ACP_TEST_PROVIDERS: "1" }
    const previous = Object.entries(env).map(([key, value]) => {
      const saved = process.env[key]
      process.env[key] = value
      return [key, saved] as const
    })
    t.after(() => {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    })
    const req = { ...request(), env, harness: codex, modelId: "codex-model", gatewayBaseUrl, gatewayApiKey: randomUUID() }
    const before = (await messages()).length
    assert.equal(await bridge.prewarm(root, req.modelId, false, AbortSignal.timeout(1000)), true)
    assert.deepEqual(requests, [])
    const idle = (await messages()).slice(before)
    assert.deepEqual(idle.map(line => line.method), ["initialize"])

    await turn(bridge, req)
    const active = (await messages()).slice(before + idle.length)
    assert.deepEqual(active.map(line => line.method),
      ["moyai/health", "providers/set", "session/new", "session/set_model", "session/prompt"])
    assert.ok(active.every(line => line.pid === idle[0].pid))
    assert.deepEqual(requests, [{
      url: "/api/internal/gateway/v1/models",
      authorization: `Bearer ${req.gatewayApiKey}`,
    }])
  })

  it("starts cold when a prepared adapter dies idle or the harness changes", async t => {
    const bridge = new AcpBridge({ maxProcesses: 1 })
    t.after(() => bridge.close())
    const oldLog = process.env.ACP_TEST_LOG
    process.env.ACP_TEST_LOG = log
    t.after(() => {
      if (oldLog === undefined) delete process.env.ACP_TEST_LOG
      else process.env.ACP_TEST_LOG = oldLog
    })
    for (const kill of [true, false]) {
      const req = { ...request(), modelId: "claude-model", gatewayBaseUrl: "http://127.0.0.1/api/internal/gateway/v1" }
      assert.equal(await bridge.prewarm(root, req.modelId, false, AbortSignal.timeout(1000)), true)
      const pid = (await messages()).at(-1)!.pid
      if (kill) {
        process.kill(pid)
        await waitForExit(pid)
      }
      await turn(bridge, { ...req, harness: kill ? req.harness : codex })
      assert.notEqual((await messages()).at(-1)!.pid, pid)
      await waitForExit(pid)
      await bridge.clear()
    }
  })

  it("resumes after an idle crash and retries one crash or hang during setup", async t => {
    const bridge = new AcpBridge({ setupTimeoutMs: 500 })
    t.after(() => bridge.close())
    const req = request()
    const nativeSessionId = await turn(bridge, req)
    assert.ok(nativeSessionId)
    for (const fault of ["crash", "hang"]) {
      const initialPid = (await messages()).at(-1)!.pid
      process.kill(initialPid, "SIGKILL")
      await waitForExit(initialPid)
      await writeFile(join(root, "fault"), fault)
      await turn(bridge, { ...req, runId: fault, nativeSessionId })
      const recent = (await messages()).slice(-5)
      assert.deepEqual(recent.map(line => line.method), ["initialize", "initialize", "session/resume", "session/set_model", "session/prompt"])
      assert.notEqual(recent[0].pid, recent[1].pid)
      assert.equal(recent[2].nativeId, nativeSessionId)
    }
  })

  it("starts and resumes in the sole checkout, falling back to the workspace when ambiguous", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const workspace = await mkdtemp(join(root, "workspace-"))
    const repo = join(workspace, "repositories", "example", "project")
    const other = join(workspace, "repositories", "example", "other-project")
    await mkdir(repo, { recursive: true })
    await mkdir(other)

    const req = request()
    const nativeSessionId = await turn(bridge, req, workspace)
    let setup = (await messages()).findLast(line => line.method === "session/new")
    assert.equal(setup?.processCwd, workspace)
    assert.equal(setup?.setupCwd, workspace)

    execFileSync("git", ["init", "--quiet", repo])
    const resumed = { ...req, nativeSessionId, runId: "after-clone" }
    const repoPrompt = `Moyai workspace root: ${workspace} (separate from the repository working directory).\n\n${req.prompt}`
    await turn(bridge, resumed, workspace, repoPrompt)
    setup = (await messages()).findLast(line => line.method === "session/resume")
    assert.equal(setup?.processCwd, repo)
    assert.equal(setup?.setupCwd, repo)
    await turn(bridge, { ...resumed, runId: "warm-repo" }, workspace, repoPrompt)
    assert.equal((await messages()).at(-1)?.pid, setup?.pid)

    await turn(bridge, request(), workspace, repoPrompt)
    setup = (await messages()).findLast(line => line.method === "session/new")
    assert.equal(setup?.processCwd, repo)
    assert.equal(setup?.setupCwd, repo)

    execFileSync("git", ["init", "--quiet", other])
    await turn(bridge, request(), workspace)
    setup = (await messages()).findLast(line => line.method === "session/new")
    assert.equal(setup?.processCwd, workspace)
    assert.equal(setup?.setupCwd, workspace)
  })

  it("replaces an idle adapter that hangs without sending it the prompt", async t => {
    const bridge = new AcpBridge({ setupTimeoutMs: 500 })
    t.after(() => bridge.close())
    const req = request()
    const nativeSessionId = await turn(bridge, req)
    const initial = await messages()
    const pid = initial.at(-1)!.pid
    await writeFile(join(root, "hang-when-probed"), "")
    await turn(bridge, { ...req, runId: "after-idle-hang", nativeSessionId })
    const recent = (await messages()).slice(initial.length)
    assert.deepEqual(recent.map(line => line.method), ["moyai/health", "initialize", "session/resume", "session/set_model", "session/prompt"])
    assert.equal(recent[0].pid, pid)
    assert.notEqual(recent.at(-1)!.pid, pid)
    assert.equal(recent[2].nativeId, nativeSessionId)
    await waitForExit(pid)
  })

  it("redacts the current turn's rotated credential from approval spans on a reused adapter", async t => {
    const bridge = new AcpBridge()
    const exporter = new InMemorySpanExporter()
    const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] })
    provider.register()
    t.after(async () => { await bridge.close(); await provider.shutdown(); trace.disable() })
    const req = request()
    const nativeSessionId = await withRedactedSecrets([randomUUID()], () => turn(bridge, req))
    const pid = (await messages()).at(-1)!.pid
    const rotated = randomUUID()
    await withRedactedSecrets([rotated], () => bridge.runTurn({
      ...req, runId: "approve", nativeSessionId, prompt: "approve:" + rotated,
    }, root, new AbortController().signal, event => {
      if (event.type === "approval_request") assert.ok(bridge.resolveApproval(event.approvalId, true))
    }))
    assert.equal((await messages()).at(-1)!.pid, pid)
    const approval = exporter.getFinishedSpans().find(span => span.name === "moyai.runner.approval")
    assert.equal(approval?.attributes["moyai.tool.name"], "[REDACTED]")
    await turn(bridge, { ...req, runId: "new-model", nativeSessionId, modelId: "other" })
    const cacheOutcomes = exporter.getFinishedSpans().filter(span => span.name === "moyai.runner.acp")
      .map(span => span.attributes["moyai.acp.cache.outcome"])
    assert.deepEqual(cacheOutcomes, ["miss", "hit", "config_changed"])
  })

  it("streams redacted agent_thought_chunk and plan updates", async t => {
    const bridge = new AcpBridge({ toolUpdateIntervalMs: 0 })
    t.after(() => bridge.close())
    const secret = ["tok", randomUUID().replaceAll("-", "")].join("_")
    const events: RunnerStreamEvent[] = []
    await withRedactedSecrets([secret], () => bridge.runTurn(
      { ...request(), runId: "thought-plan", prompt: "thought-plan:" + secret },
      root,
      new AbortController().signal,
      event => events.push(event),
    ))
    const thoughts = events.filter((e): e is Extract<RunnerStreamEvent, { type: "thought_delta" }> => e.type === "thought_delta")
    assert.ok(thoughts.length >= 1)
    const combined = thoughts.map(e => e.text).join("")
    assert.ok(!combined.includes(secret))
    assert.ok(combined.includes("Checking token [REDACTED]"))
    assert.ok(combined.includes("Ready to edit."))
    const plans = events.filter((e): e is Extract<RunnerStreamEvent, { type: "plan" }> => e.type === "plan")
    assert.equal(plans.length, 1)
    assert.deepEqual(plans[0].entries, [
      { content: "Inspect [REDACTED]", status: "completed", priority: "high" },
      { content: "Apply fix", status: "in_progress", priority: "medium" },
    ])
  })

  it("batches thought chunks without newlines while the prompt is still running and holds split secrets", async t => {
    const bridge = new AcpBridge()
    t.after(() => bridge.close())
    const secret = randomUUID()
    const events: RunnerStreamEvent[] = []
    await withRedactedSecrets([secret], () => bridge.runTurn(
      { ...request(), prompt: "thought-timer:" + secret }, root, new AbortController().signal, event => events.push(event),
    ))
    const output = events.filter(e => e.type === "thought_delta" || e.type === "delta")
    assert.deepEqual(output, [
      { type: "thought_delta", text: "think ".repeat(50) },
      { type: "thought_delta", text: "[REDACTED] before answering" },
      { type: "delta", text: "Answer" },
    ])
  })

  for (const exit of ["complete", "error", "cancel"]) {
    it(`flushes buffered thought on prompt ${exit}`, async t => {
      const bridge = new AcpBridge()
      t.after(() => bridge.close())
      const controller = new AbortController()
      const events: RunnerStreamEvent[] = []
      const turn = bridge.runTurn({ ...request(), prompt: "thought-exit:" + exit }, root, controller.signal, event => {
        events.push(event)
        if (event.type === "plan") controller.abort()
      })
      if (exit === "complete") await turn
      else await assert.rejects(turn, exit === "cancel" ? { name: "AbortError" } : /fixture failed/)
      assert.deepEqual(events.filter(e => e.type === "thought_delta"), [{ type: "thought_delta", text: "Buffered thought" }])
      if (exit === "complete") assert.equal(events.at(-2)?.type, "thought_delta")
    })
  }

  it("cancels a prompt, keeps a responsive process, and never replays a dispatched prompt", async t => {
    const bridge = new AcpBridge({ promptTimeoutMs: 500 })
    t.after(() => bridge.close())
    const req = request()
    const nativeSessionId = await turn(bridge, req)
    const pid = (await messages()).at(-1)!.pid
    const abort = new AbortController()
    const hang = { ...req, runId: "cancel", prompt: "hang", nativeSessionId }
    await assert.rejects(bridge.runTurn(hang, root, abort.signal, event => {
      if (event.type === "delta") abort.abort()
    }), { name: "AbortError" })
    await turn(bridge, { ...req, runId: "after-cancel", nativeSessionId })
    assert.deepEqual((await messages()).slice(-3).map(line => [line.method, line.pid]), [
      ["session/cancel", pid], ["moyai/health", pid], ["session/prompt", pid],
    ])
    const mark = (await messages()).length
    await assert.rejects(bridge.runTurn(hang, root, new AbortController().signal, () => {}), /timed out during prompt/)
    assert.deepEqual((await messages()).slice(mark).map(line => line.method), ["moyai/health", "session/prompt"])
    await turn(bridge, { ...req, runId: "after-timeout", nativeSessionId })
    assert.notEqual((await messages()).at(-1)!.pid, pid)
  })

  it("isolates users and sessions, evicts at capacity, and shuts down all remaining processes", async t => {
    const bridge = new AcpBridge({ maxProcesses: 2 })
    t.after(() => bridge.close())
    const req = request()
    const nativeSessionId = await turn(bridge, req)
    const firstPid = (await messages()).at(-1)!.pid
    const otherUser = { ...req, attribution: { ...req.attribution, "x-moyai-user-id": "other" } }
    await turn(bridge, otherUser)
    const userPid = (await messages()).at(-1)!.pid
    assert.notEqual(userPid, firstPid)
    await turn(bridge, { ...req, runId: "touch", nativeSessionId })
    assert.equal((await messages()).at(-1)!.pid, firstPid)
    await turn(bridge, request())
    const sessionPid = (await messages()).at(-1)!.pid
    assert.notEqual(sessionPid, firstPid)
    await waitForExit(userPid)
    await bridge.close()
    await Promise.all([waitForExit(firstPid), waitForExit(sessionPid)])
    await assert.rejects(turn(bridge, req), /bridge is closed/)
  })

  it("evicts idle processes and resumes on next use", async t => {
    const bridge = new AcpBridge({ idleMs: 75 })
    t.after(() => bridge.close())
    const req = request()
    const nativeSessionId = await turn(bridge, req)
    const pid = (await messages()).at(-1)!.pid
    await waitForExit(pid)
    await turn(bridge, { ...req, runId: "after-idle", nativeSessionId })
    assert.notEqual((await messages()).at(-1)!.pid, pid)
  })

  it("reuses the process while gateway, stateful MCP and GitHub grants rotate", async t => {
    const bridge = new AcpBridge({ maxProcesses: 1 })
    t.after(() => bridge.close())
    const calls: { auth: string | undefined; trace: string | undefined; method: string }[] = []
    const upstream = createServer(async (request, reply) => {
      const auth = request.headers.authorization
      const trace = typeof request.headers.traceparent === "string" ? request.headers.traceparent : undefined
      if (request.url?.endsWith("/models")) {
        calls.push({ auth, trace, method: "models" })
        reply.end(auth)
        return
      }
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk)
      const method = request.method === "DELETE" ? "DELETE" : JSON.parse(Buffer.concat(chunks).toString()).method
      const sessionId = "upstream-session:" + auth
      if (method === "initialize") reply.setHeader("mcp-session-id", sessionId)
      else if (request.headers["mcp-session-id"] !== sessionId) {
        reply.writeHead(403).end()
        return
      }
      calls.push({ auth, trace, method })
      if (method === "DELETE") { reply.writeHead(204).end(); return }
      reply.end(auth)
    })
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve))
    t.after(() => { upstream.closeAllConnections(); upstream.close() })
    const origin = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`
    const req = { ...request(), modelId: "claude-model", gatewayBaseUrl: origin + "/api/internal/gateway/v1", prompt: "proxy" }
    const oldLog = process.env.ACP_TEST_LOG
    process.env.ACP_TEST_LOG = log
    try {
      assert.equal(await bridge.prewarm(root, req.modelId, false, AbortSignal.timeout(1000)), true)
    } finally {
      if (oldLog === undefined) delete process.env.ACP_TEST_LOG
      else process.env.ACP_TEST_LOG = oldLog
    }
    const preparedPid = (await messages()).at(-1)!.pid
    assert.deepEqual(calls, [])
    async function run(n: number, nativeSessionId: string | null) {
      const events: RunnerStreamEvent[] = []
      const traceparent = `00-${String(n).repeat(32)}-${String(n).repeat(16)}-01`
      const gatewayApiKey = `<GATEWAY_${n}>`
      const gatewayMcpToken = `<MCP_${n}>`
      const git = `<GIT_${n}>`
      await bridge.runTurn({ ...req, nativeSessionId, runId: `run-${n}`, gatewayApiKey, gatewayMcpToken,
        env: { ...req.env, GH_TOKEN: git }, attribution: { ...req.attribution, traceparent },
      }, root, new AbortController().signal, event => events.push(event))
      const complete = events.find(event => event.type === "complete")
      assert.ok(complete)
      const output = JSON.parse(complete.text)
      assert.equal(output.model, `Bearer ${gatewayApiKey}`)
      assert.equal(output.tools, `Bearer ${gatewayMcpToken}`)
      assert.equal(output.git, git)
      assert.match(output.credential, new RegExp("password=" + git))
      assert.equal(output.childEnv, null)
      assert.deepEqual(calls.splice(0), [
        ...["initialize", "notifications/initialized", "tools/list"].map(method => ({
          auth: `Bearer ${gatewayMcpToken}`, trace: traceparent, method,
        })),
        { auth: `Bearer ${gatewayApiKey}`, trace: traceparent, method: "models" },
        { auth: `Bearer ${gatewayMcpToken}`, trace: traceparent, method: "DELETE" },
      ])
      await assert.rejects(readFile(output.gitFile), { code: "ENOENT" })
      assert.equal((await fetch(output.gateway + "/models")).status, 403)
      assert.equal((await fetch(output.mcp)).status, 403)
      return { output, nativeId: events.find(event => event.type === "native_session")?.nativeSessionId }
    }
    const first = await run(1, null)
    assert.ok(first.nativeId)
    const pid = (await messages()).at(-1)!.pid
    assert.equal(pid, preparedPid)
    const second = await run(2, first.nativeId)
    assert.equal(second.output.gateway, first.output.gateway)
    assert.equal(second.output.mcp, first.output.mcp)
    assert.equal(second.output.gitFile, first.output.gitFile)
    assert.equal((await messages()).at(-1)!.pid, pid)
    await turn(bridge, request())
    assert.equal((await fetch(first.output.gateway + "/models")).status, 404)
  })

  it("closes the live adapter before checkpointing and again on runner shutdown", async t => {
    const workspaceDir = await mkdtemp(join(root, "workspace-"))
    const app = createRunnerApp({ workspaceDir })
    t.after(() => app.close())
    const req = request()
    const first = await app.inject({ method: "POST", url: "/turns", payload: req })
    assert.equal(first.statusCode, 200)
    const initial = first.body.trim().split("\n").map(line => JSON.parse(line) as RunnerStreamEvent)
    const nativeSessionId = initial.find(event => event.type === "native_session")?.nativeSessionId
    assert.ok(nativeSessionId)
    const pid = (await messages()).at(-1)!.pid
    const snapshot = await app.inject({ method: "POST", url: "/checkpoint", payload: {
      sessionId: req.sessionId, writerEpoch: req.writerEpoch, uploadUrl: `file://${join(root, "snapshot.tar.gz")}`,
    } })
    assert.equal(snapshot.statusCode, 200, snapshot.body)
    await waitForExit(pid)
    const second = await app.inject({ method: "POST", url: "/turns", payload: {
      ...req, runId: "after-checkpoint", nativeSessionId, prompt: "background",
    } })
    assert.equal(second.statusCode, 200)
    assert.match(second.body, /"type":"complete"/)
    const secondPid = (await messages()).at(-1)!.pid
    assert.notEqual(secondPid, pid)
    await app.close()
    await waitForExit(secondPid)
    if (process.platform !== "win32") {
      await delay(800)
      await assert.rejects(readFile(join(workspaceDir, "background")), { code: "ENOENT" })
    }
  })
  it("skips redundant set_model probe on fresh claude-code sessions and streams incremental tool_call_update progress", async (t) => {
    const bridge = new AcpBridge({ toolUpdateIntervalMs: 0 })
    t.after(() => bridge.close())
    const events: RunnerStreamEvent[] = []
    const base = request()
    const req = {
      ...base,
      runId: "fresh-claude",
      prompt: "progress",
      modelId: "anthropic/claude-sonnet-4-6",
      env: { ...base.env, MOCK_CONFIG_OPTIONS: "1" },
    }
    await bridge.runTurn(req, root, new AbortController().signal, (event) => events.push(event))
    const initial = (await messages()).slice(-3)
    assert.deepEqual(initial.map(line => line.method), ["initialize", "session/new", "session/prompt"])

    const toolEvents = events.filter(e => e.type === "tool_call" || e.type === "tool_result")
    assert.equal(toolEvents.length, 3)
    assert.equal(toolEvents[0].type, "tool_call")
    assert.equal(toolEvents[0].details?.command, "npm test")
    assert.equal(toolEvents[0].details?.output, undefined)
    assert.equal(toolEvents[1].type, "tool_call")
    assert.equal(toolEvents[1].details?.output, "running suite 1\n")
    assert.equal(toolEvents[2].type, "tool_result")
    assert.equal(toolEvents[2].details?.output, "running suite 1\nall passed\n")

    // Resumed sessions still re-assert the model on a fresh process.
    const resumedBridge = new AcpBridge()
    t.after(() => resumedBridge.close())
    await turn(resumedBridge, { ...req, runId: "resumed-claude", prompt: "ok", nativeSessionId: "native-prev" })
    const resumed = (await messages()).slice(-4)
    assert.deepEqual(resumed.map(line => line.method), ["initialize", "session/resume", "session/set_model", "session/prompt"])
  })

  it("falls back to session/new when session/resume returns Resource not found", async () => {
    const bridge = new AcpBridge({ idleMs: 60_000 })
    try {
      const events: RunnerStreamEvent[] = []
      const req = {
        ...request(),
        nativeSessionId: "missing-native",
        history: [
          { role: "user" as const, content: "earlier question" },
          { role: "assistant" as const, content: "earlier answer" },
        ],
        prompt: "recovered",
      }
      await bridge.runTurn(req, root, new AbortController().signal, event => events.push(event))
      const nativeEvent = events.find(event => event.type === "native_session")
      assert.ok(nativeEvent && nativeEvent.type === "native_session")
      assert.notEqual(nativeEvent.nativeSessionId, "missing-native")
      const complete = events.at(-1)
      assert.ok(complete && complete.type === "complete")
      assert.match(complete.text, /Prior conversation history:/)
      assert.match(complete.text, /earlier question/)
      assert.match(complete.text, /earlier answer/)
      assert.match(complete.text, /recovered/)
    } finally {
      await bridge.close()
    }
  })

  it("surfaces actionable gateway error and logs bounded redacted stderr on opaque Internal error", async (t) => {
    const upstream = createServer((_req, res) => {
      res.writeHead(400, { "content-type": "application/json" })
      res.end(JSON.stringify({
        type: "error",
        error: {
          type: "invalid_request_error",
          message: "data retention mode 'default' is not available for this model",
        },
      }))
    })
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", () => resolve()))
    t.after(() => new Promise<void>(resolve => upstream.close(() => resolve())))
    const { port } = upstream.address() as { port: number }
    const secret = ["diag", "token", "987654"].join("-")
    const logged: string[] = []
    t.mock.method(console, "error", (...args: unknown[]) => {
      logged.push(args.map(String).join(" "))
    })
    const bridge = new AcpBridge({ idleMs: 60_000 })
    try {
      const req = {
        ...request(),
        modelId: "bedrock/us.anthropic.claude-fable-5-2",
        prompt: "gateway-error",
        gatewayBaseUrl: `http://127.0.0.1:${port}/api/internal/gateway/v1`,
        env: { ACP_TEST_LOG: log, ACP_TEST_SECRET: secret },
      }
      await withRedactedSecrets([secret], async () => {
        await assert.rejects(
          () => bridge.runTurn(req, root, new AbortController().signal, () => {}),
          (err: unknown) => {
            assert.ok(err instanceof Error)
            assert.match(err.message, /400/)
            assert.match(err.message, /data retention mode 'default' is not available for this model/)
            assert.ok(!err.message.includes(secret), "error must not leak secrets")
            return true
          },
        )
      })
      const joined = logged.join("\n")
      assert.match(joined, /\[REDACTED\]/)
      assert.ok(!joined.includes(secret), "server-side stderr log must redact secrets")
    } finally {
      await bridge.close()
    }
  })
})

test("normalizes command input and console output split across ACP updates", async () => {
  const secret = ["sensitive", "example"].join("-")
  await withRedactedSecrets([secret], async () => {
    const call = normalizeToolActivity({ toolCallId: "shell", kind: "execute", rawInput: { command: `echo ${secret}`, env: { private: "not shown" } } })
    const output = normalizeToolActivity({ toolCallId: "shell", content: [
      { type: "content", content: { type: "text", text: "```console\n\u001b[31mready\u001b[0m\r\n" + secret + "\n```" } },
    ] }, call)
    const final = normalizeToolActivity({ toolCallId: "shell", status: "completed" }, output)
    assert.deepEqual(final, { kind: "execute", command: "echo [REDACTED]", output: "ready\n[REDACTED]" })
    const event = RunnerStreamEventSchema.parse({ type: "tool_result", callId: "shell", output: "", details: final })
    assert.equal(event.type, "tool_result")
    assert.deepEqual(event.details, final)
  })
})

test("bounds UTF-8 bytes and limits diffs while retaining the latest preview per path", () => {
  const large = "😀".repeat(5000)
  const shell = normalizeToolActivity({ toolCallId: "shell", kind: "execute", rawInput: { command: large }, rawOutput: { stdout: large, stderr: "end" } })
  for (const [value, limit] of [[shell.command!, TOOL_ACTIVITY_LIMITS.command], [shell.output!, TOOL_ACTIVITY_LIMITS.output]] as const) {
    assert.ok(Buffer.byteLength(value) <= limit)
    assert.match(value, /… truncated\]$/)
    assert.equal(value, Buffer.from(value).toString())
  }
  const initial = normalizeToolActivity({ toolCallId: "edit", kind: "edit", content: [
    { type: "diff", path: "greeting.js", oldText: null, newText: "draft" },
  ] })
  const final = normalizeToolActivity({ toolCallId: "edit", content: [
    { type: "diff", path: "greeting.js", oldText: "before", newText: "after" },
    ...Array.from({ length: 10 }, (_, index) => ({ type: "diff" as const, path: `file-${index}.js`, newText: large })),
  ] }, initial)
  assert.deepEqual(final.edits?.[0], { path: "greeting.js", oldText: "before", newText: "after" })
  assert.equal(final.edits?.length, TOOL_ACTIVITY_LIMITS.edits)
  assert.equal(final.editsTruncated, true)
  assert.ok(Buffer.byteLength(final.edits![1].newText) <= TOOL_ACTIVITY_LIMITS.editText)
  assert.match(final.edits![1].newText, /… truncated\]$/)
})

test("ignores malformed, unsupported and arbitrary raw payloads", () => {
  const malformed = { toolCallId: "test", kind: "execute", rawInput: { command: ["ls"] },
    rawOutput: { internal: "not shown" }, content: [null, { type: "content" }, { type: "diff", path: "bad" }] }
  assert.deepEqual(normalizeToolActivity(malformed as ToolCallUpdate), { kind: "execute" })
  assert.deepEqual(normalizeToolActivity({ toolCallId: "test", kind: "read", rawOutput: "private file" }), {})
})

test("normalizePlanEntries bounds entries, validates statuses, and redacts secrets", () => {
  const secret = ["plan", randomUUID().replaceAll("-", "")].join("_")
  withRedactedSecrets([secret], () => {
    const entries = normalizePlanEntries([
      null,
      { content: "   ", status: "pending" },
      { content: `Step ${secret}`, status: "in_progress", priority: "high" },
      { content: "Unknown status falls back", status: "weird" },
      ...Array.from({ length: 40 }, (_, i) => ({ content: `Step ${i}`, status: "pending" })),
    ])
    assert.equal(entries.length, 32)
    assert.deepEqual(entries[0], { content: "Step [REDACTED]", status: "in_progress", priority: "high" })
    assert.deepEqual(entries[1], { content: "Unknown status falls back", status: "pending" })
  })
})

test("extracts redacted rawInput edit previews before diff content arrives", () => {
  const secret = ["edit", randomUUID().replaceAll("-", "")].join("_")
  withRedactedSecrets([secret], () => {
    const started = normalizeToolActivity({
      toolCallId: "edit-1",
      kind: "edit",
      rawInput: { file_path: "src/app.ts", old_string: `const k = "${secret}"`, new_string: "const k = env.KEY" },
    })
    assert.deepEqual(started, {
      kind: "edit",
      edits: [{ path: "src/app.ts", oldText: 'const k = "[REDACTED]"', newText: "const k = env.KEY" }],
    })
    const completed = normalizeToolActivity({
      toolCallId: "edit-1",
      content: [{ type: "diff", path: "src/app.ts", oldText: "old", newText: "final" }],
    }, started)
    assert.deepEqual(completed.edits, [{ path: "src/app.ts", oldText: "old", newText: "final" }])
  })
})

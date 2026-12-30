import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { appendFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import Fastify from "fastify"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { Agent } from "undici"
import { turnMcpServers } from "./acp-bridge.js"
import { AcpRelay } from "./acp-relay.js"
import {
  BACKGROUND_WAIT_INSTRUCTIONS,
  CODEX_BACKGROUND_WAIT_EXAMPLE,
  CODEX_BACKGROUND_WAIT_INSTRUCTIONS,
  backgroundWaitInstructions,
  registerBackgroundWait,
  watchRejectionRule,
} from "./background-wait.js"
import { TurnSteering } from "./steering.js"

it("reports a wait before polling, but not when the status is already present", { timeout: 5000 }, async t => {
  const workspace = await mkdtemp(join(tmpdir(), "moyai-wait-start-"))
  const runner = Fastify()
  const wait = registerBackgroundWait(runner, workspace)
  const client = new Client({ name: "wait-start-test", version: "1" })
  t.after(async () => {
    wait.end()
    await client.close()
    await runner.close()
    await rm(workspace, { recursive: true, force: true })
  })
  await runner.listen({ port: 0, host: "localhost" })
  let reportWait!: () => void
  const waiting = new Promise<void>(resolve => { reportWait = resolve })
  let reports = 0
  const server = wait.begin(new AbortController().signal, () => {
    reports++
    reportWait()
  })!
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: { headers: { authorization: "Bearer " + server.token } },
  }))
  const call = () => client.callTool({ name: "wait_for_task", arguments: { status_file: "task.status" } })
  const statusFile = join(workspace, "task.status")
  await writeFile(statusFile, "0")
  assert.notEqual((await call()).isError, true)
  assert.equal(reports, 0)
  await rm(statusFile)
  let completed = false
  const pending = call().then(result => { completed = true; return result })
  await waiting
  assert.equal(completed, false)
  await writeFile(statusFile, "0")
  assert.notEqual((await pending).isError, true)
  assert.equal(reports, 1)
})

it("returns a resumable result when the user steers during or just before a wait", { timeout: 10_000 }, async t => {
  const workspace = await mkdtemp(join(tmpdir(), "moyai-wait-steer-"))
  const runner = Fastify()
  const wait = registerBackgroundWait(runner, workspace)
  const client = new Client({ name: "wait-steer-test", version: "1" })
  t.after(async () => {
    wait.end()
    await client.close()
    await runner.close()
    await rm(workspace, { recursive: true, force: true })
  })
  await runner.listen({ port: 0, host: "localhost" })
  let reportWait!: () => void
  const waiting = new Promise<void>(resolve => { reportWait = resolve })
  const server = wait.begin(new AbortController().signal, reportWait)!
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: { headers: { authorization: "Bearer " + server.token } },
  }))
  const call = async (status_file: string, watch_id?: string) => {
    const result = await client.callTool({ name: "wait_for_task", arguments: { status_file, timeout_seconds: 60, watch_id } })
    assert.notEqual(result.isError, true)
    return JSON.parse((result.content as Array<{ text: string }>)[0].text)
  }
  const steering = new TurnSteering({ runId: "run", sessionId: "session", writerEpoch: 1 }, undefined, wait.steered)
  steering.connect(async text => ({ outcome: text === "idle" ? "promptRequired" : "injected" }))

  // Messages sent close together free every wait in progress, once.
  const pending = Promise.all([call("one.status"), call("two.status")])
  await waiting
  assert.equal(await steering.submit("1", "update"), "injected")
  await delay(100)
  assert.equal(await steering.submit("1b", "and this"), "injected")
  const [one, two] = await pending
  for (const result of [one, two]) {
    assert.equal(result.outcome, "pending")
    assert.match(result.interrupted, /new user message/)
  }

  // The same watch resumes and is not interrupted twice, nor by input the harness did not take.
  assert.equal(await steering.submit("2", "idle"), "promptRequired")
  let resumed = false
  const finished = call("one.status", one.watch_id).then(result => { resumed = true; return result })
  await delay(600)
  assert.equal(resumed, false)
  await writeFile(join(workspace, "one.status"), "0")
  const result = await finished
  assert.equal(result.outcome, "exited")
  assert.equal(result.interrupted, undefined)
  assert.equal(result.watchRestarted, undefined)

  // A message that lands while the model is still writing its wait call frees that wait too.
  assert.equal(await steering.submit("3", "another"), "injected")
  await delay(400)
  assert.match((await call("two.status", two.watch_id)).interrupted, /new user message/)
})

it("returns a resumable result before a relayed wait hits the client's HTTP deadline", { timeout: 12_000 }, async t => {
  const workspace = await mkdtemp(join(tmpdir(), "moyai-wait-budget-"))
  const runner = Fastify()
  const wait = registerBackgroundWait(runner, workspace, { callBudgetMs: 500 })
  const relay = new AcpRelay()
  const dispatcher = new Agent({ headersTimeout: 1_250, bodyTimeout: 1_250 })
  const client = new Client({ name: "wait-budget-test", version: "1" })
  t.after(async () => {
    wait.end()
    await client.close()
    await dispatcher.destroy()
    await relay.close()
    await runner.close()
    await rm(workspace, { recursive: true, force: true })
  })
  await runner.listen({ port: 0, host: "localhost" })
  const controller = new AbortController()
  const server = wait.begin(controller.signal)!
  const session = relay.open(await relay.listen())
  const servers = [{ type: "http" as const, name: "wait", url: server.url,
    headers: [{ name: "Authorization", value: `Bearer ${server.token}` }] }]
  session.begin(undefined, servers, {}, controller.signal)
  const [endpoint] = session.localMcp(servers)
  assert.ok("url" in endpoint)
  await client.connect(new StreamableHTTPClientTransport(new URL(endpoint.url), {
    fetch: (input, init) => fetch(input, { ...init, dispatcher } as RequestInit),
  }))
  const call = async (timeout_seconds: number, watch_id?: string) => {
    const result = await client.callTool({ name: "wait_for_task", arguments: { status_file: "task.status", timeout_seconds, watch_id } })
    assert.notEqual(result.isError, true)
    const content = result.content as Array<{ text: string }>
    return JSON.parse(content[0].text)
  }

  const pending = await call(5)
  assert.equal(pending.outcome, "pending")
  assert.equal(pending.remainingSeconds, 5)
  await writeFile(join(workspace, "task.status"), "0")
  assert.equal(typeof pending.watch_id, "string")
  const resumed = await call(pending.remainingSeconds, pending.watch_id)
  assert.equal(resumed.outcome, "exited")
  assert.equal(resumed.exitCode, 0)
})

it("observes a pattern between wait calls even after it leaves the log tail", { timeout: 12_000 }, async t => {
  const workspace = await mkdtemp(join(tmpdir(), "moyai-wait-resume-"))
  const runner = Fastify()
  const wait = registerBackgroundWait(runner, workspace, { callBudgetMs: 500 })
  const client = new Client({ name: "wait-resume-test", version: "1" })
  t.after(async () => {
    wait.end()
    await client.close()
    await runner.close()
    await rm(workspace, { recursive: true, force: true })
  })
  await runner.listen({ port: 0, host: "localhost" })
  const server = wait.begin(new AbortController().signal)!
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: { headers: { authorization: "Bearer " + server.token } },
  }))
  const logPath = join(workspace, "task.log")
  const pattern = "ready 🚀"
  const call = async (pending?: { remainingSeconds: number; watch_id?: string }) => {
    const result = await client.callTool({
      name: "wait_for_task",
      arguments: {
        log_file: "task.log", pattern, timeout_seconds: pending?.remainingSeconds ?? 5,
        watch_id: pending?.watch_id,
      },
    })
    assert.notEqual(result.isError, true)
    return JSON.parse((result.content as Array<{ text: string }>)[0].text)
  }
  await writeFile(logPath, "starting\n")
  const pending = await call()
  assert.equal(pending.outcome, "pending")
  await appendFile(logPath, pattern)
  await delay(600)
  await appendFile(logPath, "x".repeat(256 * 1024 + 1))
  assert.equal((await call(pending)).outcome, "pattern_found")
  assert.equal(typeof pending.watch_id, "string")
})

it("retains the original deadline and restarts expired or unknown watches", { timeout: 12_000 }, async t => {
  const workspace = await mkdtemp(join(tmpdir(), "moyai-wait-expiry-"))
  const runner = Fastify()
  const wait = registerBackgroundWait(runner, workspace, { callBudgetMs: 200, watchGraceMs: 700 })
  const client = new Client({ name: "wait-expiry-test", version: "1" })
  t.after(async () => {
    wait.end()
    await client.close()
    await runner.close()
    await rm(workspace, { recursive: true, force: true })
  })
  await runner.listen({ port: 0, host: "localhost" })
  const server = wait.begin(new AbortController().signal)!
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: { headers: { authorization: "Bearer " + server.token } },
  }))
  const call = async (watch_id?: string, timeout_seconds = 1) => {
    const result = await client.callTool({
      name: "wait_for_task", arguments: { status_file: "task.status", timeout_seconds, watch_id },
    })
    assert.notEqual(result.isError, true)
    return JSON.parse((result.content as Array<{ text: string }>)[0].text)
  }
  const pending = await call()
  assert.equal(pending.outcome, "pending")
  const resumed = await call(pending.watch_id, 600)
  assert.equal(resumed.watch_id, pending.watch_id)
  await delay(750)
  const timedOut = await call(pending.watch_id, 600)
  assert.equal(timedOut.outcome, "timeout")
  assert.equal(timedOut.watchRestarted, undefined)

  await delay(700)
  await writeFile(join(workspace, "task.status"), "0")
  for (const id of [pending.watch_id, "unknown-watch"]) {
    const restarted = await call(id)
    assert.equal(restarted.outcome, "exited")
    assert.equal(restarted.exitCode, 0)
    assert.equal(restarted.watchRestarted, true)
  }
})

it("aborts active and detached watches when the wait session ends", { timeout: 12_000 }, async t => {
  const workspace = await mkdtemp(join(tmpdir(), "moyai-wait-end-"))
  const runner = Fastify()
  const wait = registerBackgroundWait(runner, workspace, { callBudgetMs: 500 })
  const clients: Client[] = []
  t.after(async () => {
    wait.end()
    for (const client of clients) await client.close()
    await runner.close()
    await rm(workspace, { recursive: true, force: true })
  })
  await runner.listen({ port: 0, host: "localhost" })
  const connect = async () => {
    const server = wait.begin(new AbortController().signal)!
    const client = new Client({ name: "wait-end-test", version: "1" })
    clients.push(client)
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: { authorization: "Bearer " + server.token } },
    }))
    return (watch_id?: string) => client.callTool({
      name: "wait_for_task", arguments: { status_file: "task.status", timeout_seconds: 600, watch_id },
    })
  }
  const payload = (result: unknown) =>
    JSON.parse((result as { content: Array<{ text: string }> }).content[0].text)
  const call = await connect()
  const detached = payload(await call())
  assert.equal(detached.outcome, "pending")
  const active = call(detached.watch_id)
  await delay(100)
  wait.end()
  assert.equal((await active).isError, true)
  await writeFile(join(workspace, "task.status"), "0")
  const next = await connect()
  const restarted = payload(await next(detached.watch_id))
  assert.equal(restarted.watchRestarted, true)
  assert.equal(restarted.outcome, "exited")
})

it("delivers a resumed watch error once and lets a later call recover", { timeout: 12_000 }, async t => {
  const workspace = await mkdtemp(join(tmpdir(), "moyai-wait-watch-error-"))
  const runner = Fastify()
  const wait = registerBackgroundWait(runner, workspace, { callBudgetMs: 300 })
  const client = new Client({ name: "wait-error-test", version: "1" })
  t.after(async () => {
    wait.end()
    await client.close()
    await runner.close()
    await rm(workspace, { recursive: true, force: true })
  })
  await runner.listen({ port: 0, host: "localhost" })
  const server = wait.begin(new AbortController().signal)!
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: { headers: { authorization: "Bearer " + server.token } },
  }))
  const call = (watch_id?: string) => client.callTool({
    name: "wait_for_task", arguments: { status_file: "task.status", timeout_seconds: 5, watch_id },
  })
  const text = (result: unknown) => (result as { content: Array<{ text: string }> }).content[0].text
  const pending = JSON.parse(text(await call()))
  assert.equal(pending.outcome, "pending")
  assert.equal(typeof pending.watch_id, "string")
  const path = join(workspace, "task.status")
  await mkdir(path)
  const error = await call(pending.watch_id)
  assert.equal(error.isError, true)
  assert.match(text(error), /^Moyai tool error: wait\.watch_file_rejected\nWatch regular, non-hidden files inside the workspace\./)
  assert.ok(text(error).includes(workspace))
  assert.match(text(error), /do not relaunch/i)
  const restarted = await call(pending.watch_id)
  assert.equal(restarted.isError, true)
  assert.match(text(restarted), /^Moyai tool error: wait\.watch_file_rejected\nWatch not found; started a fresh watch\./)
  await rm(path, { recursive: true })
  await writeFile(path, "0")
  assert.equal(JSON.parse(text(await call())).outcome, "exited")
})

it("waits for a wrapped background command to exit or log a pattern, bounded and turn-scoped", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "moyai-wait-"))
  const outside = await mkdtemp(join(tmpdir(), "moyai-wait-outside-"))
  const runner = Fastify()
  const wait = registerBackgroundWait(runner, workspace)
  t.after(async () => {
    wait.end()
    await runner.close()
    await rm(workspace, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  })
  await runner.listen({ port: 0, host: "localhost" })
  const controller = new AbortController()
  const server = wait.begin(controller.signal)!
  assert.ok(server.token.length >= 32)
  const http = { mcpCapabilities: { http: true } }
  const base = { gatewayBaseUrl: "https://gateway.example.test/api/internal/gateway/v1", additionalServers: { wait: server } }
  assert.deepEqual(turnMcpServers(base), [])
  assert.deepEqual(turnMcpServers(base, http).map(s => s.name), ["wait"])
  assert.match(BACKGROUND_WAIT_INSTRUCTIONS, /wait_for_task/)
  assert.match(BACKGROUND_WAIT_INSTRUCTIONS, /sleep/i)

  const client = new Client({ name: "example", version: "1" })
  t.after(() => client.close())
  const headers = { authorization: "Bearer " + server.token }
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers } }))
  const tools = (await client.listTools()).tools
  assert.deepEqual(tools.map(tool => tool.name), ["wait_for_task"])
  assert.match(tools[0].description ?? "", /turn-local, not durable across turn end or sandbox restart/)
  assert.match(tools[0].description ?? "", /Use schedule_task or a matching watch/)
  assert.match(tools[0].description ?? "", /For external review bots, use schedule_task/)
  // MCP clients route tool approvals by these hints; Codex's default Auto mode
  // treats a tool with no read-only hint as needing approval, which stalls the
  // wait this tool exists to make unattended. The hint must stay truthful: the
  // tool only reads bounded, workspace-validated files.
  assert.deepEqual(tools[0].annotations, { readOnlyHint: true })
  const call = (args: Record<string, unknown>) => client.callTool({ name: "wait_for_task", arguments: args })
  const payload = (result: unknown) =>
    JSON.parse((result as { content: Array<{ text: string }> }).content[0].text) as Record<string, unknown>

  // Early exit: the command already finished when the wait starts.
  await writeFile(join(workspace, "task.log"), "building\nerror: broken pipe\n")
  await writeFile(join(workspace, "task.status"), "3")
  const started = Date.now()
  const exited = payload(await call({ status_file: "task.status", log_file: "task.log", timeout_seconds: 30 }))
  assert.ok(Date.now() - started < 5_000)
  assert.equal(exited.outcome, "exited")
  assert.equal(exited.exitCode, 3)
  assert.match(String(exited.logTail), /broken pipe/)

  const checkout = join(workspace, "repository")
  await mkdir(checkout)
  await writeFile(join(checkout, "task.status"), "0")
  const fromCheckout = payload(await call({ status_file: join(checkout, "task.status") }))
  assert.equal(fromCheckout.exitCode, 0)

  const exitTimer = setTimeout(() => { void writeFile(join(workspace, "pending.status"), "0") }, 300)
  t.after(() => clearTimeout(exitTimer))
  const completed = payload(await call({ status_file: "pending.status", timeout_seconds: 5 }))
  assert.equal(completed.outcome, "exited")
  assert.equal(completed.exitCode, 0)

  // Pattern: resolves when the literal text appears, before any exit status.
  const logPath = join(workspace, "server.log")
  await writeFile(logPath, "starting\n")
  const append = setTimeout(() => { void writeFile(logPath, "starting\nServer listening on 8080\n") }, 400)
  t.after(() => clearTimeout(append))
  const found = payload(await call({ log_file: "server.log", pattern: "listening on 8080", timeout_seconds: 30 }))
  assert.equal(found.outcome, "pattern_found")
  assert.ok(Number(found.waitedMs) >= 200)

  // The timeout is bounded and reported without failing the tool call.
  const slow = payload(await call({ status_file: "never.status", timeout_seconds: 1 }))
  assert.equal(slow.outcome, "timeout")
  assert.ok(Number(slow.waitedMs) >= 900)

  // Input validation and workspace path limits: regular files inside the
  // workspace only, with no reads through links, dotfiles or traversal.
  await writeFile(join(outside, "task.status"), "0")
  await symlink(join(outside, "task.status"), join(workspace, "linked.status"))
  await writeFile(join(workspace, ".hidden.status"), "0")
  const failing = (args: Record<string, unknown>) => call(args).then(result => result.isError === true, () => true)
  for (const args of [
    {},
    { pattern: "oops" },
    { log_file: "server.log" },
    { status_file: "../task.status" },
    { status_file: join(outside, "task.status") },
    { status_file: "linked.status" },
    { status_file: ".hidden.status" },
    { log_file: "linked.status", pattern: "0" },
    { status_file: "task.status", log_file: "linked.status" },
    { status_file: "task.status", timeout_seconds: 0 },
    { status_file: "task.status", timeout_seconds: 6000 },
  ]) {
    assert.equal(await failing({ timeout_seconds: 5, ...args }), true, JSON.stringify(args))
  }
  // Requests need the turn token and the wait stops with the turn.
  const probe = (token: string) => runner.inject({
    method: "POST", url: new URL(server.url).pathname,
    headers: { authorization: "Bearer " + token }, payload: {},
  })
  assert.equal((await probe("wrong")).statusCode, 403)
  const pending = call({ status_file: "never.status", timeout_seconds: 300 })
  const abortTimer = setTimeout(() => controller.abort(), 300)
  t.after(() => clearTimeout(abortTimer))
  const cancelled = await pending.then(result => result.isError === true, () => true)
  assert.equal(cancelled, true)
  assert.equal((await probe(server.token)).statusCode, 403)
  wait.end()
  const next = wait.begin(new AbortController().signal)!
  assert.notEqual(next.token, server.token)
  assert.equal((await probe(server.token)).statusCode, 403)
})

it("steers wait files away from /tmp before launch and explains how to recover from a refused path", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "moyai-wait-workspace-"))
  const outside = await mkdtemp(join(tmpdir(), "moyai-wait-tmp-job-"))
  const runner = Fastify()
  const wait = registerBackgroundWait(runner, workspace)
  const client = new Client({ name: "example", version: "1" })
  t.after(async () => {
    await client.close()
    wait.end()
    await runner.close()
    await rm(workspace, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  })
  await runner.listen({ port: 0, host: "localhost" })
  const server = wait.begin(new AbortController().signal)!
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: { headers: { authorization: "Bearer " + server.token } },
  }))

  await writeFile(join(outside, "job.status"), "0")
  const refused = await client.callTool({ name: "wait_for_task", arguments: { status_file: join(outside, "job.status") } })
  assert.equal(refused.isError, true)
  assert.ok(Array.isArray(refused.content))
  assert.equal(refused.content[0].type, "text")
  const message = String(refused.content[0].text)
  assert.ok(message.includes(workspace), message)
  assert.match(message, /do not relaunch/i)

  for (const command of ["claude-code-acp", "codex-acp"]) {
    const instructions = backgroundWaitInstructions(command, workspace)
    assert.ok(instructions.includes(workspace))
    assert.match(instructions, /not .*\/tmp/)
  }
  const [tool] = (await client.listTools()).tools
  assert.ok(tool.description)
  assert.ok(tool.description.includes(workspace))
  assert.match(tool.description, /not .*\/tmp/)

  // Each refusal names the argument and the rule it broke, so the next call can be the fix.
  assert.match(message, /Rejected status_file: the path is outside the workspace/)
  await mkdir(join(workspace, ".logs"))
  await mkdir(join(workspace, "secret-scanner"))
  await mkdir(join(workspace, "dir.status"))
  await writeFile(join(workspace, "job.log"), "started\n")
  await symlink(join(outside, "job.status"), join(workspace, "linked.status"))
  for (const [args, reason, rule] of [
    [{ status_file: join(workspace, ".logs", "job.status") }, /Rejected status_file: the path part "\.logs" is not allowed\. No part of the path may start with a dot/, "status_file: private_name"],
    [{ status_file: "job.status", log_file: "secret-scanner/job.log" }, /Rejected log_file: the path part "secret-scanner" is not allowed/, "log_file: private_name"],
    [{ status_file: "nope.status", log_file: "node_modules/job.log", pattern: "x" }, /Rejected log_file: the path part "node_modules"/, "log_file: private_name"],
    [{ status_file: "../job.status" }, /Rejected status_file: the path contains '\.\.'/, "status_file: invalid_path"],
    [{ status_file: "linked.status" }, /Rejected status_file: the path is or passes through a symlink/, "status_file: linked"],
    [{ status_file: "dir.status" }, /Rejected status_file: the path is a directory/, "status_file: not_regular_file"],
  ] as const) {
    const result = await client.callTool({ name: "wait_for_task", arguments: { timeout_seconds: 5, ...args } })
    assert.equal(result.isError, true, JSON.stringify(args))
    const text = String((result.content as Array<{ text: string }>)[0].text)
    assert.match(text, /^Moyai tool error: wait\.watch_file_rejected\nWatch regular, non-hidden files inside the workspace\. /)
    assert.match(text, reason)
    assert.match(text, /do not relaunch/i)
    // Telemetry gets the argument and the rule, never the path.
    assert.equal(watchRejectionRule(text), rule)
  }
  assert.equal(watchRejectionRule(message), "status_file: outside_workspace")
  for (const [says, rule] of [["the file is not readable.", "unreadable"], ["the file could not be opened.", "open_failed"]]) {
    assert.equal(watchRejectionRule(`Watch regular files. Rejected log_file: ${says} Create the files inside.`), "log_file: " + rule)
  }
  assert.equal(watchRejectionRule("Watch regular, non-hidden files inside the workspace."), undefined)

  await writeFile(join(workspace, "job.status"), "0")
  const accepted = await client.callTool({ name: "wait_for_task", arguments: { status_file: join(workspace, "job.status") } })
  assert.notEqual(accepted.isError, true)
  assert.ok(Array.isArray(accepted.content))
  assert.equal(accepted.content[0].type, "text")
  assert.equal(JSON.parse(String(accepted.content[0].text)).exitCode, 0)
})

it("keeps the Codex launch recipe alive until the status file is written, generic recipe elsewhere", async t => {
  for (const command of ["claude-code-acp", "claude-agent-acp", "hermes", "custom-adapter"]) {
    assert.equal(backgroundWaitInstructions(command), BACKGROUND_WAIT_INSTRUCTIONS)
  }
  const codex = backgroundWaitInstructions("codex-acp")
  assert.equal(codex, CODEX_BACKGROUND_WAIT_INSTRUCTIONS)
  assert.match(codex, /wait_for_task/)
  assert.match(codex, /turn-local, not durable across turn end or sandbox restart/)
  assert.match(codex, /sleep/i)
  assert.ok(codex.includes(CODEX_BACKGROUND_WAIT_EXAMPLE))
  // Jobs detached with a bare '&' or under setsid were observed not to
  // survive the launching exec shell on Codex, so the Codex recipe must not
  // point at the generic detached background mode.
  assert.match(codex, /setsid/)
  assert.ok(!codex.includes("shell's background mode"))
  // A healthy quiet job writes nothing until it exits, a yielding exec call
  // is not a terminated one, and a job whose status write was lost may still
  // have run: no fail-fast on a missing status file alone, no blind re-waits,
  // and no automatic rerun of a command whose outcome was never verified.
  assert.match(codex, /not a failure by itself/)
  assert.match(codex, /yielded with the wrapper still running has not ended/)
  assert.match(codex, /confirmed to have exited/)
  assert.match(codex, /never automatically rerun a command whose outcome you have not verified/)
  execFileSync("bash", ["-n", "-c", CODEX_BACKGROUND_WAIT_EXAMPLE])

  // The documented wrapper, run exactly as written with a short deterministic
  // job, confirms the launch before the job ends, holds the launching shell
  // until the job exits, and leaves the status file wait_for_task resolves on.
  const workspace = await mkdtemp(join(tmpdir(), "moyai-wait-codex-"))
  const runner = Fastify()
  const wait = registerBackgroundWait(runner, workspace)
  t.after(async () => {
    wait.end()
    await runner.close()
    await rm(workspace, { recursive: true, force: true })
  })
  await runner.listen({ port: 0, host: "localhost" })
  const server = wait.begin(new AbortController().signal)!
  const client = new Client({ name: "example", version: "1" })
  t.after(() => client.close())
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: { headers: { authorization: "Bearer " + server.token } },
  }))
  const command = CODEX_BACKGROUND_WAIT_EXAMPLE.replace("(cmd)", "(printf start; sleep 0.5; printf done)")
  assert.notEqual(command, CODEX_BACKGROUND_WAIT_EXAMPLE)
  const launch = spawn("bash", ["-c", command], { cwd: workspace })
  const confirmed = new Promise<boolean>(resolve => launch.stdout.once("data", chunk =>
    resolve(String(chunk).includes("bg-started") && !existsSync(join(workspace, "task.status")))))
  const exited = new Promise<number | null>(resolve => launch.once("exit", resolve))
  const result = await client.callTool({ name: "wait_for_task", arguments: {
    status_file: "task.status", log_file: "task.log", timeout_seconds: 30,
  } })
  const payload = JSON.parse((result as { content: Array<{ text: string }> }).content[0].text) as Record<string, unknown>
  assert.equal(await confirmed, true)
  assert.equal(await exited, 0)
  assert.equal(payload.outcome, "exited")
  assert.equal(payload.exitCode, 0)
  assert.equal(payload.logTail, "startdone")
})

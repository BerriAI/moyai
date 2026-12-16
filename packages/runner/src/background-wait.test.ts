import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "node:test"
import Fastify from "fastify"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { turnMcpServers } from "./acp-bridge.js"
import { BACKGROUND_WAIT_INSTRUCTIONS, registerBackgroundWait } from "./background-wait.js"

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

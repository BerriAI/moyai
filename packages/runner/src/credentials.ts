import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { CredentialTarget, CredentialUse, type RunnerTurnRequest } from "@moyai/shared"
import type { FastifyInstance } from "fastify"
import { z } from "zod"
import { redactRunnerText } from "./telemetry.js"

type Access = NonNullable<RunnerTurnRequest["credentialAccess"]>
const result = z.object({ status: z.string().optional(), request: z.string().uuid().optional(),
  grant: z.string().uuid().optional(), credential: z.string().uuid().optional(), value: z.string().min(1).optional(), result: z.unknown() })

async function broker(access: Access, body: object, signal: AbortSignal) {
  const response = await fetch(access.url, { method: "POST", redirect: "error", signal,
    headers: { "content-type": "application/json", authorization: `Bearer ${access.token}` }, body: JSON.stringify(body) })
  if (!response.ok) throw new Error("Credential access ended")
  return result.parse(await response.json())
}

// Buffer before redaction so a value split across chunks cannot reach the model.
export async function credentialCommand(workspace: string, command: string, target: string, value: string,
  signal: AbortSignal, check: () => Promise<unknown>) {
  signal.throwIfAborted()
  const child = spawn("/bin/sh", ["-c", command], { cwd: workspace, detached: true, stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, LANG: "C.UTF-8", [target]: value } })
  let stopped = false
  function killGroup() {
    if (child.pid) {
      try { process.kill(-child.pid, "SIGKILL") } catch { /* process group already exited */ }
    }
  }
  function stop() {
    stopped = true
    killGroup()
  }
  const chunks: Buffer[] = []
  let bytes = 0
  function receive(chunk: Buffer) {
    bytes += chunk.length
    if (bytes > 64 * 1024) stop()
    else chunks.push(chunk)
  }
  child.stdout.on("data", receive)
  child.stderr.on("data", receive)
  signal.addEventListener("abort", stop, { once: true })
  let checking = false
  const interval = setInterval(async () => {
    if (checking) return
    checking = true
    try { await check() } catch { stop() } finally { checking = false }
  }, 2000)
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject)
      child.once("exit", killGroup)
      child.once("close", resolve)
    })
    if (stopped || signal.aborted) throw new Error("Credential command stopped")
    const output = Buffer.concat(chunks).toString("utf8").replaceAll(value, "[REDACTED]")
    return { code, output: redactRunnerText(output, [value]) }
  } finally {
    clearInterval(interval)
    signal.removeEventListener("abort", stop)
  }
}

function tools(workspace: string, access: Access, signal: AbortSignal, protect: (value: string) => void) {
  const server = new McpServer({ name: "credentials", version: "1.0.0" })
  async function respond(action: () => Promise<unknown>) {
    try {
      const data = await action()
      return { content: [{ type: "text" as const, text: JSON.stringify(data) }] }
    } catch {
      return { isError: true, content: [{ type: "text" as const, text: "Credential unavailable or operation stopped. Check the session attachments." }] }
    }
  }
  server.registerTool("request_credential", {
    description: "Resolve a shell variable or gateway MCP server ID. Reuses an attachment or a single eligible saved credential. Otherwise asks the owner privately. Returns attached or skipped.",
    inputSchema: { use: CredentialUse, target: CredentialTarget, reason: z.string().min(1).max(300) },
  }, (input, extra) => respond(async () => {
    const active = AbortSignal.any([signal, extra.signal, AbortSignal.timeout(305_000)])
    const requested = await broker(access, { ...input, action: "request" }, active)
    let status = requested.status
    while (status === "waiting") {
      await delay(1000, undefined, { signal: active })
      status = (await broker(access, { ...input, action: "poll", request: requested.request }, active)).status
    }
    return { status }
  }))
  server.registerTool("run_with_credential", {
    description: "Run a shell command or SDK with one attached variable in a fresh workspace process. Never print, save or copy the value.",
    inputSchema: { target: CredentialTarget, command: z.string().min(1).max(16384) },
  }, ({ target, command }, extra) => respond(async () => {
    const active = AbortSignal.any([signal, extra.signal, AbortSignal.timeout(120_000)])
    const request = { target, use: "shell" }
    const { grant, credential } = await broker(access, { ...request, action: "grant" }, active)
    const { value } = await broker(access, { ...request, action: "redeem", grant }, active)
    if (!value) throw new Error("Credential unavailable")
    protect(value)
    return credentialCommand(workspace, command, target, value, active, () =>
      broker(access, { ...request, action: "check", credential }, AbortSignal.any([active, AbortSignal.timeout(4000)])))
  }))
  server.registerTool("call_with_credential", {
    description: "Call an approved gateway tool with the attached bearer credential for its MCP server ID.",
    inputSchema: { target: CredentialTarget, name: z.string(), arguments: z.record(z.unknown()) },
  }, (input, extra) => respond(async () => (await broker(access, { ...input, action: "tool", use: "tool" },
    AbortSignal.any([signal, extra.signal, AbortSignal.timeout(65_000)]))).result))
  return server
}

export function registerCredentials(app: FastifyInstance, workspace: string) {
  let current: { token: string; controller: AbortController; signal: AbortSignal; server: () => McpServer } | undefined
  app.post("/credentials/mcp", async (request, reply) => {
    if (!current || current.signal.aborted || request.headers.authorization !== `Bearer ${current.token}`) return reply.code(403).send()
    const server = current.server()
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    await server.connect(transport)
    reply.hijack()
    try { await transport.handleRequest(request.raw, reply.raw, request.body) }
    finally { await server.close() }
  })
  return {
    begin(access: Access | undefined, abort: AbortSignal, protect: (value: string) => void) {
      const address = app.server.address()
      if (!access || !address || typeof address === "string") return
      current?.controller.abort()
      const controller = new AbortController()
      const signal = AbortSignal.any([abort, controller.signal])
      const token = randomBytes(32).toString("hex")
      current = { token, controller, signal, server: () => tools(workspace, access, signal, protect) }
      return { url: `http://localhost:${address.port}/credentials/mcp`, token }
    },
    end() {
      current?.controller.abort()
      current = undefined
    },
  }
}

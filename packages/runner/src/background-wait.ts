import { randomBytes } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import type { FastifyInstance } from "fastify"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { z } from "zod"
import { openAttachment } from "./attachments.js"

export const BACKGROUND_WAIT_INSTRUCTIONS =
  "Never monitor a background shell command with fixed sleeps or repeated polling commands. " +
  "Use the shell's background mode with fresh workspace paths for the log and atomic exit-status file, for example: " +
  "(cmd) > task.log 2>&1; printf '%s' $? > task.status.tmp && mv task.status.tmp task.status. " +
  "Then call wait_for_task with the absolute workspace paths of the status and log files, " +
  "to pause until the command exits, the pattern appears, or the bounded timeout lapses."

// Observed on Codex: jobs detached with a bare '&' or under setsid did not
// survive their exec call's shell and were gone before writing the status
// file, while a wrapper holding the shell open with a trailing wait completed
// and left the status behind. The Codex recipe therefore keeps the launching
// shell alive for the job's whole lifetime instead of detaching.
export const CODEX_BACKGROUND_WAIT_EXAMPLE =
  "( (cmd) > task.log 2>&1; printf '%s' $? > task.status.tmp && mv task.status.tmp task.status ) & echo bg-started; wait"

export const CODEX_BACKGROUND_WAIT_INSTRUCTIONS =
  "Never monitor a background shell command with fixed sleeps or repeated polling commands. " +
  "Detached jobs do not outlive your exec call's shell here: jobs launched with a bare '&', or under setsid, were " +
  "gone before they could write their exit-status file, the launch still looked successful, and a later wait could " +
  "only time out. Do not detach; keep the launching shell alive for the job's whole lifetime: background the " +
  "wrapped command with fresh workspace paths for the log and atomic exit-status file, confirm the launch, and hold " +
  "the shell with a trailing wait, for example: " +
  CODEX_BACKGROUND_WAIT_EXAMPLE + ". " +
  "Run that wrapper with your exec tool's managed background mode when it offers one, so the call yields while the " +
  "wrapper keeps running; otherwise run it in the foreground and let the call return when the job ends. " +
  "Then call wait_for_task with the absolute workspace paths of the status and log files, " +
  "to pause until the command exits, the pattern appears, or the bounded timeout lapses. " +
  "A healthy quiet job writes no status until it exits, so a missing status file or an empty log is not a failure " +
  "by itself, and an exec call that yielded with the wrapper still running has not ended. Suspect a broken launch " +
  "only once the launching call is confirmed to have exited without leaving the status file — and even then check " +
  "the log and the job's own effects first: the job may have run with only the status write lost, so never " +
  "automatically rerun a command whose outcome you have not verified, and never blindly retry the wait."

function waitFileLocation(workspace: string) {
  return `Create the log and status files inside the Moyai workspace (${workspace}), not in /tmp or a hidden directory.`
}

export function backgroundWaitInstructions(harnessCommand: string, workspace?: string) {
  const instructions = harnessCommand === "codex-acp" ? CODEX_BACKGROUND_WAIT_INSTRUCTIONS : BACKGROUND_WAIT_INSTRUCTIONS
  return workspace === undefined ? instructions : `${waitFileLocation(workspace)} ${instructions}`
}

const POLL_MS = 250
const STATUS_BYTES = 256
const SCAN_BYTES = 256 * 1024
const TAIL_BYTES = 4096
const MAX_WAIT_SECONDS = 600
export const BACKGROUND_WAIT_TRANSPORT_TIMEOUT_MS = (MAX_WAIT_SECONDS + 60) * 1000

const WaitInput = {
  status_file: z.string().min(1).optional()
    .describe("Absolute path inside the workspace or workspace-root-relative path of the atomic exit-status file."),
  log_file: z.string().min(1).optional()
    .describe("Absolute path inside the workspace or workspace-root-relative path of the log for the pattern and tail."),
  pattern: z.string().min(1).max(512).optional()
    .describe("Literal text (not a regular expression) that ends the wait when found in the most recent 256 KiB of the log."),
  timeout_seconds: z.number().int().min(1).max(MAX_WAIT_SECONDS).default(120)
    .describe(`Longest time to wait, up to ${MAX_WAIT_SECONDS} seconds. On timeout the task keeps running.`),
}

function failure(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] }
}

// The pattern scan reads only the newest SCAN_BYTES of the log each poll, so
// one call never holds more than that in memory however large the log grows.
async function readEnd(workspace: string, path: string, maxBytes: number) {
  const { handle, size } = await openAttachment(workspace, path)
  try {
    const length = Math.min(size, maxBytes)
    const buffer = Buffer.alloc(length)
    const { bytesRead } = await handle.read(buffer, 0, length, size - length)
    return buffer.subarray(0, bytesRead).toString("utf8")
  } finally { await handle.close() }
}

// A file that does not exist yet is the normal "still running" case. Any other
// refusal (traversal, links, hidden or non-regular files) ends the wait.
async function readWatched(workspace: string, path: string, maxBytes: number) {
  try {
    return await readEnd(workspace, path, maxBytes)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
}

function waitMcp(workspace: string, signal: AbortSignal) {
  const server = new McpServer({ name: "wait", version: "1.0.0" })
  server.registerTool("wait_for_task", {
    description: "Wait for a background shell command instead of fixed sleeps. Watches a workspace log and the " +
      "atomic exit-status file its wrapper writes, for example: (cmd) > task.log 2>&1; " +
      "printf '%s' $? > task.status.tmp && mv task.status.tmp task.status. Pass absolute workspace paths. " +
      "Returns when the status file appears, " +
      "a literal pattern shows up in the log, or the bounded timeout lapses. Regular files only. " +
      waitFileLocation(workspace),
    inputSchema: WaitInput,
    // Approval routers (Codex MCP Auto mode) treat an absent hint as writable
    // and hold the call for review, which defeats an unattended wait. The tool
    // only reads bounded, workspace-validated files, so the hint is truthful.
    annotations: { readOnlyHint: true },
  }, async ({ status_file, log_file, pattern, timeout_seconds }, extra) => {
    const active = AbortSignal.any([signal, extra.signal])
    if (pattern && !log_file) return failure("Provide log_file with pattern.")
    if (!status_file && !(log_file && pattern)) return failure("Provide status_file, or log_file with pattern.")
    const started = Date.now()
    const deadline = started + timeout_seconds * 1000
    const finish = async (outcome: Record<string, unknown>) => {
      const logTail = log_file ? await readWatched(workspace, log_file, TAIL_BYTES) : undefined
      active.throwIfAborted()
      const text = JSON.stringify({ ...outcome, waitedMs: Date.now() - started, ...(logTail !== undefined && { logTail }) })
      return { content: [{ type: "text" as const, text }] }
    }
    try {
      while (true) {
        active.throwIfAborted()
        if (status_file) {
          const status = await readWatched(workspace, status_file, STATUS_BYTES)
          if (status !== undefined) {
            const exitCode = /^-?\d{1,6}$/.test(status.trim()) ? Number(status.trim()) : null
            return await finish({ outcome: "exited", exitCode })
          }
        }
        if (log_file && pattern && (await readWatched(workspace, log_file, SCAN_BYTES))?.includes(pattern)) {
          return await finish({ outcome: "pattern_found", pattern })
        }
        const remaining = deadline - Date.now()
        if (remaining <= 0) return await finish({ outcome: "timeout" })
        await delay(Math.min(POLL_MS, remaining), undefined, { signal: active })
      }
    } catch {
      if (active.aborted) return failure("The wait ended with the turn. The background task may still be running.")
      return failure("Watch regular, non-hidden files inside the workspace. " + waitFileLocation(workspace) +
        " If the task is already running with files elsewhere, monitor it using the launching shell tool; do not relaunch it.")
    }
  })
  return server
}

export function registerBackgroundWait(app: FastifyInstance, workspace: string) {
  let current: { token: string; done: AbortController; signal: AbortSignal; server: () => McpServer } | undefined
  app.post("/background-wait/mcp", async (request, reply) => {
    if (!current || current.signal.aborted || request.headers.authorization !== `Bearer ${current.token}`) {
      return reply.code(403).send()
    }
    const server = current.server()
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    await server.connect(transport)
    reply.hijack()
    try { await transport.handleRequest(request.raw, reply.raw, request.body) }
    finally { await server.close() }
  })
  return {
    begin(abort: AbortSignal) {
      const address = app.server.address()
      if (!address || typeof address === "string") return
        const done = new AbortController()
        const signal = AbortSignal.any([abort, done.signal])
        const token = randomBytes(32).toString("hex")
        current?.done.abort()
      current = { done, signal, token, server: () => waitMcp(workspace, signal) }
      return { url: `http://localhost:${address.port}/background-wait/mcp`, token }
    },
    end() {
      current?.done.abort()
      current = undefined
    },
  }
}

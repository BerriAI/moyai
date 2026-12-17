import { createHash } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import type { FastifyInstance } from "fastify"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { registerTurnMcp } from "./turn-mcp.js"
import { z } from "zod"
import { openAttachment } from "./attachments.js"

const WAIT_RESUME_INSTRUCTIONS =
  'If the tool returns outcome "pending", neither the exit status nor the pattern was observed. ' +
  "To continue waiting, call again with the same paths and pattern, using remainingSeconds as timeout_seconds " +
  "and copying logCursor unchanged to log_cursor if present; do not relaunch the command."

export const BACKGROUND_WAIT_INSTRUCTIONS =
  "Never monitor a background shell command with fixed sleeps or repeated polling commands. " +
  "Use the shell's background mode with fresh workspace paths for the log and atomic exit-status file, for example: " +
  "(cmd) > task.log 2>&1; printf '%s' $? > task.status.tmp && mv task.status.tmp task.status. " +
  "Then call wait_for_task with the absolute workspace paths of the status and log files, " +
  "to pause until the command exits, the pattern appears, or the bounded timeout lapses. " + WAIT_RESUME_INSTRUCTIONS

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
  "automatically rerun a command whose outcome you have not verified, and never blindly retry the wait. " +
  WAIT_RESUME_INSTRUCTIONS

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
const CURSOR_ANCHOR_BYTES = 64
const TAIL_BYTES = 4096
const MAX_WAIT_SECONDS = 600
// Both HTTP hops need headroom below the 300 s deadline observed by callers.
const MAX_WAIT_CALL_MS = 240_000
export const BACKGROUND_WAIT_TRANSPORT_TIMEOUT_MS = (MAX_WAIT_SECONDS + 60) * 1000

const LogCursor = z.union([z.literal("start"), z.object({
  file: z.string().regex(/^\d+:\d+$/).max(41),
  offset: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  anchor: z.string().regex(/^[a-f0-9]{64}$/),
})])
type LogCursor = z.infer<typeof LogCursor>

const WaitInput = {
  status_file: z.string().min(1).optional()
    .describe("Absolute path inside the workspace or workspace-root-relative path of the atomic exit-status file."),
  log_file: z.string().min(1).optional()
    .describe("Absolute path inside the workspace or workspace-root-relative path of the log for the pattern and tail."),
  pattern: z.string().min(1).max(512).optional()
    .describe("Literal text (not a regular expression) that ends the wait when found. Starts in the latest 256 KiB, then watches new output."),
  log_cursor: LogCursor.optional()
    .describe("For a pending pattern wait, copy logCursor from the preceding result without changes."),
  timeout_seconds: z.number().int().min(1).max(MAX_WAIT_SECONDS).default(120)
    .describe(`Total time to wait, up to ${MAX_WAIT_SECONDS} seconds. Longer waits may return pending with remainingSeconds. On timeout the task keeps running.`),
}

function failure(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] }
}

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

function logAnchor(bytes: Buffer) {
  return createHash("sha256").update(bytes.subarray(-CURSOR_ANCHOR_BYTES)).digest("hex")
}

async function scanLog(
  workspace: string, path: string, pattern: Buffer, cursor: LogCursor | undefined, deadline: number, signal: AbortSignal,
): Promise<{ found: boolean; cursor: LogCursor }> {
  const log = await openAttachment(workspace, path).catch(error => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  })
  if (!log) return { found: false, cursor: "start" }
  const { handle, size } = log
  try {
    const { dev, ino } = await handle.stat({ bigint: true })
    const file = `${dev}:${ino}`
    let offset = cursor === undefined ? Math.max(0, size - SCAN_BYTES) : 0
    let next: LogCursor = "start"
    if (cursor && cursor !== "start" && cursor.file === file && cursor.offset <= size) {
      const length = Math.min(cursor.offset, CURSOR_ANCHOR_BYTES)
      const bytes = Buffer.alloc(length)
      const { bytesRead } = await handle.read(bytes, 0, length, cursor.offset - length)
      // The same inode can be truncated and regrow beyond the saved offset.
      if (bytesRead === length && logAnchor(bytes) === cursor.anchor) {
        offset = cursor.offset
        next = cursor
      }
    }

    const overlapBytes = Math.max(pattern.length - 1, CURSOR_ANCHOR_BYTES - 1)
    if (offset === size) return { found: false, cursor: next }
    const buffer = Buffer.allocUnsafe(Math.min(size, SCAN_BYTES))
    while (offset < size) {
      signal.throwIfAborted()
      const start = next === "start" ? offset : Math.max(0, offset - overlapBytes)
      const length = Math.min(buffer.length, size - start)
      const { bytesRead } = await handle.read(buffer, 0, length, start)
      if (start + bytesRead <= offset) return { found: false, cursor: "start" }
      const chunk = buffer.subarray(0, bytesRead)
      if (chunk.includes(pattern)) return { found: true, cursor: next }
      offset = start + bytesRead
      next = { file, offset, anchor: logAnchor(chunk) }
      if (performance.now() >= deadline) break
    }
    return { found: false, cursor: next }
  } finally { await handle.close() }
}

function waitMcp(workspace: string, signal: AbortSignal, callBudgetMs: number) {
  const server = new McpServer({ name: "wait", version: "1.0.0" })
  server.registerTool("wait_for_task", {
    description: "Wait for a background shell command instead of fixed sleeps. Watches a workspace log and the " +
      "atomic exit-status file its wrapper writes, for example: (cmd) > task.log 2>&1; " +
      "printf '%s' $? > task.status.tmp && mv task.status.tmp task.status. Pass absolute workspace paths. " +
      "Returns when the status file appears, " +
      "a literal pattern shows up in the log, or the bounded timeout lapses. Regular files only. " +
      waitFileLocation(workspace) + " " + WAIT_RESUME_INSTRUCTIONS,
    inputSchema: WaitInput,
    // Approval routers (Codex MCP Auto mode) treat an absent hint as writable
    // and hold the call for review, which defeats an unattended wait. The tool
    // only reads bounded, workspace-validated files, so the hint is truthful.
    annotations: { readOnlyHint: true },
  }, async ({ status_file, log_file, pattern, log_cursor, timeout_seconds }, extra) => {
    const active = AbortSignal.any([signal, extra.signal])
    if (pattern && !log_file) return failure("Provide log_file with pattern.")
    if (!status_file && !(log_file && pattern)) return failure("Provide status_file, or log_file with pattern.")
    const started = performance.now()
    const deadline = started + timeout_seconds * 1000
    const callDeadline = Math.min(deadline, started + callBudgetMs)
    const patternBytes = pattern ? Buffer.from(pattern) : undefined
    let logCursor = log_cursor
    const finish = async (outcome: Record<string, unknown>) => {
      const logTail = log_file ? await readWatched(workspace, log_file, TAIL_BYTES) : undefined
      active.throwIfAborted()
      const text = JSON.stringify({ ...outcome, waitedMs: Math.floor(performance.now() - started), ...(logTail !== undefined && { logTail }) })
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
        if (log_file && patternBytes) {
          const scan = await scanLog(workspace, log_file, patternBytes, logCursor, callDeadline, active)
          if (scan.found) return await finish({ outcome: "pattern_found", pattern })
          logCursor = scan.cursor
        }
        const now = performance.now()
        const remaining = callDeadline - now
        if (remaining <= 0) {
          return await finish(now >= deadline
            ? { outcome: "timeout" }
            : { outcome: "pending", remainingSeconds: Math.ceil((deadline - now) / 1000), ...(logCursor && { logCursor }) })
        }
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

export function registerBackgroundWait(app: FastifyInstance, workspace: string, { callBudgetMs = MAX_WAIT_CALL_MS } = {}) {
  const mcp = registerTurnMcp(app, "/background-wait/mcp")
  return {
    begin(abort: AbortSignal) {
      return mcp.begin(abort, signal => waitMcp(workspace, signal, callBudgetMs))
    },
    end: mcp.end,
  }
}

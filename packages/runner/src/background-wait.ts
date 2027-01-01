import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { relative, resolve, sep } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import type { FastifyInstance } from "fastify"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import { AttachmentError, openAttachment, privateName } from "./attachments.js"
import { failedTool, type WaitErrorClass } from "./tool-errors.js"
import { registerTurnMcp } from "./turn-mcp.js"

const WAIT_SCOPE_INSTRUCTIONS =
  "Background shell jobs and wait_for_task are turn-local, not durable across turn end or sandbox restart. " +
  "Use schedule_task or a matching watch when monitoring must outlive the turn. For external review bots, use schedule_task."

const WAIT_RESUME_INSTRUCTIONS =
  'If the tool returns outcome "pending", neither the exit status nor the pattern was observed. ' +
  "To continue waiting, call again with the same paths and pattern, using remainingSeconds as timeout_seconds " +
  "and copying watch_id from the result. The same watch keeps running until its original deadline; do not relaunch the command."

export const BACKGROUND_WAIT_INSTRUCTIONS =
  "Never monitor a background shell command with fixed sleeps or repeated polling commands. " +
  "Use the shell's background mode with fresh workspace paths for the log and atomic exit-status file, for example: " +
  "(cmd) > task.log 2>&1; printf '%s' $? > task.status.tmp && mv task.status.tmp task.status. " +
  "Then call wait_for_task with the absolute workspace paths of the status and log files, " +
  "to pause until the command exits, the pattern appears, or the bounded timeout lapses. " +
  WAIT_RESUME_INSTRUCTIONS + " " + WAIT_SCOPE_INSTRUCTIONS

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
  WAIT_RESUME_INSTRUCTIONS + " " + WAIT_SCOPE_INSTRUCTIONS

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
// Both HTTP hops need headroom below the 300 s deadline observed by callers.
const MAX_WAIT_CALL_MS = 240_000
const WATCH_GRACE_MS = 30_000
const MAX_WATCHES = 32
// Adapters acknowledge a steer when they queue it. Give the harness time to read
// it before the tool result, or its next request would leave the message out.
const STEER_SETTLE_MS = 250
export const BACKGROUND_WAIT_TRANSPORT_TIMEOUT_MS = (MAX_WAIT_SECONDS + 60) * 1000

const WaitInput = {
  status_file: z.string().min(1).optional()
    .describe("Absolute path inside the workspace or workspace-root-relative path of the atomic exit-status file."),
  log_file: z.string().min(1).optional()
    .describe("Absolute path inside the workspace or workspace-root-relative path of the log for the pattern and tail."),
  pattern: z.string().min(1).max(512).optional()
    .describe("Literal text (not a regular expression) that ends the wait when found in the most recent 256 KiB of the log."),
  watch_id: z.string().min(1).max(128).optional()
    .describe("Resume a pending watch. If it expired or was lost, the same paths and pattern start a fresh wait."),
  timeout_seconds: z.number().int().min(1).max(MAX_WAIT_SECONDS).default(120)
    .describe(`Total time to wait, up to ${MAX_WAIT_SECONDS} seconds. Longer waits may return pending with remainingSeconds. On timeout the task keeps running.`),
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

type WatchedFile = "status_file" | "log_file"

// Each refusal: the rule name recorded in telemetry and the opening of the sentence the agent reads.
const rejections: Record<string, readonly [rule: string, says: string]> = {
  INVALID_PATH: ["invalid_path", "the path contains '..', a backslash or a control character."],
  OUTSIDE_WORKSPACE: ["outside_workspace", "the path is outside the workspace"],
  PRIVATE_NAME: ["private_name", "the path part "],
  ELOOP: ["linked", "the path is or passes through a symlink, or the file is hard-linked."],
  EISDIR: ["not_regular_file", "the path is a directory or special file, not a regular file."],
  EACCES: ["unreadable", "the file is not readable."],
  EPERM: ["unreadable", "the file is not readable."],
}
const openFailed = ["open_failed", "the file could not be opened."] as const

// Names the refused argument and the rule it broke, so one corrected call can
// follow. Only the path part that matched a naming rule is echoed back.
class WatchFileRejected extends Error {
  constructor(workspace: string, argument: WatchedFile, path: string, error: unknown) {
    const code = error instanceof AttachmentError ? error.code : undefined
    const part = code === "PRIVATE_NAME"
      ? relative(workspace, resolve(workspace, path)).split(sep).find(name => privateName.test(name)) : undefined
    const [, says] = (code !== undefined && Object.hasOwn(rejections, code) && rejections[code]) || openFailed
    super(`Rejected ${argument}: ${says}` + (
      code === "OUTSIDE_WORKSPACE" ? ` (${workspace}).`
      : code === "PRIVATE_NAME" ? `${JSON.stringify(part ?? "")} is not allowed. No part of the path may start with a dot, ` +
        "be node_modules, contain \"credentials\" or \"secret\", or end in .pem, .key or .p12."
      : ""))
  }
}

// The refused argument and rule from a wait_for_task error, for telemetry. Never the path.
export function watchRejectionRule(text: string) {
  const match = /Rejected (status_file|log_file): ([^\n]*)/.exec(text)
  const rule = match && [...Object.values(rejections), openFailed].find(([, says]) => match[2].startsWith(says))?.[0]
  return rule ? `${match[1]}: ${rule}` : undefined
}

// A file that does not exist yet is the normal "still running" case. Any other
// refusal (traversal, links, hidden or non-regular files) ends the wait.
async function readWatched(workspace: string, argument: WatchedFile, path: string, maxBytes: number) {
  try {
    return await readEnd(workspace, path, maxBytes)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw new WatchFileRejected(workspace, argument, path, error)
  }
}

type WatchOutcome = { outcome: "exited"; exitCode: number | null }
  | { outcome: "pattern_found"; pattern: string }
  | { outcome: "timeout" }

type WatchResult = (WatchOutcome & { waitedMs: number; logTail?: string }) | { error: string; errorClass: WaitErrorClass }

type Watch = {
  started: number
  deadline: number
  logFile?: string
  done: EventTarget
  exposed: boolean
  result?: WatchResult
}

const WAIT_ENDED = "The wait ended with the turn. The background task may still be running."

async function watchTask(
  workspace: string, signal: AbortSignal, deadline: number, onWait: () => void,
  statusFile?: string, logFile?: string, pattern?: string,
): Promise<WatchOutcome> {
  let waiting = false
  // A log watched only for its tail is otherwise first opened when the wait ends.
  if (logFile && !pattern) await readWatched(workspace, "log_file", logFile, 0)
  while (true) {
    signal.throwIfAborted()
    if (statusFile) {
      const status = await readWatched(workspace, "status_file", statusFile, STATUS_BYTES)
      if (status !== undefined) {
        const exitCode = /^-?\d{1,6}$/.test(status.trim()) ? Number(status.trim()) : null
        return { outcome: "exited", exitCode }
      }
    }
    if (logFile && pattern && (await readWatched(workspace, "log_file", logFile, SCAN_BYTES))?.includes(pattern)) {
      return { outcome: "pattern_found", pattern }
    }
    const remaining = deadline - performance.now()
    if (remaining <= 0) return { outcome: "timeout" }
    signal.throwIfAborted()
    if (!waiting) {
      waiting = true
      onWait()
    }
    await delay(Math.min(POLL_MS, remaining), undefined, { signal, ref: false })
  }
}

const STEERED = "A new user message arrived. Respond to it first. The background task is still running, " +
  "so resume this wait afterwards only if it is still needed."

// Harnesses deliver a steer when a tool call returns, so a wait must return for
// the message to be seen. One that lands between waits ends the next wait.
class Steers {
  private current = new AbortController()
  private settling?: NodeJS.Timeout
  get signal() { return this.current.signal }
  // Messages sent close together share one release, once the last has settled.
  arrived() {
    clearTimeout(this.settling)
    this.settling = setTimeout(() => this.current.abort(), STEER_SETTLE_MS).unref()
  }
  delivered(signal: AbortSignal) {
    if (signal.aborted && signal === this.signal) this.current = new AbortController()
  }
}

function waitResult(result: Record<string, unknown>, restarted: boolean) {
  const text = JSON.stringify({ ...result, ...(restarted && { watchRestarted: true }) })
  return { content: [{ type: "text" as const, text }] }
}

function watchSession(workspace: string, signal: AbortSignal, callBudgetMs: number, watchGraceMs: number, onWait: () => void, steers: Steers) {
  const invalidFiles = (error: unknown) => "Watch regular, non-hidden files inside the workspace. " +
    (error instanceof WatchFileRejected ? error.message + " " : "") + waitFileLocation(workspace) +
    " If the task is already running with files elsewhere, monitor it using the launching shell tool; do not relaunch it."
  const watches = new Map<string, Watch>()
  const expiry = new Map<string, ReturnType<typeof setTimeout>>()
  function removeWatch(id: string) {
    clearTimeout(expiry.get(id))
    expiry.delete(id)
    watches.delete(id)
  }

  signal.addEventListener("abort", () => {
    watches.clear()
    for (const timer of expiry.values()) clearTimeout(timer)
    expiry.clear()
  }, { once: true })

  return waitForTask

  async function waitForTask(
    { status_file, log_file, pattern, timeout_seconds, watch_id }: z.infer<z.ZodObject<typeof WaitInput>>,
    requestSignal: AbortSignal,
  ) {
    const active = AbortSignal.any([signal, requestSignal])
    const steered = steers.signal
    const pause = AbortSignal.any([AbortSignal.timeout(callBudgetMs), steered])
    let id = watch_id
    let watch = id === undefined ? undefined : watches.get(id)
    const restarted = watch_id !== undefined && !watch
    let cancel: AbortController | undefined
    if (!watch) {
      const prefix = restarted ? "Watch not found. " : ""
      if (pattern && !log_file) return failedTool("wait.invalid_watch_input", prefix + "Provide log_file with pattern.")
      if (!status_file && !(log_file && pattern)) {
        return failedTool("wait.invalid_watch_input", prefix + "Provide status_file, or log_file with pattern.")
      }
      if (watches.size >= MAX_WATCHES) return failedTool("wait.watch_capacity", prefix + "Too many task watches in this turn.")
      if (active.aborted) return failedTool("wait.watch_cancelled", WAIT_ENDED)
      const started = performance.now()
      const task: Watch = {
        started, deadline: started + timeout_seconds * 1000, logFile: log_file, done: new EventTarget(), exposed: false,
      }
      cancel = new AbortController()
      const watching = AbortSignal.any([signal, cancel.signal])
      const taskId = randomBytes(16).toString("hex")
      watch = task
      id = taskId
      watches.set(taskId, task)
      const timer = setTimeout(() => removeWatch(taskId), timeout_seconds * 1000 + watchGraceMs)
      expiry.set(taskId, timer.unref())
      void watchTask(workspace, watching, task.deadline, onWait, status_file, log_file, pattern).then(async outcome => {
        const logTail = log_file ? await readWatched(workspace, "log_file", log_file, TAIL_BYTES) : undefined
        watching.throwIfAborted()
        task.result = { ...outcome, waitedMs: Math.floor(performance.now() - started), ...(logTail !== undefined && { logTail }) }
      }).catch(error => {
        task.result = signal.aborted
          ? { errorClass: "wait.watch_cancelled", error: WAIT_ENDED }
          : { errorClass: "wait.watch_file_rejected", error: invalidFiles(error) }
      }).finally(() => task.done.dispatchEvent(new Event("done")))
    }

    try {
      if (!watch.result) {
        await once(watch.done, "done", { signal: AbortSignal.any([active, pause]) }).catch(error => {
          if (!pause.aborted || active.aborted) throw error
        })
      }
      active.throwIfAborted()
      if (!watch.result) {
        const logTail = watch.logFile ? await readWatched(workspace, "log_file", watch.logFile, TAIL_BYTES) : undefined
        active.throwIfAborted()
        if (!watch.result) {
          const now = performance.now()
          watch.exposed = true
          return waitResult({
            outcome: "pending", watch_id: id, remainingSeconds: Math.max(1, Math.ceil((watch.deadline - now) / 1000)),
            waitedMs: Math.floor(now - watch.started), ...(logTail !== undefined && { logTail }),
            ...(steered.aborted && { interrupted: STEERED }),
          }, restarted)
        }
      }
      if (id !== undefined) removeWatch(id)
      if ("error" in watch.result) {
        return failedTool(watch.result.errorClass, (restarted ? "Watch not found; started a fresh watch. " : "") + watch.result.error)
      }
      return waitResult(watch.result, restarted)
    } catch (error) {
      return active.aborted ? failedTool("wait.watch_cancelled", WAIT_ENDED) : failedTool("wait.watch_file_rejected", invalidFiles(error))
    } finally {
      steers.delivered(steered)
      if (cancel && !watch.exposed && id !== undefined) {
        cancel.abort()
        removeWatch(id)
      }
    }
  }
}

function waitMcp(workspace: string, waitForTask: ReturnType<typeof watchSession>) {
  const server = new McpServer({ name: "wait", version: "1.0.0" })
  server.registerTool("wait_for_task", {
    description: "Wait for a background shell command instead of fixed sleeps. Watches a workspace log and the " +
      "atomic exit-status file its wrapper writes, for example: (cmd) > task.log 2>&1; " +
      "printf '%s' $? > task.status.tmp && mv task.status.tmp task.status. Pass absolute workspace paths. " +
      "Returns when the status file appears, " +
      "a literal pattern shows up in the log, or the bounded timeout lapses. Regular files only. " +
      waitFileLocation(workspace) + " " + WAIT_RESUME_INSTRUCTIONS + " " + WAIT_SCOPE_INSTRUCTIONS,
    inputSchema: WaitInput,
    // Approval routers (Codex MCP Auto mode) treat an absent hint as writable
    // and hold the call for review, which defeats an unattended wait. The tool
    // only reads bounded, workspace-validated files, so the hint is truthful.
    annotations: { readOnlyHint: true },
  }, (args, extra) => waitForTask(args, extra.signal))
  return server
}

export function registerBackgroundWait(
  app: FastifyInstance, workspace: string, { callBudgetMs = MAX_WAIT_CALL_MS, watchGraceMs = WATCH_GRACE_MS } = {},
) {
  const mcp = registerTurnMcp(app, "/background-wait/mcp")
  let steers: Steers | undefined
  return {
    begin(abort: AbortSignal, onWait: () => void = () => {}) {
      let waitForTask: ReturnType<typeof watchSession> | undefined
      const current = steers = new Steers()
      return mcp.begin(abort, signal => {
        waitForTask ??= watchSession(workspace, signal, callBudgetMs, watchGraceMs, onWait, current)
        return waitMcp(workspace, waitForTask)
      })
    },
    /** Ends the turn's waits early so the harness can take in a message the user just sent. */
    steered: () => steers?.arrived(),
    end: mcp.end,
  }
}

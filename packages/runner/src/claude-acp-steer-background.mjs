/**
 * Mid-command steering for the patched Claude Code ACP adapter.
 *
 * Claude Code folds a steered message (`SDKUserMessage` priority `next`) into
 * the running turn only at a tool boundary. A blocking foreground command —
 * a Bash tool call the model chose to wait for — keeps that boundary away
 * until the command completes, so a steer sent during `sleep 600` would reach
 * the model after ten minutes. The CLI's `background_tasks` control request
 * (the SDK's `query.backgroundTasks()`, Ctrl+B semantics) creates the
 * boundary at once without interrupting anything: each blocking tool call
 * returns immediately with a "manually backgrounded" tool_result, the command
 * itself keeps running under its own process, the queued steer folds in at
 * that boundary, and the command's real outcome arrives later as a task
 * notification that wakes the model for a follow-up.
 *
 * Hosts opt in per steer with `_meta.steering.foregroundTasks: "background"`
 * on `_session/steering`; without it the adapter's stock behavior stands.
 *
 * Backgrounding is asked for twice, because the CLI registers a task only
 * once the command's process has started (typically a second or two after
 * the tool_use streams, longer under sandbox setup):
 * - {@link armSteerBackgrounding}, from `steer()` right after the injected
 *   message is pushed, backgrounds every foreground task already registered;
 * - {@link backgroundSteerBlockedTask}, from the consumer's `task_started`
 *   case, catches a foreground task whose registration lost that race.
 * The second hook disarms itself through `Turn.steeredEchoes`: once the
 * steer's echo (or a result naming it) consumed the pending uuid, the set is
 * empty and later tasks — the steered work's own commands — run foreground
 * as usual.
 *
 * A promoted command must still land its REAL outcome in the client's turn,
 * not just the synthetic "backgrounded" result:
 * - {@link steerHoldsTurnOpen} extends the adapter's subagent deferral gate
 *   (`turnAwaitingSubagents`) so the turn settles only once the promoted
 *   task ended — the deliberate, host-opted exception to the shells-never-
 *   defer contract: the turn would have blocked on this very command in the
 *   foreground for exactly as long. While held, the adapter's existing
 *   foreground-terminal follower keeps streaming the command's output into
 *   the original tool call, and the CLI's task-notification follow-up cycle
 *   lands in the same turn.
 * - {@link markSteerPromotedToolCall} stamps the synthetic result's
 *   tool_call_update with `_meta.moyaiSteerBackgrounded`, so the host can
 *   keep the tool call open instead of finalizing it on a result that is
 *   not the command's outcome.
 * - {@link steerPromotedExitUpdate} closes that tool call when the task's
 *   notification arrives, with the command's actual exit code parsed from
 *   the CLI's own summary ("... completed|failed with exit code N") and the
 *   command's complete output read back from the task's output file (the
 *   adapter's foreground output poll stops at the synthetic result, so what
 *   the command printed after the promotion is not streamed).
 */

import { open } from "node:fs/promises"

/**
 * @typedef {{settled: boolean, steeredEchoes?: Set<string>,
 *   moyaiBackgroundsForegroundTasks?: boolean,
 *   moyaiSteerPromoted?: Map<string, {toolUseId?: string, confirmed?: boolean}>}} SteerableTurn
 * @typedef {{parentToolUseId?: string, isSubagent?: boolean, backgrounded?: boolean,
 *   endedPerLevel?: boolean}} LiveTaskRecord
 * @typedef {{turnQueue?: readonly SteerableTurn[],
 *   liveBackgroundTasks?: Map<string, LiveTaskRecord>,
 *   query?: {backgroundTasks?(toolUseId?: string): Promise<boolean>}}} SteerableSession
 * @typedef {{error(message: string): void}} Logger
 * @typedef {{sessionId: string, update: Record<string, unknown> & {_meta?: Record<string, unknown>}}} SessionNotification
 */

/** The `_meta` key that marks a synthetic "backgrounded" result of a
 *  steer-promoted command, and the final update that closes it. */
export const STEER_BACKGROUNDED_META = "moyaiSteerBackgrounded"

/**
 * Whether a `_session/steering` request opted into backgrounding the turn's
 * blocking foreground tasks.
 *
 * @param {{_meta?: unknown}|null|undefined} params
 */
function steerBackgroundsForegroundTasks(params) {
  const meta = params?._meta
  const steering = meta !== null && typeof meta === "object" && "steering" in meta ? meta.steering : undefined
  return steering !== null && typeof steering === "object" &&
    "foregroundTasks" in steering && steering.foregroundTasks === "background"
}

/**
 * Send `background_tasks` without ever failing the caller: a CLI that
 * disables background tasks (`CLAUDE_CODE_DISABLE_BACKGROUND_TASKS`) refuses
 * the request, and the steer must still stand — it is then delivered at the
 * next natural tool boundary, the adapter's stock behavior.
 *
 * @param {SteerableSession} session
 * @param {string|undefined} toolUseId
 * @param {Logger} logger
 */
function backgroundForegroundTasks(session, toolUseId, logger) {
  const backgroundTasks = session.query?.backgroundTasks
  if (typeof backgroundTasks !== "function") return
  Promise.resolve(backgroundTasks.call(session.query, toolUseId)).catch(error => {
    logger.error(`Steer left the running foreground task alone: ${error}`)
  })
}

/** The turn whose steer promoted the task `taskId`, if any.
 * @param {SteerableSession} session
 * @param {string} taskId
 */
function promotingTurn(session, taskId) {
  return (session.turnQueue ?? []).find(turn => turn.moyaiSteerPromoted?.has(taskId))
}

/**
 * From `steer()`, after the injected message is pushed onto the SDK input:
 * mark the turn so late task registrations are caught too, record the live
 * foreground shell tasks the promotion is about to displace, and background
 * what is already registered.
 *
 * @param {SteerableSession} session
 * @param {SteerableTurn} turn
 * @param {{_meta?: unknown}|null|undefined} params the `_session/steering` request
 * @param {Logger} logger
 */
export function armSteerBackgrounding(session, turn, params, logger) {
  if (!steerBackgroundsForegroundTasks(params)) return
  turn.moyaiBackgroundsForegroundTasks = true
  const promoted = (turn.moyaiSteerPromoted ??= new Map())
  for (const [taskId, task] of session.liveBackgroundTasks ?? []) {
    // Foreground subagents are already covered by the adapter's own
    // deferral gate (`Turn.spawnedTaskIds`); record only the shells.
    if (!task.backgrounded && !task.isSubagent && !promoted.has(taskId)) {
      promoted.set(taskId, { toolUseId: task.parentToolUseId })
    }
  }
  backgroundForegroundTasks(session, undefined, logger)
}

/**
 * From the consumer's `task_started` case: a foreground task that registered
 * while an armed steer still waits for its fold is the blocking work that
 * steer meant to step past — background it by its tool_use. Backgrounded and
 * nested tasks are not blocking the turn; after the fold (`steeredEchoes`
 * empty) new tasks belong to the steered work and stay foreground.
 *
 * @param {SteerableSession} session
 * @param {{task_id?: string, tool_use_id?: string, is_backgrounded?: boolean,
 *   parent_task_id?: string, subagent_type?: string}} message
 * @param {Logger} logger
 */
export function backgroundSteerBlockedTask(session, message, logger) {
  if (message.is_backgrounded || message.parent_task_id !== undefined) return
  const turn = (session.turnQueue ?? []).find(t => !t.settled &&
    t.moyaiBackgroundsForegroundTasks === true && (t.steeredEchoes?.size ?? 0) > 0)
  if (!turn) return
  if (typeof message.task_id === "string" && message.subagent_type === undefined) {
    const promoted = (turn.moyaiSteerPromoted ??= new Map())
    if (!promoted.has(message.task_id)) promoted.set(message.task_id, { toolUseId: message.tool_use_id })
  }
  backgroundForegroundTasks(session, message.tool_use_id, logger)
}

/**
 * Whether `turn` must stay open for a command its steer promoted: the task
 * is still live, so its output, its follow-up cycle, and its real exit are
 * still to land in this turn. Mirrors `turnAwaitingSubagents` liveness
 * (registry membership, `endedPerLevel` records do not hold). A task whose
 * promotion never confirmed (the command won the race and finished in the
 * foreground) settles through its ordinary result and leaves the registry,
 * releasing the hold the same way.
 *
 * @param {SteerableSession} session
 * @param {SteerableTurn|undefined|null} turn
 */
export function steerHoldsTurnOpen(session, turn) {
  if (!turn?.moyaiSteerPromoted?.size || turn.settled) return false
  for (const taskId of turn.moyaiSteerPromoted.keys()) {
    const record = session.liveBackgroundTasks?.get(taskId)
    if (record && !record.endedPerLevel) return true
  }
  return false
}

/**
 * Stamps the tool_call_update that carries a steer-promoted command's
 * synthetic "manually backgrounded" result with
 * `_meta.moyaiSteerBackgrounded: true`, so the host keeps the tool call open
 * — the command still runs, and the update that closes it comes from
 * {@link steerPromotedExitUpdate}. Only a confirmed promotion is stamped
 * (the task's `is_backgrounded` flip precedes the synthetic result); a
 * command that finished in the foreground keeps its ordinary result.
 *
 * @template {SessionNotification} T
 * @param {SteerableSession} session
 * @param {T} notification
 * @returns {T}
 */
export function markSteerPromotedToolCall(session, notification) {
  const update = notification.update
  if (update.sessionUpdate !== "tool_call_update" || typeof update.toolCallId !== "string") return notification
  for (const [taskId, record] of session.liveBackgroundTasks ?? []) {
    if (record.backgrounded !== true) continue
    const turn = promotingTurn(session, taskId)
    const entry = turn?.moyaiSteerPromoted?.get(taskId)
    if (!entry || entry.toolUseId !== update.toolCallId) continue
    entry.confirmed = true
    return {
      ...notification,
      update: { ...update, _meta: { ...update._meta, [STEER_BACKGROUNDED_META]: true } },
    }
  }
  return notification
}

/** The command's exit code as the CLI's own task summary reports it
 *  ("Background command … completed|failed with exit code N"), or 0 for a
 *  completed task whose summary omits it, or null when unknown.
 *
 * @param {{status?: unknown, summary?: unknown}} notification
 */
function notifiedExitCode(notification) {
  const summary = typeof notification.summary === "string" ? notification.summary : ""
  const match = /exit code (\d+)/.exec(summary)
  if (match) return Number(match[1])
  return notification.status === "completed" ? 0 : null
}

/** At most this much of the end of the command's output file is sent with
 *  the closing update, like Claude Code's own `get_task_output`. */
const OUTPUT_TAIL_BYTES = 8192

/** The end of the command's output file — the complete output, as the CLI
 *  wrote it (including its own "[exited with code N]" trailer) — or
 *  undefined when it cannot be read.
 *
 * @param {unknown} path
 */
async function outputFileTail(path) {
  if (typeof path !== "string" || path.length === 0) return undefined
  let file
  try {
    file = await open(path)
    const { size } = await file.stat()
    const length = Math.min(size, OUTPUT_TAIL_BYTES)
    const { buffer } = await file.read(Buffer.alloc(length), 0, length, size - length)
    return buffer.toString("utf8")
  } catch {
    return undefined
  } finally {
    await file?.close().catch(() => {})
  }
}

/**
 * From the consumer's `task_notification` case: the update that closes a
 * steer-promoted command's tool call with its ACTUAL outcome — status
 * completed/failed, the real exit code, and the command's complete output as
 * a terminal snapshot — in place of the synthetic result the host was told
 * to keep open. Returns null for every other task.
 *
 * @param {SteerableSession} session
 * @param {string} sessionId
 * @param {{task_id?: unknown, status?: unknown, summary?: unknown, output_file?: unknown}} message
 * @returns {Promise<SessionNotification|null>}
 */
export async function steerPromotedExitUpdate(session, sessionId, message) {
  if (typeof message.task_id !== "string") return null
  const entry = promotingTurn(session, message.task_id)?.moyaiSteerPromoted?.get(message.task_id)
  if (!entry?.confirmed || typeof entry.toolUseId !== "string") return null
  entry.confirmed = false // one close per promotion: repeated notifications add nothing
  const exitCode = notifiedExitCode(message)
  const output = await outputFileTail(message.output_file)
  return {
    sessionId,
    update: {
      sessionUpdate: "tool_call_update",
      toolCallId: entry.toolUseId,
      status: message.status === "completed" ? "completed" : "failed",
      _meta: {
        [STEER_BACKGROUNDED_META]: true,
        ...(output !== undefined && { terminal_output: { terminal_id: entry.toolUseId, data: output } }),
        terminal_exit: { terminal_id: entry.toolUseId, exit_code: exitCode, signal: null },
      },
    },
  }
}

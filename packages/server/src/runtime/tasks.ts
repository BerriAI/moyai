import { createHash, randomUUID } from "node:crypto"
import type { Automation, Bot, Mention, Run, Session } from "@moyai/shared"
import type { Store } from "../db/store.js"
import type { ChatSurfaceId } from "../agentchat/types.js"
import { BotPolicy } from "./bot-policy.js"

export interface TaskRequest {
  uploads?: string[]
  userId: string
  teamId?: string | null
  parentSessionId?: string
  parentRunId?: string
  bot?: Bot
  automation?: Automation
  webhookDelivery?: { key: string; result?: "duplicate" | "skipped" | "started" }
  automationAttempt?: number
  prompt: string
  userAuthored?: boolean
  initiator?: { source: "web" | "github" | "linear" | "jira" | ChatSurfaceId; userId: string }
  operationKey?: string
  scheduled?: boolean
  child?: Pick<Session, "title" | "harnessId" | "blueprintId" | "modelId">
  prepared?: Session
  reasoningEffort?: Session["reasoningEffort"]
  modelId?: string
  background?: boolean
  /** The owner delegated from a private web session. */
  delegateMcp?: boolean
  /**
   * The bot's owner delegated this task from a turn they started themselves
   * (delegate_to_bot). Records the owner as a "delegation" initiator so
   * owner-checked grants such as the Moyai GitHub App identity can attach.
   * Issue, A2A and other background tasks must never set this.
   */
  ownerDelegated?: boolean
  mentions?: Mention[]
  loginRevision?: string
  /**
   * A verified, linked person asked for this task themselves on a connected
   * surface, so the turn runs with their own interactive authority (their
   * connected tools), like a web turn. Honored only for a plain task: no bot,
   * no automation, no parent session, and an initiator who is the task's user.
   */
  interactive?: boolean
  /** Persist surface delivery state in the same transaction as the admitted task turn. */
  onQueued?(store: Store, sessionId: string, runId: string): Promise<void>
}

// Prepared tasks run under their server-generated task key. The first
// message's client key still identifies a retry, including during live steering.
export async function firstTaskMessageKey(store: Store, run: Run) {
  const origin = (await store.turnStart(run.sessionId, run.id))?.taskOrigin as { firstMessageKey?: string } | undefined
  return origin?.firstMessageKey
}

export const wakePrefix = "session-wake:"
export const taskFollowupPrefix = "delegation-result:"
/** Automatic turns that can keep the owner's access: a timer the owner set, or the result of a child their turn started. */
export const ownerFollowupKey = (operationKey: string) => operationKey.startsWith(wakePrefix) || operationKey.startsWith(taskFollowupPrefix)

export function taskError(statusCode: number, message: string) {
  return Object.assign(new Error(message), { statusCode })
}

export function chatSettings(bot: Bot) {
  return { title: bot.name, botId: bot.id, harnessId: bot.harnessId, blueprintId: bot.blueprintId, modelId: bot.modelId, isBotChat: true }
}

export function sameChildSettings(session: Session, settings: NonNullable<TaskRequest["child"]>) {
  return session.title === settings.title && session.harnessId === settings.harnessId &&
    session.blueprintId === settings.blueprintId && session.modelId === settings.modelId
}

// The same scheduled occurrence or MCP request may be delivered to another replica.
// Scope its key to the initiating user and conversation, never to an adapter process.
export function botChildKey(parentId: string, operationKey: string) {
  return createHash("sha256").update(JSON.stringify(["orch-create", parentId, operationKey])).digest("hex")
}

export function taskKey(input: TaskRequest) {
  if (input.child && input.operationKey && input.parentSessionId) return botChildKey(input.parentSessionId, input.operationKey)
  const scope = [input.userId, input.bot?.id, input.automation?.id, input.parentSessionId, input.parentRunId, input.operationKey ?? randomUUID()]
  return createHash("sha256").update(JSON.stringify(scope)).digest("hex")
}

export type TaskAdmission = "admitted" | "concurrency" | "rejected"

export async function admitTask(store: Store, input: TaskRequest): Promise<TaskAdmission> {
  const { bot, automation, parentSessionId, parentRunId } = input
  if (parentSessionId) {
    const parent = await store.getSession(parentSessionId, "update")
    if (!parent || parent.userId !== input.userId || parent.teamId !== (input.teamId ?? null)) throw taskError(404, "Parent session not found")
    // Only the live orchestration call may bind a result to a workspace thread.
    if (parent.botId && !parent.isBotChat && !parent.taskKey && !parentRunId) {
      throw taskError(403, "Delegation requires the originating turn.")
    }
    if (parent.botId && parent.botId !== bot?.id) {
      // Explicit delegation to a specialist is allowed from the owner's own
      // contexts: their chat, thread or automation, and task chains under
      // them. A shared bot or a foreign delegation cannot route private work.
      const policy = await BotPolicy.load(store, parent)
      if (!parentRunId || !policy?.canDelegateAcrossBots || !policy.bot.maxChildSessions) {
        throw taskError(409, "This session's bot cannot delegate to another bot.")
      }
    }
    if (parentRunId) {
      const run = await store.getRun(parentRunId)
      if (run?.sessionId !== parent.id || run.finishedAt ||
          run.operationKey.startsWith(taskFollowupPrefix)) {
        throw taskError(403, "The delegating turn has ended.")
      }
    }
  }
  if (automation) {
    const current = await store.getAutomation(automation.id)
    if (!current || current.ownerId !== input.userId || current.updatedAt !== automation.updatedAt) return "rejected"
    if (input.scheduled && (!current.enabled || current.triggerType !== "cron")) return "rejected"
    if (await store.countTasks({ automationId: current.id }) >= current.maxConcurrency) return "concurrency"
  }
  if (bot) {
    const current = await store.getBot(bot.id)
    if (current?.ownerId !== input.userId) throw taskError(404, "Bot not found")
    // Before the version check: pausing changes the bot, and a paused occurrence is a skip, not a failure.
    if (input.scheduled && current?.enabled && current.schedulePaused) return "rejected"
    if (!current?.enabled || current.updatedAt !== bot.updatedAt) throw taskError(409, "Bot settings changed. Reopen the bot and try again.")
    if (await store.countTasks({ botId: bot.id }) >= current.maxChildSessions) return "concurrency"
  }
  return "admitted"
}

// A bot or automation task reports its admitted turn. A plain child reports each turn its parent started.
export async function runReportsToParent(store: Pick<Store, "turnStart">, task: Session, run: Pick<Run, "id" | "operationKey">): Promise<boolean> {
  if (!task.parentSessionId || task.parentSessionId === task.id) return false
  if (task.taskKey) return task.taskKey === run.operationKey
  return !task.botId && !!(await store.turnStart(task.id, run.id))?.reportToParent
}

// Who asked for this turn. A result for a parent turn that was interrupted is dropped.
async function turnOrigin(store: Pick<Store, "turnStart" | "getRun">, task: Session, run: Pick<Run, "id">) {
  const start = await store.turnStart(task.id, run.id)
  const origin = (start?.taskOrigin ?? start?.reportToParent) as { parentRunId: string | null } | undefined
  const dropped = !!origin?.parentRunId && (await store.getRun(origin.parentRunId))?.status === "interrupted"
  return { start, origin, dropped }
}

// Whether the parent is waiting on this unfinished turn: its result will reach the parent and start its next turn.
export async function runWakesParent(store: Pick<Store, "turnStart" | "getRun">, task: Session, run: Pick<Run, "id" | "operationKey">): Promise<boolean> {
  if (!(await runReportsToParent(store, task, run))) return false
  const { origin, dropped } = await turnOrigin(store, task, run)
  return !!origin && !dropped
}

export async function reportTask(store: Store, task: Session, parent: Session, run: Run, status: Run["status"], text: string) {
  const { start, origin, dropped } = await turnOrigin(store, task, run)
  if (dropped) return
  // A parent waiting on a plain child also wakes when the child's turn is interrupted.
  const wakes = status === "completed" || status === "failed" || (status === "interrupted" && !!start?.reportToParent)
  const followup = origin && wakes
    ? {
        sessionId: parent.id, parentRunId: origin.parentRunId, operationKey: taskFollowupPrefix + run.id,
        // Set by orchestration only when the owner's own full-access turn started this child turn.
        ...((start?.reportToParent as { ownerTurn?: boolean } | undefined)?.ownerTurn === true && { authorized: true }),
      }
    : undefined
  return store.appendEvent(parent.id, null, "task_result", {
    taskId: task.id, title: task.title, status, text, ...(followup && { followup }),
    ...(task.automationId && { automationId: task.automationId }),
  })
}

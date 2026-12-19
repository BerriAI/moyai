import { createHash, randomUUID } from "node:crypto"
import type { Automation, Bot, Mention, Run, Session } from "@moyai/shared"
import type { Store } from "../db/store.js"
import { canUseBot } from "./bot-access.js"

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
  initiator?: { source: "web" | "slack"; userId: string }
  operationKey?: string
  scheduled?: boolean
  child?: Pick<Session, "title" | "harnessId" | "blueprintId" | "modelId">
  prepared?: Session
  modelId?: string
  background?: boolean
  /** The owner delegated from a private web session. */
  delegateMcp?: boolean
  mentions?: Mention[]
  loginRevision?: string
}

// A public session request can supply botId and parentSessionId. Only a
// server-created chat or task chain establishes private bot context.
// `ownerThread` marks the owner's own non-chat bot session (a managed-bot
// Slack thread or an owner-created bot session) and the task chain under it.
// It is not `personal`: callers must still check that the run principal is
// the bot owner before granting the owner's tools.
export async function botContext(store: Store, session: Session) {
  const id = session.botId
  if (!id) return
  const root = !session.isBotChat && !session.taskKey
  if (root && (session.parentSessionId || session.automationId)) return
  const bot = await store.getBot(id)
  if (!bot?.enabled || !await canUseBot(store, bot, session.userId, session.teamId)) return
  // Only the owner can open a non-chat session for a bot, in Slack or on the web.
  if (root) return bot.ownerId === session.userId ? { bot, personal: false, memory: false, ownerThread: true } : undefined
  let chain = session
  const seen = new Set<string>()
  while (!chain.isBotChat && chain.taskKey && chain.parentSessionId && !chain.automationId) {
    if (seen.has(chain.id)) return
    seen.add(chain.id)
    const parent = await store.getSession(chain.parentSessionId)
    if (!parent || !parent.botId || parent.userId !== session.userId || parent.teamId !== session.teamId) break
    if (parent.botId !== id) {
      const author = await store.getBot(parent.botId)
      if (!author?.enabled || author.ownerId !== session.userId) break
    }
    chain = parent
  }
  const privateChat = chain.isBotChat && !chain.automationId
  const owned = bot.ownerId === session.userId
  const ownerThread = owned && !chain.isBotChat && !chain.taskKey && !chain.automationId && !chain.parentSessionId
  return { bot, personal: privateChat && owned, memory: owned && (privateChat || !!chain.automationId), ownerThread }
}

// The bot owner is running this turn in their own bot thread or its tasks.
export function ownerBotTurn(context: Awaited<ReturnType<typeof botContext>>, principal: string | null | undefined) {
  return !!context && !!principal && context.bot.ownerId === principal && (context.personal || context.ownerThread)
}

// Prepared tasks run under their server-generated task key. The first
// message's client key still identifies a retry, including during live steering.
export async function firstTaskMessageKey(store: Store, run: Run) {
  const origin = (await store.turnStart(run.sessionId, run.id))?.taskOrigin as { firstMessageKey?: string } | undefined
  return origin?.firstMessageKey
}

export const wakePrefix = "session-wake:"
export const taskFollowupPrefix = "delegation-result:"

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
      // Explicit delegation to a specialist is allowed from an owner's
      // active chat. A shared bot or an automation cannot route private work.
      const context = await botContext(store, parent)
      if (!parentRunId || !context?.personal || !context.bot.maxChildSessions) {
        throw taskError(409, "Choose the bot for this chat.")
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
    if (!current?.enabled || current.updatedAt !== bot.updatedAt) throw taskError(409, "Bot settings changed. Reopen the bot and try again.")
    if (await store.countTasks({ botId: bot.id }) >= current.maxChildSessions) return "concurrency"
  }
  return "admitted"
}

export async function reportTask(store: Store, task: Session, parent: Session, run: Run, status: Run["status"], text: string) {
  const origin = (await store.turnStart(task.id, run.id))?.taskOrigin as { parentRunId: string | null } | undefined
  if (origin?.parentRunId && (await store.getRun(origin.parentRunId))?.status === "interrupted") return
  const followup = origin && (status === "completed" || status === "failed")
    ? { sessionId: parent.id, parentRunId: origin.parentRunId, operationKey: taskFollowupPrefix + run.id }
    : undefined
  return store.appendEvent(parent.id, null, "task_result", {
    taskId: task.id, title: task.title, status, text, ...(followup && { followup }),
    ...(task.automationId && { automationId: task.automationId }),
  })
}

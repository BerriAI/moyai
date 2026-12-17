import { createHash, randomUUID } from "node:crypto"
import type { Automation, Bot, Run, Session } from "@moyai/shared"
import type { Store } from "../db/store.js"

export interface TaskRequest {
  uploadIds?: string[]
  userId: string
  teamId?: string | null
  parentSessionId?: string
  parentRunId?: string
  bot?: Bot
  automation?: Automation
  prompt: string
  operationKey?: string
  scheduled?: boolean
}

export const taskFollowupPrefix = "delegation-result:"

export function taskError(statusCode: number, message: string) {
  return Object.assign(new Error(message), { statusCode })
}

export function chatSettings(bot: Bot) {
  return { title: bot.name, botId: bot.id, harnessId: bot.harnessId, blueprintId: bot.blueprintId, modelId: bot.modelId, isBotChat: true }
}

// The same scheduled occurrence or MCP request may be delivered to another replica.
// Scope its key to the initiating user and conversation, never to an adapter process.
export function taskKey(input: TaskRequest) {
  const scope = [input.userId, input.bot?.id, input.automation?.id, input.parentSessionId, input.parentRunId, input.operationKey ?? randomUUID()]
  return createHash("sha256").update(JSON.stringify(scope)).digest("hex")
}

export async function admitTask(store: Store, input: TaskRequest) {
  const { bot, automation, parentSessionId, parentRunId } = input
  if (parentSessionId) {
    const parent = await store.getSession(parentSessionId, "update")
    if (!parent || parent.userId !== input.userId) throw taskError(404, "Parent session not found")
    if (parent.isBotChat && parent.botId !== bot?.id) throw taskError(409, "Choose the bot for this chat.")
    if (parentRunId) {
      const run = await store.getRun(parentRunId)
      if (!parent.isBotChat || run?.sessionId !== parent.id || run.finishedAt ||
          run.operationKey.startsWith(taskFollowupPrefix)) {
        throw taskError(403, "The delegating turn has ended.")
      }
    }
  }
  if (automation) {
    const current = await store.getAutomation(automation.id)
    if (!current || current.ownerId !== input.userId || current.updatedAt !== automation.updatedAt) return false
    if (input.scheduled && (!current.enabled || current.triggerType !== "cron")) return false
    if (await store.countTasks({ automationId: current.id }) >= current.maxConcurrency) return false
  }
  if (bot) {
    const current = await store.getBot(bot.id)
    if (!current?.enabled || current.updatedAt !== bot.updatedAt) throw taskError(409, "Bot settings changed. Reopen the bot and try again.")
    if (await store.countTasks({ botId: bot.id }) >= current.maxChildSessions) return false
  }
  return true
}

export async function reportTask(store: Store, task: Session, parent: Session, run: Run, status: Run["status"], text: string) {
  const origin = (await store.turnStart(task.id, run.id))?.taskOrigin as { parentRunId: string | null } | undefined
  if (origin?.parentRunId && (await store.getRun(origin.parentRunId))?.status === "interrupted") return
  const followup = origin && (status === "completed" || status === "failed")
    ? { sessionId: parent.id, parentRunId: origin.parentRunId, operationKey: taskFollowupPrefix + run.id }
    : undefined
  return store.appendEvent(parent.id, null, "task_result", {
    taskId: task.id, title: task.title, status, text, ...(followup && { followup }),
  })
}

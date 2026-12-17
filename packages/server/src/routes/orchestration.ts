import { randomUUID } from "node:crypto"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import { GitHubRepoName, GoalCriterionStatusSchema, type Session, type SessionEvent } from "@moyai/shared"
import type { FastifyInstance } from "fastify"
import { z } from "zod"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { acpPeerToken, validOrchestration } from "../runtime/delegation-access.js"
import { hookVerificationRequired } from "./integrations.js"
import { botContext, sameChildSettings, taskFollowupPrefix } from "../runtime/tasks.js"
import type { SessionOrchestrator } from "../runtime/lifecycle.js"

const MAX_LIST_LIMIT = 50
const DEFAULT_LIST_LIMIT = 20
const MAX_MESSAGE_LIMIT = 50
const DEFAULT_MESSAGE_LIMIT = 20
const MAX_MESSAGE_CHARS = 4000
const MAX_TOTAL_CHARS = 24000
const CONVERSATION_KINDS = new Set(["user_message", "assistant_message", "task_result"])

const ORCHESTRATION_INSTRUCTIONS = [
  "You can manage child sessions. Bot children inherit their bot’s instructions and report their first result back automatically.",
  "Use create_session to spawn a child session with its own sandbox, send_message to steer a running child mid-turn or start its next turn, get_session to check status and get its direct sandbox ACP endpoint, read_session to inspect its transcript, interrupt_session to stop an active turn, and delete_session to remove an idle child.",
  "Use list_bots and delegate_to_bot to hand work to configured bots.",
  "Use schedule_task for a requested future check or recurring heartbeat and watch for GitHub events. Return after scheduling. List and cancel tasks in this session only. Never create a recurring task unless requested.",
  "When this session has an active goal, use goal_update to record checkable criteria, evidence, or blockers, goal_status to inspect progress and turn budget, and goal_complete once every criterion is verified with evidence.",
  "For direct sandbox-to-sandbox ACP calls, call get_session to obtain the target's acp.url and Bearer token, then POST JSON-RPC 2.0 methods (initialize, session/status, session/steer, session/cancel) or GET acp.eventsUrl.",
].join(" ")

function textResult(data: unknown, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    ...(isError ? { isError: true } : {}),
  }
}

function summarizeSession(session: Session) {
  return {
    id: session.id,
    title: session.title,
    status: session.status,
    parentSessionId: session.parentSessionId,
    botId: session.botId,
    harnessId: session.harnessId,
    blueprintId: session.blueprintId,
    modelId: session.modelId,
    hasSandbox: Boolean(session.sandboxEndpoint && session.writerEpoch > 0),
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  }
}

function collectDescendantIds(rootId: string, sessions: Session[]): Set<string> {
  const byParent = new Map<string, string[]>()
  for (const s of sessions) {
    if (!s.parentSessionId) continue
    const list = byParent.get(s.parentSessionId) ?? []
    list.push(s.id)
    byParent.set(s.parentSessionId, list)
  }
  const descendants = new Set<string>()
  const queue = [...(byParent.get(rootId) ?? [])]
  while (queue.length > 0) {
    const id = queue.shift()!
    if (descendants.has(id)) continue
    descendants.add(id)
    for (const childId of byParent.get(id) ?? []) queue.push(childId)
  }
  return descendants
}

function canAccessTarget(caller: Session, target: Session, allOwned: Session[], restricted: boolean): boolean {
  if (target.userId !== caller.userId) return false
  if (restricted) {
    return target.id === caller.id || collectDescendantIds(caller.id, allOwned).has(target.id)
  }
  return true
}

function messageText(event: SessionEvent): string {
  const text = typeof event.payload.text === "string"
    ? event.payload.text
    : typeof event.payload.summary === "string"
      ? event.payload.summary
      : ""
  return text.length > MAX_MESSAGE_CHARS ? `${text.slice(0, MAX_MESSAGE_CHARS)}... [truncated]` : text
}

export function registerOrchestration(
  app: FastifyInstance,
  config: AppConfig,
  store: Store,
  orchestrator: SessionOrchestrator,
) {
  app.post<{ Params: { runId: string } }>("/api/internal/orchestration/:runId", async (request, reply) => {
    const { runId } = request.params
    if (!validOrchestration(config, runId, request.headers.authorization)) return reply.code(401).send()
    const run = await store.getRun(runId)
    if (!run || run.finishedAt || !["running", "waiting_approval"].includes(run.status)) return reply.code(403).send()
    const caller = await store.getSession(run.sessionId)
    if (!caller) return reply.code(403).send()

    // A background turn can delegate, but cannot borrow another session's
    // interactive permissions through steering, peer ACP or a nested child.
    const background = (await store.turnStart(caller.id, run.id))?.background === true
    const restricted = background || !!caller.botId
    const server = new McpServer(
      { name: "orchestration", version: "1.0.0" },
      { instructions: ORCHESTRATION_INSTRUCTIONS },
    )

    const wakes = orchestrator.wakes
    const wakePrompt = z.string().trim().min(1).describe("Instructions for this session when it wakes. Include the goal and when to report back.")
    async function scheduled(action: () => Promise<unknown>) {
      try { return textResult(await action()) }
      catch (error) { return textResult({ error: error instanceof Error ? error.message : "Scheduling failed." }, true) }
    }

    server.registerTool("schedule_task", {
      description: "Resume this session once or periodically. Choose one of delaySeconds, at or cron. For requested heartbeats use cron. Finish your turn after scheduling.",
      inputSchema: {
        prompt: wakePrompt,
        delaySeconds: z.number().int().positive().optional().describe("Seconds from now for a one-time check."),
        at: z.string().datetime({ offset: true }).optional().describe("One-time ISO 8601 timestamp with UTC offset."),
        cron: z.string().trim().min(1).optional().describe("Recurring five-field cron, e.g. 0 9 * * 1-5 for weekdays at 9am."),
        timezone: z.string().trim().min(1).optional().describe("IANA timezone for cron. Defaults to UTC."),
      },
    }, async ({ prompt, ...schedule }) => scheduled(() => wakes.schedule(caller, run, prompt, schedule)))

    server.registerTool("watch", {
      description: "Wake this session on trusted collaborator comments or completed CI suites on an accessible GitHub PR. Requires GitHub webhook delivery. A watch replaces this session's default automatic response to a matching event.",
      inputSchema: {
        repository: GitHubRepoName,
        prNumber: z.number().int().positive(),
        event: z.enum(["pr_comment", "ci_completed"]),
        checkName: z.string().trim().min(1).optional().describe("CI only. Watch an exact check run name instead of whole check suites."),
        once: z.boolean().optional().describe("Stop after the first matching wake. Otherwise watch until PR close or cancellation."),
        prompt: wakePrompt,
      },
    }, async ({ prompt, ...watch }) => scheduled(async () => {
      if (!config.githubWebhookSecret && hookVerificationRequired(config)) throw new Error("Configure the GitHub webhook before adding watches.")
      return wakes.watch(caller, run, prompt, watch)
    }))

    server.registerTool("list_scheduled_tasks", {
      description: "List pending timers, recurring tasks and GitHub watches for this session.",
      inputSchema: {},
    }, async () => scheduled(() => wakes.list(caller, run)))

    server.registerTool("cancel_scheduled_task", {
      description: "Cancel a pending timer, recurring task or watch in this session. Already started work continues.",
      inputSchema: { id: z.string().uuid() },
    }, async ({ id }) => scheduled(() => wakes.cancel(caller, run, id)))

    const goals = orchestrator.goals
    const goalAction = async (action: () => Promise<unknown>) => {
      try { return textResult(await action()) }
      catch (error) { return textResult({ error: error instanceof Error ? error.message : "Goal operation failed." }, true) }
    }

    server.registerTool("goal_update", {
      description: "Update this session's persistent goal: record or update acceptance criteria and verification evidence, mark the goal blocked when human action is required, or park it in waiting after registering a watch or schedule_task.",
      inputSchema: {
        criteria: z.array(z.object({
          id: z.string().trim().min(1).max(64).optional().describe("Existing criterion ID to update (e.g. c1), or omit to add a new criterion."),
          text: z.string().trim().min(1).max(500).optional().describe("Checkable criterion text (required when adding a new criterion)."),
          status: GoalCriterionStatusSchema.optional().describe("Criterion verification status."),
          evidence: z.string().trim().max(1000).optional().describe("Concrete verification evidence (command output, PR URL, test result)."),
        })).max(30).optional(),
        replaceCriteria: z.boolean().optional().describe("Replace the entire criteria list instead of merging by ID."),
        state: z.enum(["active", "waiting", "blocked"]).optional().describe("Transition goal state. 'waiting' requires an active watch or schedule_task; 'blocked' requires blocker."),
        blocker: z.string().trim().min(1).max(2000).optional().describe("Specific human action needed when state is 'blocked'."),
      },
    }, async (patch) => goalAction(() => goals.updateFromTurn(caller, run, patch)))

    server.registerTool("goal_complete", {
      description: "Mark this session's goal done and cancel remaining wakes. Rejected unless at least one criterion exists and every criterion is passed with verification evidence.",
      inputSchema: {
        summary: z.string().trim().min(1).max(4000).describe("Concise completion summary citing verified results."),
      },
    }, async ({ summary }) => goalAction(() => goals.completeFromTurn(caller, run, summary)))

    server.registerTool("goal_status", {
      description: "Return this session's current goal objective, criteria statuses, turn budget, and active wake count.",
      inputSchema: {},
    }, async () => goalAction(() => goals.statusFromTurn(caller, run)))

    server.registerTool("create_session", {
      title: "Create child session",
      description: "Create an isolated child session. Include a self-contained prompt to start it immediately.",
      inputSchema: {
        title: z.string().trim().min(1).max(200).optional().describe("Short title for the child session."),
        prompt: z.string().trim().min(1).optional().describe("Initial prompt to start immediately in the child session."),
        harnessId: z.string().trim().min(1).optional().describe("Harness override. Defaults to this session's harness."),
        blueprintId: z.string().trim().min(1).optional().describe("Blueprint override. Defaults to this session's blueprint."),
        modelId: z.string().trim().min(1).optional().describe("Model override. Defaults to this session's model."),
        operationKey: z.string().trim().min(1).max(200).optional().describe("Optional idempotency key so retries reuse the same child session and initial turn instead of creating duplicates."),
      },
    }, async ({ title, prompt, harnessId, blueprintId, modelId, operationKey }) => {
      const settings = {
        title: title ?? (prompt ? prompt.slice(0, 80) : "Child session"),
        harnessId: harnessId ?? caller.harnessId,
        blueprintId: blueprintId ?? caller.blueprintId,
        modelId: modelId ?? caller.modelId,
      }
      let child: Session | undefined
      try {
        if (caller.botId) {
          const bot = await store.getBot(caller.botId)
          if (!bot?.enabled || !bot.maxChildSessions || run.operationKey.startsWith(taskFollowupPrefix)) {
            return textResult({ error: "This turn cannot start background tasks." }, true)
          }
          if (!prompt) {
            const prepared = await orchestrator.prepareBotChild(caller, bot, settings, operationKey)
            return textResult({ session: summarizeSession(prepared), run: null })
          }
          const started = await orchestrator.startTask({
            userId: caller.userId, teamId: caller.teamId, parentSessionId: caller.id, parentRunId: run.id,
            bot, child: settings, prompt, operationKey,
          })
          if (!started) return textResult({ error: "This bot has reached its background task limit." }, true)
          return textResult({
            session: summarizeSession(started.session), run: { id: started.run.id, status: started.run.status },
            ...(started.deduplicated && { deduplicated: true }),
          })
        }
        child = await orchestrator.createSession({
          userId: caller.userId,
          teamId: caller.teamId,
          parentSessionId: caller.id,
          botId: caller.botId,
          ...settings,
          ...(operationKey ? { conversation: { key: `orch-create:${caller.id}:${operationKey}` } } : {}),
        })
        if (operationKey) {
          if (!sameChildSettings(child, settings)) {
            return textResult({
              error: `operationKey "${operationKey}" was already used with different create_session parameters.`,
            }, true)
          }
          if (!prompt) {
            const existingRuns = await store.listRuns(child.id)
            if (existingRuns.some((r) => r.operationKey === `orch-create:${operationKey}`)) {
              return textResult({
                error: `operationKey "${operationKey}" was already used with a prompt.`,
              }, true)
            }
          }
        }
        let initialRun: { id: string; status: string } | null = null
        let deduplicated = false
        if (prompt) {
          const started = await orchestrator.startWebTurn({
            sessionId: child.id,
            prompt,
            modelId: child.modelId,
            operationKey: operationKey ? `orch-create:${operationKey}` : `orch-create-${randomUUID()}`,
            userId: caller.userId,
            teamId: caller.teamId,
            interactive: !restricted, background,
          })
          if (started) {
            if (operationKey && started.deduplicated && started.run.prompt !== prompt) {
              return textResult({
                error: `operationKey "${operationKey}" was already used with a different prompt.`,
              }, true)
            }
            initialRun = { id: started.run.id, status: started.run.status }
            deduplicated = started.deduplicated
          }
        }
        const fresh = (await store.getSession(child.id).catch(() => null)) ?? child
        return textResult({
          session: summarizeSession(fresh),
          run: initialRun,
          ...(deduplicated ? { deduplicated: true } : {}),
        })
      } catch (error) {
        if (child && !operationKey) {
          await orchestrator.deleteSession(child.id).catch(() => {})
        }
        return textResult({
          error: error instanceof Error ? error.message : String(error),
          ...(child && operationKey ? { session: summarizeSession(child) } : {}),
        }, true)
      }
    })

    server.registerTool("list_sessions", {
      title: "List sessions",
      description: "List sessions in your scope (direct children, all descendants, or all owned sessions).",
      inputSchema: {
        scope: z.enum(["children", "descendants", "all"]).optional().describe("Which sessions to list. Defaults to 'children'."),
        query: z.string().trim().max(200).optional().describe("Optional title filter."),
        limit: z.number().int().min(1).max(MAX_LIST_LIMIT).optional().describe("Max sessions to return (default 20)."),
      },
    }, async ({ scope = "children", query, limit = DEFAULT_LIST_LIMIT }) => {
      const owned = await store.listSessions(caller.userId)
      const descendants = collectDescendantIds(caller.id, owned)
      const effectiveScope = restricted && scope === "all" ? "descendants" : scope
      const needle = query?.toLowerCase()
      const filtered = owned
        .filter((s) => {
          if (effectiveScope === "children") return s.parentSessionId === caller.id
          if (effectiveScope === "descendants") return descendants.has(s.id)
          return true
        })
        .filter((s) => !needle || s.title.toLowerCase().includes(needle))
        .slice(0, limit)
      return textResult({
        callerSessionId: caller.id,
        scope: effectiveScope,
        sessions: filtered.map(summarizeSession),
      })
    })

    server.registerTool("get_session", {
      title: "Get session details",
      description: "Get a session's status, active run, direct children, and sandbox-to-sandbox ACP adapter endpoint when running.",
      inputSchema: {
        sessionId: z.string().trim().min(1).describe("Target session id."),
      },
    }, async ({ sessionId }) => {
      const owned = await store.listSessions(caller.userId)
      const target = owned.find((s) => s.id === sessionId)
      if (!target || !canAccessTarget(caller, target, owned, restricted)) {
        return textResult({ error: "Session not found." }, true)
      }
      const open = await store.openTurn(target.id)
      const children = owned.filter((s) => s.parentSessionId === target.id).map(summarizeSession)
      const endpoint = target.sandboxEndpoint?.replace(/\/+$/, "")
      const acp = !background && endpoint && target.writerEpoch > 0
        ? {
            url: `${endpoint}/acp`,
            eventsUrl: `${endpoint}/acp/events`,
            token: acpPeerToken(config, target.id, target.writerEpoch),
          }
        : null
      return textResult({
        session: summarizeSession(target),
        activeRun: open?.run ? { id: open.run.id, status: open.run.status, startedAt: open.run.startedAt } : null,
        children,
        acp,
      })
    })

    server.registerTool("send_message", {
      title: "Send message or steer session",
      description: "Send a message to another session. If it has an active turn, steers it mid-turn when supported; otherwise starts a new turn.",
      inputSchema: {
        sessionId: z.string().trim().min(1).describe("Target session id (cannot be this session)."),
        prompt: z.string().trim().min(1).describe("Message or steering direction to send."),
        steerIfRunning: z.boolean().optional().describe("Attempt live mid-turn steering when running (default true)."),
        operationKey: z.string().trim().min(1).max(200).optional().describe("Optional idempotency key."),
      },
    }, async ({ sessionId, prompt, steerIfRunning = true, operationKey }) => {
      if (sessionId === caller.id) {
        return textResult({ error: "Cannot send a message to the calling session itself." }, true)
      }
      const owned = await store.listSessions(caller.userId)
      const target = owned.find((s) => s.id === sessionId)
      if (!target || !canAccessTarget(caller, target, owned, restricted)) {
        return textResult({ error: "Session not found." }, true)
      }
      const key = operationKey ?? `orch-msg-${randomUUID()}`
      try {
        const interactive = !background && (!target.botId || (!!caller.botId && (await botContext(store, target))?.personal === true))
        if (steerIfRunning && interactive) {
          const steered = await orchestrator.steerWebTurn({
            sessionId: target.id,
            userId: caller.userId,
            teamId: caller.teamId,
            operationKey: key,
            prompt,
            modelId: target.modelId,
          })
          if (steered && steered.outcome === "injected") {
            return textResult({
              delivery: "steered",
              sessionId: target.id,
              run: { id: steered.activeRun.id, status: steered.activeRun.status },
            })
          }
        }
        const started = await orchestrator.startWebTurn({
          sessionId: target.id,
          parentRunId: target.parentSessionId === caller.id ? run.id : undefined,
          prompt,
          modelId: target.modelId,
          operationKey: key,
          userId: caller.userId,
          teamId: caller.teamId,
          interactive, background,
        })
        if (!started) {
          return textResult({ error: "Could not start a turn on the target session." }, true)
        }
        return textResult({
          delivery: "started",
          sessionId: target.id,
          run: { id: started.run.id, status: started.run.status },
        })
      } catch (error) {
        return textResult({ error: error instanceof Error ? error.message : String(error) }, true)
      }
    })

    server.registerTool("read_session", {
      title: "Read session transcript",
      description: "Read conversation messages from a session in your scope, newest page by default.",
      inputSchema: {
        sessionId: z.string().trim().min(1).describe("Target session id."),
        limit: z.number().int().min(1).max(MAX_MESSAGE_LIMIT).optional().describe("Messages to return (default 20)."),
        beforeSeq: z.number().int().positive().optional().describe("Return messages strictly before this sequence number."),
      },
    }, async ({ sessionId, limit = DEFAULT_MESSAGE_LIMIT, beforeSeq }) => {
      const owned = await store.listSessions(caller.userId)
      const target = owned.find((s) => s.id === sessionId)
      if (!target || !canAccessTarget(caller, target, owned, restricted)) {
        return textResult({ error: "Session not found." }, true)
      }
      const events = (await store.listEvents(target.id)).filter(
        (event) => CONVERSATION_KINDS.has(event.kind) && (beforeSeq === undefined || event.seq < beforeSeq),
      )
      const slice = events.slice(-limit)
      let remaining = MAX_TOTAL_CHARS
      const messages: Array<{ seq: number; role: string; text: string; createdAt: string }> = []
      for (const event of slice.reverse()) {
        const text = messageText(event)
        if (!text) continue
        if (messages.length > 0 && text.length > remaining) break
        remaining -= text.length
        messages.push({
          seq: event.seq,
          role: event.kind === "user_message" ? "user" : event.kind === "task_result" ? "task_result" : "assistant",
          text,
          createdAt: event.createdAt,
        })
      }
      messages.reverse()
      const earliestSeq = messages[0]?.seq
      const hasMore = earliestSeq !== undefined && events.some((event) => event.seq < earliestSeq)
      return textResult({
        session: summarizeSession(target),
        messages,
        hasMore,
        nextBeforeSeq: hasMore ? earliestSeq : null,
      })
    })

    server.registerTool("interrupt_session", {
      title: "Interrupt active turn",
      description: "Interrupt the active turn in another session.",
      inputSchema: {
        sessionId: z.string().trim().min(1).describe("Target session id (cannot be this session)."),
      },
    }, async ({ sessionId }) => {
      if (sessionId === caller.id) {
        return textResult({ error: "Cannot interrupt the calling session itself." }, true)
      }
      const owned = await store.listSessions(caller.userId)
      const target = owned.find((s) => s.id === sessionId)
      if (!target || !canAccessTarget(caller, target, owned, restricted)) {
        return textResult({ error: "Session not found." }, true)
      }
      const interrupted = await orchestrator.interruptSession(target.id)
      return textResult({ sessionId: target.id, interrupted })
    })

    server.registerTool("delete_session", {
      title: "Delete session",
      description: "Delete an idle session in your scope.",
      inputSchema: {
        sessionId: z.string().trim().min(1).describe("Target session id (cannot be this session)."),
      },
    }, async ({ sessionId }) => {
      if (sessionId === caller.id) {
        return textResult({ error: "Cannot delete the calling session itself." }, true)
      }
      const owned = await store.listSessions(caller.userId)
      const target = owned.find((s) => s.id === sessionId)
      if (!target || !canAccessTarget(caller, target, owned, restricted)) {
        return textResult({ error: "Session not found." }, true)
      }
      try {
        const deleted = await orchestrator.deleteSession(target.id)
        return textResult({ sessionId: target.id, deleted })
      } catch (error) {
        return textResult({ error: error instanceof Error ? error.message : String(error) }, true)
      }
    })

    server.registerTool("list_bots", {
      title: "List available bots",
      description: "List enabled bots that can accept delegated background tasks.",
      inputSchema: {},
    }, async () => {
      const bots = (await store.listBots())
        .filter((bot) => bot.enabled)
        .map((bot) => ({
          id: bot.id,
          name: bot.name,
          description: bot.description,
          harnessId: bot.harnessId,
          modelId: bot.modelId,
          maxChildSessions: bot.maxChildSessions,
        }))
      return textResult({ bots })
    })

    server.registerTool("delegate_to_bot", {
      title: "Delegate task to bot",
      description: "Start a background child task on an enabled bot. Its result is reported back to this session.",
      inputSchema: {
        botId: z.string().trim().min(1).describe("Target enabled bot id (from list_bots)."),
        prompt: z.string().trim().min(1).describe("Self-contained task brief for the bot."),
        operationKey: z.string().trim().min(1).max(200).optional().describe("Optional deduplication key."),
      },
    }, async ({ botId, prompt, operationKey }) => {
      const bot = await store.getBot(botId)
      if (!bot || !bot.enabled) {
        return textResult({ error: "Bot not found or disabled." }, true)
      }
      try {
        const started = await orchestrator.startTask({
          userId: caller.userId,
          teamId: caller.teamId,
          bot,
          parentSessionId: caller.id, parentRunId: run.id,
          prompt,
          operationKey: operationKey ?? `orch-bot-${randomUUID()}`,
        })
        if (!started) {
          return textResult({ error: "Could not delegate task to bot." }, true)
        }
        return textResult({
          botId: bot.id,
          sessionId: started.session.id,
          runId: started.run.id,
          status: started.session.status,
          deduplicated: started.deduplicated,
        })
      } catch (error) {
        return textResult({ error: error instanceof Error ? error.message : String(error) }, true)
      }
    })

    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    await server.connect(transport)
    reply.hijack()
    try {
      await transport.handleRequest(request.raw, reply.raw, request.body)
    } finally {
      await server.close().catch(() => {})
    }
  })
}

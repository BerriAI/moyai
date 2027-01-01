import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { z } from "zod"
import type { Bot, Run, Session } from "@moyai/shared"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { createAuthenticator, type Authenticator } from "../auth/auth.js"
import type { SessionOrchestrator } from "../runtime/lifecycle.js"
import { equalSecret, hookVerificationRequired } from "./integrations.js"
import { verifyDelegation, type DelegationAssertion } from "../gateway/a2a-gateway.js"
import { botAgentCard, botCallbackKey } from "../gateway/agents.js"
import { botStore } from "../plugins/bots/store.js"

export { A2A_PROTOCOL_VERSION } from "../gateway/agents.js"

// A2A-reserved JSON-RPC error codes (https://a2a-protocol.org/latest/specification/).
const JSONRPC_INVALID_REQUEST = -32600
const JSONRPC_METHOD_NOT_FOUND = -32601
const JSONRPC_INVALID_PARAMS = -32602
const A2A_TASK_NOT_FOUND = -32001
const A2A_UNSUPPORTED_OPERATION = -32004
const A2A_AGENT_ERROR = -32000

const JsonRpcEnvelope = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  method: z.string(),
  params: z.record(z.unknown()).optional(),
})

const MessageSendParams = z.object({
  message: z.object({
    messageId: z.string().min(1),
    taskId: z.string().optional(),
    parts: z.array(z.record(z.unknown())).min(1),
    metadata: z.record(z.unknown()).optional(),
  }),
})

const TaskQueryParams = z.object({ id: z.string().min(1) })

type TaskState = "submitted" | "working" | "input-required" | "completed" | "failed" | "canceled"

const RUN_TASK_STATES: Record<Run["status"], TaskState> = {
  queued: "submitted",
  running: "working",
  waiting_approval: "input-required",
  completed: "completed",
  failed: "failed",
  interrupted: "canceled",
}

function textPrompt(parts: Array<Record<string, unknown>>): string {
  return parts
    .filter((part) => part.kind === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("\n\n")
    .trim()
}

function jsonRpcError(id: string | number | null, code: number, message: string) {
  return { jsonrpc: "2.0" as const, id, error: { code, message } }
}

async function taskResult(store: Store, session: Session) {
  // listRuns returns newest first; follow-up turns must supersede the first run's answer.
  const run = (await store.listRuns(session.id))[0]
  const state: TaskState = run ? RUN_TASK_STATES[run.status] : "submitted"
  let text: string | undefined
  if (run && state === "completed") {
    const events = await store.listEvents(session.id)
    text = events.findLast((event) => event.runId === run.id && event.kind === "assistant_message")
      ?.payload.text as string | undefined
  } else if (run && state === "failed") {
    text = run.error ?? undefined
  }
  return {
    jsonrpc: "2.0" as const,
    result: {
      id: session.id,
      contextId: session.id,
      kind: "task" as const,
      status: {
        state,
        timestamp: run?.finishedAt ?? session.updatedAt,
        ...(text ? {
          message: {
            kind: "message" as const,
            role: "agent" as const,
            messageId: run!.id,
            taskId: session.id,
            contextId: session.id,
            parts: [{ kind: "text" as const, text }],
          },
        } : {}),
      },
    },
  }
}

function authorize(config: AppConfig, request: FastifyRequest, reply: FastifyReply): boolean {
  if (!config.a2aSecret) {
    if (!hookVerificationRequired(config)) return true
    void reply.status(503).send({ error: "A2A is not configured. Set MOYAI_A2A_SECRET to accept agent-to-agent requests." })
    return false
  }
  const header = request.headers.authorization
  if (typeof header === "string" && equalSecret(header, `Bearer ${config.a2aSecret}`)) return true
  void reply.status(401).send({ error: "Invalid A2A credentials." })
  return false
}

async function enabledBot(store: Store, botId: string, userId?: string): Promise<Bot | null> {
  const bot = await botStore(store).getBot(botId)
  return bot?.enabled && !bot.incognito && bot.ownerId === userId ? bot : null
}

export function registerA2ARoutes(
  app: FastifyInstance,
  config: AppConfig,
  store: Store,
  orchestrator: Pick<SessionOrchestrator, "startTask">,
  authenticate: Authenticator = createAuthenticator(config),
): void {
  let baseUrl = config.a2aAdvertisedBaseUrl ?? config.publicUrl
  while (baseUrl.endsWith("/")) baseUrl = baseUrl.slice(0, -1)

  app.get<{ Params: { botId: string } }>("/a2a/bots/:botId/.well-known/agent-card.json", async (request, reply) => {
    if (!authorize(config, request, reply)) return reply
    const bot = await enabledBot(store, request.params.botId, (await authenticate(request))?.id)
    if (!bot) return reply.status(404).send({ error: "Bot not found" })
    return botAgentCard(bot, baseUrl)
  })

  app.post<{ Params: { botId: string } }>("/a2a/bots/:botId", async (request, reply) => {
    // A provisioned agent has a bot-scoped callback key, never the deployment secret.
    // It is valid only for a signed delegation, not for general A2A access.
    const callback = config.a2aSecret && equalSecret(request.headers.authorization ?? "",
      `Bearer ${botCallbackKey(config.a2aSecret, request.params.botId)}`)
    if (!callback && !authorize(config, request, reply)) return reply
    const envelope = JsonRpcEnvelope.safeParse(request.body)
    if (!envelope.success) {
      return reply.status(400).send(jsonRpcError(null, JSONRPC_INVALID_REQUEST, "Expected a JSON-RPC 2.0 request."))
    }
    const { id = null, method, params } = envelope.data

    // A gateway-routed bot-to-bot delegation carries a deployment-signed owner
    // assertion instead of a request identity: the gateway authenticated the
    // caller, and only this deployment can mint the assertion.
    let delegation: DelegationAssertion | undefined
    if (method === "message/send") {
      const metadata = MessageSendParams.safeParse(params).data?.message.metadata
      if (metadata && "moyaiDelegation" in metadata) {
        const verified = verifyDelegation(config.sessionSecret, metadata.moyaiDelegation)
        if (!verified || verified.botId !== request.params.botId) {
          return jsonRpcError(id, JSONRPC_INVALID_PARAMS, "Invalid or expired delegation assertion.")
        }
        delegation = verified
      }
    }

    if (callback && !delegation) return reply.status(401).send({ error: "A signed delegation is required." })
    const bot = await enabledBot(store, request.params.botId, delegation?.ownerId ?? (await authenticate(request))?.id)
    if (!bot) return reply.status(404).send(jsonRpcError(id, A2A_TASK_NOT_FOUND, "Bot not found"))

    if (method === "message/send") {
      const parsed = MessageSendParams.safeParse(params)
      if (!parsed.success) {
        return jsonRpcError(id, JSONRPC_INVALID_PARAMS, "message/send requires message.messageId and message.parts.")
      }
      const { message } = parsed.data
      if (message.taskId) {
        return jsonRpcError(id, A2A_UNSUPPORTED_OPERATION, "Continuing an existing task is not supported. Send a new message without taskId.")
      }
      if (delegation && delegation.messageId !== message.messageId) {
        return jsonRpcError(id, JSONRPC_INVALID_PARAMS, "The delegation assertion does not match this message.")
      }
      const prompt = textPrompt(message.parts)
      if (!prompt) return jsonRpcError(id, JSONRPC_INVALID_PARAMS, "message.parts must include a non-empty text part.")
      try {
        // background keeps gateway-initiated tasks out of the owner's personal
        // tool grants. A delegation runs the regular cross-bot admission checks
        // against the asserted parent turn and reports its result back to it.
        const task = await orchestrator.startTask({
          userId: bot.ownerId, bot, prompt, userAuthored: true, background: true,
          operationKey: `a2a:${message.messageId}`,
          ...(delegation ? {
            teamId: delegation.teamId,
            parentSessionId: delegation.parentSessionId,
            parentRunId: delegation.parentRunId,
          } : {}),
        })
        if (!task) return jsonRpcError(id, A2A_AGENT_ERROR, "This bot has reached its background task limit.")
        return { ...(await taskResult(store, task.session)), id }
      } catch (error) {
        const message = error instanceof Error ? error.message : "The task could not be started."
        return jsonRpcError(id, A2A_AGENT_ERROR, message)
      }
    }

    if (method === "tasks/get") {
      const parsed = TaskQueryParams.safeParse(params)
      if (!parsed.success) return jsonRpcError(id, JSONRPC_INVALID_PARAMS, "tasks/get requires a task id.")
      const session = await store.getSession(parsed.data.id)
      if (!session || session.userId !== bot.ownerId || session.botId !== bot.id || !session.taskKey || session.incognito) {
        return jsonRpcError(id, A2A_TASK_NOT_FOUND, "Task not found")
      }
      return { ...(await taskResult(store, session)), id }
    }

    return jsonRpcError(id, JSONRPC_METHOD_NOT_FOUND, `Unsupported A2A method '${method}'. Supported: message/send, tasks/get.`)
  })
}

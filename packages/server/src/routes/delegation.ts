import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import type { FastifyInstance } from "fastify"
import { z } from "zod"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { validDelegation } from "../runtime/delegation-access.js"
import type { SessionOrchestrator } from "../runtime/lifecycle.js"
import type { LiteLLMGateway } from "../gateway/litellm.js"
import { connectorAction } from "../gateway/connector-action.js"
import { taskFollowupPrefix } from "../runtime/tasks.js"

export function registerDelegation(app: FastifyInstance, config: AppConfig, store: Store, sessions: SessionOrchestrator, gateway: LiteLLMGateway) {
  app.post<{ Params: { runId: string } }>("/api/internal/delegation/:runId", async (request, reply) => {
    const { runId } = request.params
    const authorization = request.headers.authorization
    const access = authorization?.startsWith("Bearer ") && gateway.login
      ? gateway.login.open<{ userId: string; revision: string; expires: number; runId: string }>("run-mcp", authorization.slice(7)) : null
    if (access ? access.runId !== runId || access.expires <= Date.now() : !validDelegation(config, runId, authorization)) {
      return reply.code(401).send()
    }
    const run = await store.getRun(runId)
    if (!run || run.finishedAt || run.operationKey.startsWith(taskFollowupPrefix) ||
        !["running", "waiting_approval"].includes(run.status)) return reply.code(403).send()
    const parent = await store.getSession(run.sessionId)
    const server = new McpServer({ name: "moyai", version: "1.0.0" })
    if (access) {
      if (!parent || parent.botId || parent.userId !== access.userId || run.writerEpoch !== parent.writerEpoch ||
        run.sandboxId !== parent.sandboxId || !await gateway.login?.hasActiveGrant(access.userId, access.revision)) {
        return reply.code(403).send()
      }
      server.registerTool("connector_setup", {
        description: "Check a connector for this account and offer a setup, sign-in or request button if needed. Pass the service name. Use intent share only for an explicit team or organization sharing request. Never send credentials.",
        inputSchema: { name: z.string().trim().min(1).max(128), intent: z.enum(["use", "share"]).optional() },
      }, async ({ name, intent }) => {
        try {
          const catalog = await gateway.connectors(access.userId, access.revision)
          const action = connectorAction(catalog, name, intent)
          if (action.target) await sessions.offerConnector(parent.id, runId, action.target, action.label)
          const text = action.target ? action.message + " A " + action.label + " button is available. Never ask for credentials." : action.message
          return { content: [{ type: "text", text }] }
        } catch {
          return { isError: true, content: [{ type: "text", text: "Could not verify connector access. Check Integrations." }] }
        }
      })
    } else {
      if (!parent?.isBotChat || !parent.botId) return reply.code(403).send()
      const bot = await store.getBot(parent.botId)
      if (!bot?.enabled || !bot.maxChildSessions) return reply.code(403).send()

      server.registerTool("delegate_task", {
        description: "Delegate independent work or verification that advances the current task. Give self-contained instructions within the task's scope. The result will appear here and trigger a follow-up turn.",
        inputSchema: { prompt: z.string().trim().min(1).max(32000) },
      }, async ({ prompt }, extra) => {
        try {
          const task = await sessions.startTask({
            userId: parent.userId, teamId: parent.teamId, bot, parentSessionId: parent.id, parentRunId: runId,
            operationKey: String(extra.requestId), prompt,
          })
          if (task) return { content: [{ type: "text", text: `Started background task ${task.session.id}` }] }
          return { isError: true, content: [{ type: "text", text: "This bot has reached its background task limit." }] }
        } catch {
          return { isError: true, content: [{ type: "text", text: "Unable to start task. Check the bot chat before retrying." }] }
        }
      })
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    await server.connect(transport)
    reply.hijack()
    try {
      await transport.handleRequest(request.raw, reply.raw, request.body)
    } finally {
      await server.close()
    }
  })
}

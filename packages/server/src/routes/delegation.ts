import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import type { FastifyInstance } from "fastify"
import { z } from "zod"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { validDelegation } from "../runtime/delegation-access.js"
import type { SessionOrchestrator } from "../runtime/lifecycle.js"
import { taskFollowupPrefix } from "../runtime/tasks.js"

export function registerDelegation(app: FastifyInstance, config: AppConfig, store: Store, sessions: SessionOrchestrator) {
  app.post<{ Params: { runId: string } }>("/api/internal/delegation/:runId", async (request, reply) => {
    const { runId } = request.params
    if (!validDelegation(config, runId, request.headers.authorization)) return reply.code(401).send()
    const run = await store.getRun(runId)
    if (!run || run.finishedAt || run.operationKey.startsWith(taskFollowupPrefix) ||
        !["running", "waiting_approval"].includes(run.status)) return reply.code(403).send()
    const parent = await store.getSession(run.sessionId)
    if (!parent?.isBotChat || !parent.botId) return reply.code(403).send()
    const bot = await store.getBot(parent.botId)
    if (!bot?.enabled || !bot.maxChildSessions) return reply.code(403).send()

    const server = new McpServer({ name: "moyai", version: "1.0.0" })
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

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { serveMcp } from "@moyai/shared/mcp-http"
import { KnowledgeScope, type Run, type Session } from "@moyai/shared"
import type { FastifyInstance } from "fastify"
import { z } from "zod"
import { AccountError } from "../auth/accounts.js"
import { getRequestUser } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import { automationMcpCreator } from "../credentials/gateway.js"
import { activeCredentialGrant } from "../credentials/grants.js"
import type { Store } from "../db/store.js"
import { Knowledge, knowledgeFor } from "../gateway/knowledge.js"
import type { LiteLLMGateway } from "../gateway/litellm.js"
import { SignInRequired } from "../gateway/login.js"
import { BotPolicy } from "../runtime/bot-policy.js"
import { internalMcpAccess, internalMcpGrant } from "../runtime/delegation-access.js"

const destination = { scope: KnowledgeScope.optional(), scope_id: z.string().min(1).max(256).optional().describe("Only supply with scope when choosing between spaces.") }
const query = z.string().trim().max(300).optional()
const list = z.object({ ...destination, query, page: z.coerce.number().int().positive().max(1000000).optional() }).strict()
const content = z.string().trim().min(1).max(2000)
const edit = z.object({ content }).strict()
const create = edit.extend(destination).required()
const id = z.string().uuid()

function failure(error: unknown) {
  if (error instanceof AccountError) return error
  if (error instanceof SignInRequired) return new AccountError("Sign in to your gateway again.", 403)
  return new AccountError("Couldn’t reach LiteLLM memory. Check the gateway and try again.", 502)
}

async function forRun(store: Store, gateway: LiteLLMGateway, session: Session, run: Run, revision?: string) {
  const principal = run.initiatorUserId
  if (!principal || session.userId !== principal || !gateway.login?.connectorRequest) return
  // A delegated bot task records its creator for owner-checked grants only;
  // the owner's knowledge connector must not attach to it.
  if (run.initiatorSource === "delegation") return
  if (run.initiatorSource === "automation" && !await automationMcpCreator(store, run, session)) return
  if (session.botId && !await BotPolicy.load(store, session)) return
  const account = await gateway.login.account(principal, revision, "task")
  if (account.user.teamId !== session.teamId) return
  const knowledge = await knowledgeFor(store, gateway, principal, session.botId ?? undefined, account.revision)
  return { knowledge, revision: account.revision }
}

export async function knowledgeAccess(config: AppConfig, store: Store, gateway: LiteLLMGateway, session: Session, run: Run, revision?: string) {
  if (!session.sandboxId || !run.initiatorUserId || !gateway.login?.connectorRequest) return
  try {
    const access = await forRun(store, gateway, session, run, revision)
    if (!access) return
    const page = await access.knowledge.search({ scope: access.knowledge.defaultScope, page_size: 1 })
    if ("setup" in page || !page.spaces.some(s => s.scope === access.knowledge.defaultScope)) return
    return internalMcpAccess(config, "knowledge", {
      sessionId: session.id, runId: run.id, userId: run.initiatorUserId, sandboxId: session.sandboxId,
      writerEpoch: session.writerEpoch, revision: access.revision, botId: session.botId ?? null,
    })
  } catch {
    // A gateway without memory must not prevent an otherwise valid turn.
    return
  }
}

function tools(knowledge: Knowledge) {
  const server = new McpServer({ name: "knowledge", version: "1.0.0" })
  const scope = knowledge.defaultScope
  const result = async (operation: Promise<unknown>) => {
    try {
      return { content: [{ type: "text" as const, text: JSON.stringify(await operation) }] }
    } catch (error) {
      return { isError: true, content: [{ type: "text" as const, text: failure(error).message }] }
    }
  }
  server.registerTool("search_knowledge", {
    description: "Find saved facts and their IDs. Omit query to list recent facts and available spaces.",
    inputSchema: { query, ...destination },
  }, args => result(knowledge.search({ ...args, page_size: 10 })))
  server.registerTool("save_knowledge", {
    description: "Save a fact. Defaults to " + (scope === "agent" ? "this bot, shared with its users" : "personal") +
      ". Set team or org only when asked. If several match, use scope_id from search_knowledge.",
    inputSchema: { content, ...destination },
  }, args => result(knowledge.save(args.content, args.scope, args.scope_id)))
  server.registerTool("update_knowledge", {
    description: "Replace a saved fact by memory_id without changing who can see it.",
    inputSchema: { id, content },
  }, args => result(knowledge.change(args.id, args.content)))
  server.registerTool("delete_knowledge", {
    description: "Forget a saved fact by memory_id when asked.", inputSchema: { id },
  }, args => result(knowledge.change(args.id)))
  return server
}

export function registerKnowledge(app: FastifyInstance, config: AppConfig, gateway: LiteLLMGateway, store: Store) {
  app.post<{ Params: { runId: string } }>("/api/internal/knowledge/:runId", async (request, reply) => {
    const grant = internalMcpGrant(config, "knowledge", request.params.runId, request.headers.authorization)
    if (!grant?.revision) return reply.code(401).send()
    const live = await activeCredentialGrant(store, grant)
    if (!live || grant.botId !== (live.session.botId ?? null)) return reply.code(403).send()
    const access = await forRun(store, gateway, live.session, live.run, grant.revision).catch(() => null)
    if (!access) return reply.code(403).send()
    return serveMcp(tools(access.knowledge), request, reply)
  })

  for (const method of ["GET", "POST", "PUT", "DELETE"] as const) {
    const item = method === "PUT" || method === "DELETE"
    const url = item ? "/api/knowledge/:id" : "/api/knowledge"
    app.route({ method, url, async handler(request, reply) {
      reply.header("cache-control", "private, no-store")
      const user = getRequestUser(request, config)
      if (!user) return reply.code(401).send()
      const { botId, ...filters } = z.object({ botId: z.string().min(1).max(128).optional() }).passthrough().parse(request.query)
      const entry = item ? z.object({ id }).parse(request.params).id : undefined
      const params = method === "GET" ? list.parse(filters) : undefined
      const data = method === "POST" ? create.parse(request.body) : undefined
      const update = method === "PUT" ? edit.parse(request.body) : undefined
      try {
        const knowledge = await knowledgeFor(store, gateway, user.id, botId)
        if (params) return await knowledge.search(params)
        if (data) {
          await knowledge.save(data.content, data.scope, data.scope_id)
          return { ok: true }
        }
        return await knowledge.change(entry!, update?.content)
      } catch (error) {
        const problem = failure(error)
        if (params && ((!botId && problem.statusCode === 403) || (botId && problem.statusCode === 503))) {
          const setup = await gateway.botKnowledge?.setup().catch(() => undefined)
          if (setup) return { setup }
        }
        return reply.code(problem.statusCode).send({ error: problem.message })
      }
    } })
  }
}

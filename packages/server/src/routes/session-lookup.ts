import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import type { FastifyInstance } from "fastify"
import { z } from "zod"
import type { Session } from "@moyai/shared"
import type { AppConfig } from "../config.js"
import { botContext } from "../runtime/tasks.js"
import type { Store } from "../db/store.js"
import { knowledgeMember, registerKnowledgeTools } from "../knowledge.js"
import { validSessionLookup } from "../runtime/delegation-access.js"

const SNIPPET_CHARS = 200
const MESSAGE_CHARS = 2000
const TRANSCRIPT_BUDGET_CHARS = 24_000

function clip(text: string, max: number): string {
  const suffix = "… [truncated]"
  return text.length <= max ? text : text.slice(0, Math.max(0, max - suffix.length)) + suffix.slice(0, max)
}

/** A short excerpt centered on the first case-insensitive occurrence of `query`. */
function snippet(text: string, query: string): string {
  const at = text.toLowerCase().indexOf(query.toLowerCase())
  if (at < 0) return clip(text, SNIPPET_CHARS)
  const start = Math.max(0, at - Math.floor((SNIPPET_CHARS - query.length) / 2))
  const excerpt = text.slice(start, start + SNIPPET_CHARS)
  return (start > 0 ? "…" : "") + excerpt + (start + SNIPPET_CHARS < text.length ? "…" : "")
}

function listedSession(session: Session, callerSessionId: string) {
  return {
    id: session.id,
    title: session.title,
    status: session.status,
    harnessId: session.harnessId,
    createdAt: session.createdAt,
    lastActiveAt: session.lastActiveAt,
    ...(session.id === callerSessionId ? { current: true } : {}),
  }
}

export function registerSessionLookup(app: FastifyInstance, config: AppConfig, store: Store) {
  app.post<{ Params: { runId: string } }>("/api/internal/session-lookup/:runId", async (request, reply) => {
    const { runId } = request.params
    if (!validSessionLookup(config, runId, request.headers.authorization)) return reply.code(401).send()
    const run = await store.getRun(runId)
    if (!run || run.finishedAt || !["running", "waiting_approval"].includes(run.status)) return reply.code(403).send()
    const caller = await store.getSession(run.sessionId)
    // A shared bot definition or a Slack thread cannot grant personal session access.
    if (!caller || (caller.botId && !(await botContext(store, caller))?.personal)) return reply.code(403).send()

    const server = new McpServer({ name: "sessions", version: "1.0.0" })
    const start = await store.turnStart(caller.id, run.id)
    if (start && !start.background && !start.taskOrigin) {
      const member = await knowledgeMember(store, config, caller, start.source)
      if (member) registerKnowledgeTools(server, store, member)
    }
    server.registerTool("search_sessions", {
      description: "Search the session owner's Moyai sessions by title and conversation text, most recently active first. Omit query to list recent sessions. Results stay within what the owner can already see.",
      inputSchema: {
        query: z.string().trim().min(1).max(200).optional(),
        limit: z.number().int().min(1).max(50).optional(),
      },
    }, async ({ query, limit = 20 }) => {
      try {
        const matches = query
          ? await store.searchSessions(caller.userId, query, limit)
          : (await store.listSessions(caller.userId)).slice(0, limit).map(session => ({ session, match: null }))
        const sessions = matches.map(({ session, match }) => ({
          ...listedSession(session, caller.id),
          ...(match && query ? { match: snippet(match, query) } : {}),
        }))
        return { content: [{ type: "text", text: JSON.stringify({ sessions }) }] }
      } catch {
        return { isError: true, content: [{ type: "text", text: "Session search failed. Try again." }] }
      }
    })

    server.registerTool("read_session", {
      description: "Read the conversation of one of the session owner's sessions, oldest of the returned page first. Each message carries its seq; when hasMore is true, pass beforeSeq (the smallest seq already seen) to page back through older messages.",
      inputSchema: {
        sessionId: z.string().trim().min(1),
        limit: z.number().int().min(1).max(200).optional(),
        beforeSeq: z.number().int().min(1).optional(),
      },
    }, async ({ sessionId, limit = 40, beforeSeq }) => {
      try {
        const target = await store.getSession(sessionId)
        if (!target || target.userId !== caller.userId) {
          return { isError: true, content: [{ type: "text", text: "Session not found." }] }
        }
        // One extra row and character tell us if there is another page or a truncated message.
        const page = await store.conversationPage(target.id, beforeSeq, limit + 1, MESSAGE_CHARS + 1)
        const messages = []
        let budget = TRANSCRIPT_BUDGET_CHARS
        for (const event of page) {
          if (messages.length >= limit || budget <= 0) break
          const text = clip(event.text, Math.min(MESSAGE_CHARS, budget))
          budget -= text.length
          messages.push({ ...event, text })
        }
        messages.reverse()
        return { content: [{ type: "text", text: JSON.stringify({
          session: listedSession(target, caller.id),
          hasMore: page.length > messages.length,
          messages,
        }) }] }
      } catch {
        return { isError: true, content: [{ type: "text", text: "Session read failed. Try again." }] }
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

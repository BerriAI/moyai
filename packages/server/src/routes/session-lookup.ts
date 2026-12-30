import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { serveMcp } from "@moyai/shared/mcp-http"
import type { FastifyInstance } from "fastify"
import { z } from "zod"
import type { Session } from "@moyai/shared"
import type { AppConfig } from "../config.js"
import { BotPolicy } from "../runtime/bot-policy.js"
import { reachableSessions } from "../runtime/incognito.js"
import type { Store } from "../db/store.js"
import { activeCredentialGrant } from "../credentials/grants.js"
import { internalMcpGrant } from "../runtime/delegation-access.js"
import { terminalSessionLookup, terminalSessionLookupInstruction } from "./session-lookup-result.js"

const SNIPPET_CHARS = 200
const MESSAGE_CHARS = 2000
const TRANSCRIPT_BUDGET_CHARS = 24_000
const readOnly = { readOnlyHint: true, openWorldHint: false }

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

function listedSession(session: Session, currentId?: string) {
  return {
    id: session.id,
    title: session.title,
    status: session.status,
    harnessId: session.harnessId,
    createdAt: session.createdAt,
    lastActiveAt: session.lastActiveAt,
    ...(session.id === currentId ? { current: true } : {}),
  }
}

/** `reachableSessions` lists the person's sessions this caller may find or read, newest first. */
export function registerSessionLookupTools(
  server: McpServer, store: Store, principal: string, reachableSessions: () => Promise<Session[]>, currentId?: string,
) {
  server.registerTool("search_sessions", {
    description: "Search the current requester's Moyai sessions by title and conversation text, most recently active first. Omit query to list recent sessions.",
    inputSchema: {
      query: z.string().trim().min(1).max(200).optional(),
      limit: z.number().int().min(1).max(50).optional(),
    },
    annotations: readOnly,
  }, async ({ query, limit = 20 }) => {
    try {
      const reachable = await reachableSessions()
      const ids = new Set(reachable.map(session => session.id))
      // Ask for enough matches that hidden sessions never take a result slot.
      const hidden = (await store.listSessions(principal)).length - reachable.length
      const matches = query
        ? (await store.searchSessions(principal, query, limit + hidden)).filter(({ session }) => ids.has(session.id))
        : reachable.map(session => ({ session, match: null }))
      const sessions = matches.slice(0, limit).map(({ session, match }) => ({
        ...listedSession(session, currentId),
        ...(match && query ? { match: snippet(match, query) } : {}),
      }))
      return { content: [{ type: "text", text: JSON.stringify({ sessions }) }] }
    } catch {
      return { isError: true, content: [{ type: "text", text: "Session search failed. Try again." }] }
    }
  })

  server.registerTool("read_session", {
    description: "Read one of the current requester's sessions, oldest of the returned page first. Each message carries its seq; when hasMore is true, pass beforeSeq to page back through older messages. " + terminalSessionLookupInstruction,
    inputSchema: {
      sessionId: z.string().trim().min(1),
      limit: z.number().int().min(1).max(200).optional(),
      beforeSeq: z.number().int().min(1).optional(),
    },
    annotations: readOnly,
  }, async ({ sessionId, limit = 40, beforeSeq }) => {
    try {
      const target = (await reachableSessions()).find(session => session.id === sessionId)
      if (!target) {
        return terminalSessionLookup()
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
        session: listedSession(target, currentId),
        hasMore: page.length > messages.length,
        messages,
      }) }] }
    } catch {
      return { isError: true, content: [{ type: "text", text: "Session read failed. Try again." }] }
    }
  })
}

export function registerSessionLookup(app: FastifyInstance, config: AppConfig, store: Store) {
  app.post<{ Params: { runId: string } }>("/api/internal/session-lookup/:runId", async (request, reply) => {
    const { runId } = request.params
    const grant = internalMcpGrant(config, "session-lookup", runId, request.headers.authorization)
    if (!grant) return reply.code(401).send()
    const live = await activeCredentialGrant(store, grant)
    if (!live) return reply.code(403).send()
    const { run, session: caller } = live
    const principal = run.initiatorUserId
    if (!caller || !principal
      || (caller.botId && !(await BotPolicy.load(store, caller))?.canSearchSessions)) return reply.code(403).send()

    const server = new McpServer({ name: "sessions", version: "1.0.0" })
    registerSessionLookupTools(server, store, principal, () => reachableSessions(store, caller, principal), caller.id)
    return serveMcp(server, request, reply)
  })
}

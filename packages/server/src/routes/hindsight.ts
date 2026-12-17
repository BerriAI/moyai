import { createHash } from "node:crypto"
import type { FastifyInstance } from "fastify"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { validHindsight } from "../runtime/delegation-access.js"
import { botContext } from "../runtime/tasks.js"

// Hindsight creates the bank on first use. Only the server holds the tenant
// credential and selects the bank, including on a resumed or delegated turn.
export function registerHindsight(app: FastifyInstance, config: AppConfig, store: Store) {
  const service = config.hindsightService
  if (!service) return

  app.post<{ Params: { runId: string } }>("/api/internal/hindsight/:runId", async (request, reply) => {
    const { runId } = request.params
    if (!validHindsight(config, runId, request.headers.authorization)) return reply.code(401).send()
    const run = await store.getRun(runId)
    if (!run || run.finishedAt || !["running", "waiting_approval"].includes(run.status)) return reply.code(403).send()
    const session = await store.getSession(run.sessionId)
    if (!session) return reply.code(403).send()
    const context = await botContext(store, session)
    if (!context?.memory || config.hindsightMcp?.[session.userId]?.[context.bot.id]) return reply.code(403).send()

    const bank = createHash("sha256").update(JSON.stringify([session.userId, context.bot.id])).digest("hex")
    // Stateless HTTP MCP. Never forward caller-supplied bank, auth or session headers.
    const headers = new Headers({
      authorization: `Bearer ${service.token}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    })
    const protocol = request.headers["mcp-protocol-version"]
    if (typeof protocol === "string") headers.set("mcp-protocol-version", protocol)
    const response = await fetch(`${service.url}/mcp/moyai-${bank}/`, {
      method: "POST", headers, body: JSON.stringify(request.body),
      redirect: "error", signal: AbortSignal.timeout(120_000),
    }).catch(() => undefined)
    if (!response?.ok) {
      await response?.body?.cancel()
      return reply.code(502).send({ error: "Hindsight is unavailable." })
    }
    reply.header("cache-control", "no-store")
    reply.type(response.headers.get("content-type") ?? "application/json")
    return reply.code(response.status).send(response.body)
  })
}

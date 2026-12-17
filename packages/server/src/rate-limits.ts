import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { getRequestUser } from "./auth/auth.js"
import type { AppConfig } from "./config.js"
import { PostgresStore, type Store } from "./db/store.js"

const minute = 60_000
const limits = { upload: 60, turn: 120, stream: 1_200, metadata: 2_400 } as const
type Bucket = keyof typeof limits

function bucketFor(request: FastifyRequest): Bucket {
  const path = request.routeOptions.url
  if (request.method === "POST" && path === "/api/uploads") return "upload"
  if (request.method === "POST" && path === "/api/sessions/:id/messages") return "turn"
  if ((request.method === "GET" || request.method === "HEAD") && path === "/api/sessions/:id/events") return "stream"
  return "metadata"
}

export function registerAuthenticatedRateLimits(
  app: FastifyInstance,
  config: AppConfig,
  store: Store,
  limitAnonymous: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>,
) {
  const postgres = store instanceof PostgresStore ? store : undefined
  const local = new Map<string, number>()
  let localWindow = -1
  let cleanup: NodeJS.Timeout | undefined
  if (postgres) {
    app.addHook("onReady", async () => {
      cleanup = setInterval(() => {
        void postgres.pruneRequestBudgets().catch(error => app.log.warn({ err: error }, "Could not prune request budgets"))
      }, minute)
      cleanup.unref()
    })
    app.addHook("onClose", async () => clearInterval(cleanup))
  }

  async function limitUser(user: string, bucket: Bucket, reply: FastifyReply) {
    const max = limits[bucket]
    let retryAfter: number | null
    if (postgres) {
      retryAfter = await postgres.spendRequestBudget(user, bucket, max)
    } else {
      const now = Date.now()
      const window = Math.floor(now / minute)
      if (window !== localWindow) {
        local.clear()
        localWindow = window
      }
      const key = JSON.stringify([user, bucket])
      const count = local.get(key) ?? 0
      const full = !local.has(key) && local.size >= 10_000
      retryAfter = count >= max || full ? Math.ceil((minute - now % minute) / 1000) : null
      if (retryAfter === null) local.set(key, count + 1)
    }
    if (retryAfter !== null) {
      return reply.header("retry-after", retryAfter).code(429).send({ error: "Rate limit exceeded" })
    }
  }

  app.addHook("onRequest", async (request, reply) => {
    const path = request.routeOptions.url ?? request.url.split("?")[0]
    const user = path.startsWith("/api/") && !path.startsWith("/api/internal/") && getRequestUser(request, config)
    if (!user) {
      if (request.routeOptions.config.rateLimit === undefined) await limitAnonymous(request, reply)
      return
    }
    return limitUser(user.subject ?? user.id, bucketFor(request), reply)
  })
  app.addHook("preValidation", async (request, reply) => {
    if (request.method !== "POST" || request.routeOptions.url !== "/api/sessions") return
    const body = request.body as { prompt?: unknown; uploadIds?: unknown } | null
    if (!body?.uploadIds && (typeof body?.prompt !== "string" || !body.prompt.trim())) return
    const user = getRequestUser(request, config)
    if (user) return limitUser(user.subject ?? user.id, "turn", reply)
  })
}

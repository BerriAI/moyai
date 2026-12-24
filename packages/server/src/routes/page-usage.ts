import type { FastifyInstance } from "fastify"
import type pg from "pg"
import { PAGES } from "@moyai/shared"
import { z } from "zod"
import { getRequestUser } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import type { Store } from "../db/store.js"
import { readTelemetryEnabled, recordPageView } from "../telemetry/index.js"

const PageView = z.object({ page: z.enum(PAGES), firstToday: z.boolean() }).strict()

/** Adds one view to today's page totals. Counts nothing when telemetry is off or this deployment can't send it (no `db`). */
export function registerPageUsageRoutes(app: FastifyInstance, config: AppConfig, store: Store, db?: Pick<pg.Pool, "query">): void {
  app.post("/api/usage/page", async (request, reply) => {
    if (!getRequestUser(request, config)) return reply.code(401).send({ error: "Not authenticated" })
    const { page, firstToday } = PageView.parse(request.body)
    if (db && await readTelemetryEnabled(store)) await recordPageView(db as pg.Pool, page, firstToday)
    return reply.code(204).send()
  })
}

import { randomUUID } from "node:crypto"
import type { FastifyInstance } from "fastify"
import {
  CreateSandboxPluginInputSchema,
  InstallGitSandboxPluginInputSchema,
  UpdateSandboxPluginInputSchema,
  sandboxPluginToBlueprint,
} from "@moyai/shared"
import type { AppConfig } from "../config.js"
import { getRequestUser } from "../auth/auth.js"
import type { SandboxProvider } from "../runtime/opensandbox.js"
import type { SandboxRegistry } from "../runtime/sandbox-registry.js"

function requireAdmin(user: ReturnType<typeof getRequestUser>): { ok: true; id: string } | { ok: false; status: number; error: string } {
  if (!user) return { ok: false, status: 401, error: "Not authenticated" }
  if (user.role !== "admin") return { ok: false, status: 403, error: "Only admins can manage sandbox plugins." }
  return { ok: true, id: user.id }
}

export function registerSandboxRoutes(
  app: FastifyInstance,
  config: AppConfig,
  registry: SandboxRegistry,
  sandboxes: SandboxProvider,
): void {
  app.get("/api/sandboxes", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    await registry.refreshIfStale()
    const isAdmin = user.role === "admin"
    return {
      sandboxes: registry.list({
        teamId: isAdmin ? undefined : user.teamId,
        includeDisabled: isAdmin,
      }),
    }
  })

  app.get<{ Params: { id: string } }>("/api/sandboxes/:id", async (request, reply) => {
    const user = getRequestUser(request, config)
    if (!user) return reply.status(401).send({ error: "Not authenticated" })
    await registry.refreshIfStale()
    const plugin = registry.get(request.params.id)
    if (!plugin) return reply.status(404).send({ error: "Sandbox plugin not found" })
    if (user.role !== "admin") {
      if (!plugin.enabled) return reply.status(404).send({ error: "Sandbox plugin not found" })
      if (plugin.allowedTeamIds?.length && (!user.teamId || !plugin.allowedTeamIds.includes(user.teamId))) {
        return reply.status(404).send({ error: "Sandbox plugin not found" })
      }
    }
    return { sandbox: plugin }
  })

  app.post("/api/admin/sandboxes", async (request, reply) => {
    const auth = requireAdmin(getRequestUser(request, config))
    if (!auth.ok) return reply.status(auth.status).send({ error: auth.error })
    const input = CreateSandboxPluginInputSchema.parse(request.body ?? {})
    const sandbox = await registry.create(input, auth.id)
    return reply.status(201).send({ sandbox })
  })

  app.post("/api/admin/sandboxes/install", async (request, reply) => {
    const auth = requireAdmin(getRequestUser(request, config))
    if (!auth.ok) return reply.status(auth.status).send({ error: auth.error })
    const input = InstallGitSandboxPluginInputSchema.parse(request.body ?? {})
    const sandbox = await registry.installFromGit(input, auth.id)
    return reply.status(201).send({ sandbox })
  })

  app.post<{ Params: { id: string } }>("/api/admin/sandboxes/:id/sync", async (request, reply) => {
    const auth = requireAdmin(getRequestUser(request, config))
    if (!auth.ok) return reply.status(auth.status).send({ error: auth.error })
    const sandbox = await registry.syncFromGit(request.params.id, auth.id)
    return { sandbox }
  })

  app.patch<{ Params: { id: string } }>("/api/admin/sandboxes/:id", async (request, reply) => {
    const auth = requireAdmin(getRequestUser(request, config))
    if (!auth.ok) return reply.status(auth.status).send({ error: auth.error })
    const patch = UpdateSandboxPluginInputSchema.parse(request.body ?? {})
    const sandbox = await registry.update(request.params.id, patch)
    return { sandbox }
  })

  app.delete<{ Params: { id: string }; Querystring: { force?: string } }>("/api/admin/sandboxes/:id", async (request, reply) => {
    const auth = requireAdmin(getRequestUser(request, config))
    if (!auth.ok) return reply.status(auth.status).send({ error: auth.error })
    const force = request.query.force === "true" || request.query.force === "1"
    const ok = await registry.delete(request.params.id, { force })
    return reply.status(ok ? 200 : 404).send({ ok })
  })

  app.post<{ Params: { id: string } }>("/api/admin/sandboxes/:id/test", async (request, reply) => {
    const auth = requireAdmin(getRequestUser(request, config))
    if (!auth.ok) return reply.status(auth.status).send({ error: auth.error })
    await registry.refreshIfStale()
    const plugin = registry.get(request.params.id)
    if (!plugin) return reply.status(404).send({ error: "Sandbox plugin not found" })
    const blueprint = sandboxPluginToBlueprint(plugin)
    const probeSessionId = `probe-${randomUUID()}`
    const started = performance.now()
    const allocated = await sandboxes.allocate(probeSessionId, blueprint, AbortSignal.timeout(60_000))
    try {
      const activity = await sandboxes.checkActivity(allocated.endpoint, allocated.headers)
      return {
        ok: true,
        sandboxId: allocated.sandboxId,
        imageRef: blueprint.imageRef,
        profile: allocated.profile,
        durationMs: Math.round(performance.now() - started),
        canStartTurn: activity.canStartTurn ?? activity.canRelease,
      }
    } finally {
      await sandboxes.release(allocated.sandboxId, allocated.endpoint, probeSessionId).catch(() => {})
    }
  })
}

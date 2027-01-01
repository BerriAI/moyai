import type { FastifyInstance } from "fastify"
import { InstallMoyaiPluginInputSchema } from "@moyai/shared"
import type { AppConfig } from "../config.js"
import { getRequestUser } from "../auth/auth.js"
import type { PluginHost } from "../runtime/plugin-host.js"

function requireAdmin(user: ReturnType<typeof getRequestUser>): { ok: true; id: string } | { ok: false; status: number; error: string } {
  if (!user) return { ok: false, status: 401, error: "Not authenticated" }
  if (user.role !== "admin") return { ok: false, status: 403, error: "Only admins can manage Moyai plugins." }
  return { ok: true, id: user.id }
}

/** Admin-only: a Moyai plugin runs as server code, so only admins may see or change the list. */
export function registerPluginRoutes(app: FastifyInstance, config: AppConfig, plugins: PluginHost): void {
  app.get("/api/admin/plugins", async (request, reply) => {
    const auth = requireAdmin(getRequestUser(request, config))
    if (!auth.ok) return reply.status(auth.status).send({ error: auth.error })
    const installed = await plugins.list()
    // `load` is null until the server restarts with the plugin installed.
    return { plugins: installed.map(plugin => ({ ...plugin, load: plugins.report(plugin.id) })) }
  })

  app.post("/api/admin/plugins/install", async (request, reply) => {
    const auth = requireAdmin(getRequestUser(request, config))
    if (!auth.ok) return reply.status(auth.status).send({ error: auth.error })
    const input = InstallMoyaiPluginInputSchema.parse(request.body ?? {})
    const plugin = await plugins.install(input, auth.id)
    request.log.info({ actor: auth.id, plugin: plugin.id, repoUrl: plugin.repoUrl, commitSha: plugin.commitSha }, "Moyai plugin installed")
    return reply.status(201).send({ plugin, restartRequired: true })
  })

  app.delete<{ Params: { id: string } }>("/api/admin/plugins/:id", async (request, reply) => {
    const auth = requireAdmin(getRequestUser(request, config))
    if (!auth.ok) return reply.status(auth.status).send({ error: auth.error })
    const ok = await plugins.remove(request.params.id)
    if (ok) request.log.info({ actor: auth.id, plugin: request.params.id }, "Moyai plugin removed")
    return reply.status(ok ? 200 : 404).send({ ok, restartRequired: ok })
  })
}

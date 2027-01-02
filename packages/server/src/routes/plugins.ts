import type { FastifyInstance } from "fastify"
import { InstallMoyaiPluginInputSchema, type InstalledMoyaiPlugin } from "@moyai/shared"
import type { AppConfig } from "../config.js"
import { getRequestUser } from "../auth/auth.js"
import { z } from "zod"
import type { PluginGrants } from "../runtime/plugin-grants.js"
import type { PluginRegistry } from "../runtime/plugin-registry.js"
import { listPluginPanels, pluginPanelsOff } from "./plugin-origin.js"

const ApprovePermissionsInputSchema = z.object({ approved: z.array(z.string()).max(32) }).strict()

// The install time is part of it: a plugin removed and installed again, even at the same commit, is a new install
// that no process has loaded until it restarts. So no replica still running the old one reports or approves the new.
const sameInstall = (a: InstalledMoyaiPlugin, b: InstalledMoyaiPlugin) =>
  a.id === b.id && a.repoUrl === b.repoUrl && a.subpath === b.subpath && a.commitSha === b.commitSha && a.installedAt === b.installedAt

function requireAdmin(user: ReturnType<typeof getRequestUser>): { ok: true; id: string } | { ok: false; status: number; error: string } {
  if (!user) return { ok: false, status: 401, error: "Not authenticated" }
  if (user.role !== "admin") return { ok: false, status: 403, error: "Only admins can manage Moyai plugins." }
  return { ok: true, id: user.id }
}

// The server runs Fastify without a request logger, so these go to the process log like the other server events.
function logChange(message: string, actor: string, plugin: InstalledMoyaiPlugin): void {
  console.log(JSON.stringify({ message, actor, plugin: plugin.id, repoUrl: plugin.repoUrl, commitSha: plugin.commitSha }))
}

/** Admin-only: a Moyai plugin runs as server code, so only admins may see or change the list. */
export function registerPluginRoutes(
  app: FastifyInstance,
  config: AppConfig,
  plugins: PluginRegistry,
  /** The installed records this process loaded from: the same ones its load reports describe. */
  loadedAtStart: () => readonly InstalledMoyaiPlugin[],
  /** Drops what the removed plugin has running in this process that can be dropped at once: its hooks. */
  onRemoved: (id: string) => void = () => {},
  /** What an admin approved for each plugin. Given by the server; a caller without one approves nothing. */
  grants?: PluginGrants,
): void {
  const removedHere = new Set<string>()
  app.get("/api/admin/plugins", async (request, reply) => {
    const auth = requireAdmin(getRequestUser(request, config))
    if (!auth.ok) return reply.status(auth.status).send({ error: auth.error })
    const installed = await plugins.list()
    // `load` is null until the server restarts with this record installed. A report describes the
    // repository, folder and commit that were loaded at start, so it is shown only for that same record.
    const loaded = loadedAtStart()
    const approvedFor = await grants?.reader()
    return {
      // Says why no plugin panel is shown, when that is the case, so an admin is not left guessing.
      panels: { served: pluginPanelsOff(config) === null, message: pluginPanelsOff(config) },
      plugins: installed.map(plugin => {
        const running = loaded.some(was => sameInstall(was, plugin)) && !removedHere.has(plugin.id)
        // What the manifest asks for is known only when this process loaded that commit. A plugin that was
        // skipped, or a commit not loaded yet, has null: unknown, which is not the same as asking for nothing.
        const manifest = running ? plugins.loadedPlugin(plugin.id)?.manifest : undefined
        const requested = manifest ? manifest.permissions ?? [] : null
        return { ...plugin, load: running ? plugins.report(plugin.id) : null, permissions: { requested, approved: approvedFor?.(plugin) ?? [] } }
      }),
    }
  })

  // What the web app draws in the session side panel. Any signed-in person may read it: it names pages and
  // permissions, never data. Outside /api/plugins/, which belongs to the plugins' own routes.
  app.get("/api/plugin-panels", async (request, reply) => {
    if (!getRequestUser(request, config)) return reply.status(401).send({ error: "Not authenticated" })
    return { panels: grants ? await listPluginPanels(config, plugins, grants) : [] }
  })

  // An admin approves what a plugin may have, one pinned commit at a time. Only what its manifest asks for can be approved.
  app.put<{ Params: { id: string } }>("/api/admin/plugins/:id/permissions", async (request, reply) => {
    const auth = requireAdmin(getRequestUser(request, config))
    if (!auth.ok) return reply.status(auth.status).send({ error: auth.error })
    const input = ApprovePermissionsInputSchema.parse(request.body ?? {})
    const plugin = (await plugins.list()).find(installed => installed.id === request.params.id)
    if (!plugin || !grants) return reply.status(404).send({ error: "That plugin is not installed." })
    const loaded = removedHere.has(plugin.id) ? null : plugins.loadedPlugin(plugin.id)
    // The approval is for the manifest the admin can see running. A commit this process has not loaded has none yet.
    if (!loaded || !sameInstall(loaded.plugin, plugin)) {
      return reply.status(409).send({ error: "This server has not loaded that commit of the plugin. Restart it, check the plugin loaded, then approve." })
    }
    const approved = await grants.approve(plugin, loaded.manifest.permissions ?? [], input.approved, auth.id)
    console.log(JSON.stringify({ message: "Moyai plugin permissions approved", actor: auth.id, plugin: plugin.id, commitSha: plugin.commitSha, approved }))
    return { permissions: { requested: loaded.manifest.permissions ?? [], approved } }
  })

  app.post("/api/admin/plugins/install", async (request, reply) => {
    const auth = requireAdmin(getRequestUser(request, config))
    if (!auth.ok) return reply.status(auth.status).send({ error: auth.error })
    const input = InstallMoyaiPluginInputSchema.parse(request.body ?? {})
    const plugin = await plugins.install(input, auth.id)
    logChange("Moyai plugin installed", auth.id, plugin)
    return reply.status(201).send({ plugin, restartRequired: true })
  })

  app.delete<{ Params: { id: string } }>("/api/admin/plugins/:id", async (request, reply) => {
    const auth = requireAdmin(getRequestUser(request, config))
    if (!auth.ok) return reply.status(auth.status).send({ error: auth.error })
    // The approval goes first: if the removal then fails, the plugin is left with less, never with a stale approval.
    await grants?.forget(request.params.id)
    const removed = await plugins.remove(request.params.id)
    if (removed) {
      logChange("Moyai plugin removed", auth.id, removed)
      // Its hooks are gone from this process, so even the same record installed again is not what is running.
      removedHere.add(removed.id)
      onRemoved(removed.id)
    }
    const ok = removed !== null
    return reply.status(ok ? 200 : 404).send({ ok, restartRequired: ok })
  })
}

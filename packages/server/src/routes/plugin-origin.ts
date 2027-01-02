import { realpath, readFile, stat } from "node:fs/promises"
import { extname, join, sep } from "node:path"
import Fastify, { type FastifyInstance } from "fastify"
import { pluginContentPolicy, pluginFrameSdk } from "@moyai/shared"
import { applicationOrigin } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import type { PluginGrants } from "../runtime/plugin-grants.js"
import type { LoadedMoyaiPlugin, PluginRegistry } from "../runtime/plugin-registry.js"

/** The script every plugin page loads first. Moyai serves it; a plugin file of the same name is never read. */
export const PLUGIN_SDK_PATH = "/moyai-plugin.js"
const MAX_FILE_BYTES = 5 * 1024 * 1024
const contentTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".woff2": "font/woff2",
}
// Plain path segments only, none starting with a dot: no "..", no hidden file, nothing encoded.
const plainPath = /^(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)+$/

type Plugins = Pick<PluginRegistry, "loadedIfInstalled">

/** Why no plugin panel can be shown on this server, or null when the operator has set a plugin domain. */
export function pluginPanelsOff(config: AppConfig): string | null {
  return config.pluginDomain ? null
    : "MOYAI_PLUGIN_DOMAIN is not set, so no plugin panel is served or shown. Plugin panels need a domain of their own and are never served from the Moyai address."
}

/**
 * The plugin whose panel may be shown right now, or null. It must be loaded by this process, still
 * installed at that same commit, declare a panel, and have its side panel slot approved by an admin.
 */
export async function framedPlugin(plugins: Plugins, grants: PluginGrants, id: string): Promise<(LoadedMoyaiPlugin & { dir: string }) | null> {
  const loaded = await plugins.loadedIfInstalled(id)
  if (!loaded?.dir || !loaded.manifest.web?.panels.length) return null
  return (await grants.approved(loaded.plugin)).includes("ui.slot:session.sidePanel") ? { ...loaded, dir: loaded.dir } : null
}

/**
 * A server of its own for plugin pages, on its own port, for `<plugin id>.<plugin domain>`. It has no
 * cookie parser, no API and no session: a plugin page is static files under the plugin policy. With no
 * plugin domain there is no such server, and plugin files are not served anywhere else.
 */
export async function createPluginOriginServer(config: AppConfig, plugins: Plugins, grants: PluginGrants): Promise<FastifyInstance | undefined> {
  const domain = config.pluginDomain
  if (!domain) return
  const ui = applicationOrigin(config)
  const host = new URL(ui).hostname
  const overlaps = (a: string, b: string) => a === b || a.endsWith("." + b) || b.endsWith("." + a)
  // The session cookie is host-only, so it is never sent to another host. A plugin domain that contains the
  // UI, or sits under a UI without HTTPS, or shares names with previews, would blur that line.
  if (host === domain || host.endsWith("." + domain) || (domain.endsWith("." + host) && !ui.startsWith("https://"))
      || (config.previewDomain && overlaps(domain, config.previewDomain))) {
    throw new Error("A plugin domain must not contain the Moyai UI or overlap the preview domain. A plugin domain under the UI's own host requires an HTTPS UI.")
  }
  const policy = pluginContentPolicy(ui)
  const sdk = pluginFrameSdk(ui)
  const suffix = "." + domain
  const app = Fastify()

  app.addHook("onRequest", async (_request, reply) => {
    reply.header("content-security-policy", policy).header("x-content-type-options", "nosniff")
      .header("referrer-policy", "no-referrer").header("cache-control", "no-store")
  })
  app.route({
    method: ["GET", "HEAD"], url: "/*",
    handler: async (request, reply) => {
      const hostname = request.hostname.toLowerCase()
      const id = hostname.endsWith(suffix) ? hostname.slice(0, -suffix.length) : ""
      const path = request.url.split("?", 1)[0]!
      const type = contentTypes[extname(path)]
      const plugin = /^[a-z0-9][a-z0-9-]{1,62}$/.test(id) && type && plainPath.test(path) ? await framedPlugin(plugins, grants, id) : null
      if (!plugin) return reply.code(404).send()
      if (path === PLUGIN_SDK_PATH) return reply.type(type!).send(sdk)
      // Only a panel's page and the files beside or below it are public. The plugin's server module is not.
      const open = plugin.manifest.web!.panels.some(({ page }) =>
        path === "/" + page || (page.includes("/") && path.startsWith("/" + page.slice(0, page.lastIndexOf("/") + 1))))
      if (!open) return reply.code(404).send()
      // A link inside the checkout must not lead out of the plugin folder.
      const root = await realpath(plugin.dir)
      const file = await realpath(join(root, path)).catch(() => null)
      if (!file || !file.startsWith(root.endsWith(sep) ? root : root + sep)) return reply.code(404).send()
      const info = await stat(file)
      if (!info.isFile() || info.size > MAX_FILE_BYTES) return reply.code(404).send()
      return reply.type(type!).send(await readFile(file))
    },
  })
  app.setNotFoundHandler((_request, reply) => reply.code(404).send())
  return app
}

import { realpath, readFile, stat } from "node:fs/promises"
import { extname, join, sep } from "node:path"
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify"
import fastifyRateLimit from "@fastify/rate-limit"
import { pluginFrameSdk, pluginPageHeaders } from "@moyai/shared"
import { applicationOrigin } from "../auth/auth.js"
import type { AppConfig } from "../config.js"
import type { PluginGrants } from "../runtime/plugin-grants.js"
import type { LoadedMoyaiPlugin, PluginRegistry } from "../runtime/plugin-registry.js"

/** The script every plugin page loads first. Moyai serves it; a plugin file of the same name is never read. */
export const PLUGIN_SDK_PATH = "/moyai-plugin.js"
const MAX_FILE_BYTES = 5 * 1024 * 1024
/**
 * How many requests one address may make to one plugin's host in a minute. This server has no setting for a
 * trusted proxy, so behind one every visitor arrives from the proxy's address and shares this number. It is
 * sized for that: a panel is a handful of files, so this is over a thousand panel opens a minute for each plugin.
 */
export const PLUGIN_REQUESTS_PER_MINUTE = 6000
const contentTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".woff2": "font/woff2",
}
// Plain path segments only, none starting with a dot: no "..", no hidden file, nothing encoded.
const plainPath = /^(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)+$/

type Plugins = Pick<PluginRegistry, "loadedIfInstalled" | "loadedPlugin" | "list">

/** Why no plugin panel can be shown on this server, or null when the operator has set a plugin domain. */
export function pluginPanelsOff(config: AppConfig): string | null {
  return config.pluginDomain ? null
    : "MOYAI_PLUGIN_DOMAIN is not set, so no plugin panel is served or shown. Plugin panels need a domain of their own and are never served from the Moyai address."
}

/** The origin one plugin's pages are served from. Each plugin has its own. */
export function pluginOrigin(config: AppConfig, id: string): string | null {
  return config.pluginDomain ? `https://${id}.${config.pluginDomain}` : null
}

/**
 * The plugin whose panel may be shown right now, or null. It must be loaded by this process, still
 * installed at that same commit, declare a panel, and have its side panel slot approved by an admin.
 */
export async function framedPlugin(plugins: Plugins, grants: PluginGrants, id: string): Promise<(LoadedMoyaiPlugin & { dir: string; approved: string[] }) | null> {
  const loaded = await plugins.loadedIfInstalled(id)
  if (!loaded?.dir || !loaded.manifest.web?.panels.length) return null
  const approved = await grants.approved(loaded.plugin)
  return approved.includes("ui.slot:session.sidePanel") ? { ...loaded, dir: loaded.dir, approved } : null
}

/** One panel the web app may draw: where its page is, what its manifest asks for and what an admin approved. */
export interface PluginPanelListing {
  plugin: string
  id: string
  title: string
  entry: string
  requested: string[]
  approved: string[]
}

/** Every panel that may be shown right now. Empty when there is no plugin domain: nothing is registered then. */
export async function listPluginPanels(config: AppConfig, plugins: Plugins, grants: PluginGrants): Promise<PluginPanelListing[]> {
  if (!config.pluginDomain) return []
  const panels: PluginPanelListing[] = []
  for (const installed of await plugins.list()) {
    const framed = await framedPlugin(plugins, grants, installed.id)
    for (const panel of framed?.manifest.web?.panels ?? []) {
      panels.push({
        plugin: installed.id, id: panel.id, title: panel.title, entry: `${pluginOrigin(config, installed.id)}/${panel.page}`,
        requested: framed!.manifest.permissions ?? [], approved: framed!.approved,
      })
    }
  }
  return panels
}

/**
 * A server of its own for plugin pages, on its own port, for `<plugin id>.<plugin domain>`. It has no
 * cookie parser, no API and no session: a plugin page is static files under the plugin policy. With no
 * plugin domain there is no such server, and plugin files are not served anywhere else.
 */
export async function createPluginOriginServer(
  config: AppConfig, plugins: Plugins, grants: PluginGrants, requestsPerMinute = PLUGIN_REQUESTS_PER_MINUTE,
): Promise<FastifyInstance | undefined> {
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
  const headers = pluginPageHeaders(ui)
  const sdk = pluginFrameSdk(ui)
  const suffix = "." + domain
  const app = Fastify()

  // Added before the limiter, so a refused request carries the policy too.
  app.addHook("onRequest", async (_request, reply) => { reply.headers(headers) })
  // The plugin a request is for, by its host name. Empty for any other host.
  const pluginOf = (request: FastifyRequest) => {
    const hostname = request.hostname.toLowerCase()
    const id = hostname.endsWith(suffix) ? hostname.slice(0, -suffix.length) : ""
    return /^[a-z0-9][a-z0-9-]{1,62}$/.test(id) ? id : ""
  }
  // Counted per plugin and per address, so one plugin's traffic never locks another plugin out. Only a plugin this
  // server loaded has a count of its own. Every other host name shares one, so made-up names cannot add counters
  // and push a real one out of the limiter's memory.
  await app.register(fastifyRateLimit, {
    max: requestsPerMinute, timeWindow: "1 minute",
    keyGenerator: request => `${plugins.loadedPlugin(pluginOf(request)) ? pluginOf(request) : ""} ${request.ip}`,
  })
  app.route({
    method: ["GET", "HEAD"], url: "/*",
    handler: async (request, reply) => {
      const id = pluginOf(request)
      const path = request.url.split("?", 1)[0]!
      const plugin = id && contentTypes[extname(path)] && plainPath.test(path) ? await framedPlugin(plugins, grants, id) : null
      if (!plugin) return reply.code(404).send()
      if (path === PLUGIN_SDK_PATH) return reply.type(contentTypes[".js"]!).send(sdk)
      // Only a panel's page and the files beside or below it are public: plain names, of a kind a page loads.
      const open = (file: string) => !!contentTypes[extname(file)] && plainPath.test(file) && plugin.manifest.web!.panels.some(({ page }) =>
        file === "/" + page || (page.includes("/") && file.startsWith("/" + page.slice(0, page.lastIndexOf("/") + 1))))
      if (!open(path)) return reply.code(404).send()
      // A link is judged by where it leads. The file it names must itself be public, so a link in a panel's folder
      // cannot hand out a file from elsewhere in the plugin or outside it. The server's own module is never public,
      // even when the manifest keeps it in a panel's folder.
      const root = await realpath(plugin.dir)
      const file = await realpath(join(root, path)).catch(() => null)
      const inside = file?.startsWith(root + sep) ? "/" + file.slice(root.length + 1).split(sep).join("/") : null
      const entry = await realpath(join(root, plugin.manifest.entry)).catch(() => null)
      if (!file || !inside || !open(inside) || file === entry) return reply.code(404).send()
      const info = await stat(file)
      if (!info.isFile() || info.size > MAX_FILE_BYTES) return reply.code(404).send()
      return reply.type(contentTypes[extname(file)]!).send(await readFile(file))
    },
  })
  app.setNotFoundHandler((_request, reply) => reply.code(404).send())
  return app
}

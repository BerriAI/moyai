import type { GatewayMcpServer } from "./integrations.js"
import { mcpOperation } from "./mcp-management.js"

/** The OAuth client an admin registers with the vendor, because the vendor doesn't let the gateway register itself. */
export interface CatalogOAuthClient {
  vendor: string
  /** The vendor's page for creating the client. */
  setupUrl?: string
  /** The gateway's callback, to allow on the client. Shared with admins only. */
  redirectUri?: string
  scopes: string[]
}

/**
 * One well-known connector from the gateway's catalog
 * (GET /v1/mcp/discover?deployment_mode=remote).
 */
export interface CatalogEntry {
  /** Registry slug. Matches installed servers and names the server we create. */
  name: string
  /** Display name, when the gateway publishes one. */
  title?: string
  description?: string
  category?: string
  /** simple-icons slug, e.g. "github". */
  icon?: string
  /** Deployed HTTPS MCP endpoint, when the gateway shares it. */
  url?: string
  /** The gateway published an endpoint, but not one we can show or use (credentials, query, non-HTTPS). */
  urlRejected?: boolean
  /** The entry lists required secrets (env vars) without saying how they are collected. */
  needsCredentials?: boolean
  transport?: string
  authType?: string
  /** Set when an admin must register an OAuth client before anyone can sign in. */
  oauthClient?: CatalogOAuthClient
  /** Tool names the connector is known to expose. */
  tools?: string[]
  /** The gateway already has this connector installed. */
  installed?: boolean
}

/** A catalog entry joined with the installed server and this user's connection state. */
export interface CatalogConnector extends CatalogEntry {
  installed: boolean
  serverId?: string
  userConnection?: GatewayMcpServer["userConnection"]
  authStatus?: GatewayMcpServer["authStatus"]
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined
const text = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : undefined

/** Match servers and catalog entries regardless of case or separators ("Google Drive" ~ "google-drive"). */
export const connectorKey = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "")

// Catalog URLs are shown in the UI. Drop anything that isn't a plain https
// endpoint so credentials or tokens in a URL never reach the browser.
function publicEndpoint(value: unknown): string | undefined {
  const raw = text(value)
  const url = raw ? URL.parse(raw) : null
  if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return undefined
  return url.href
}

const hasItems = (value: unknown) => Array.isArray(value) ? value.length > 0 : Object.keys(record(value) ?? {}).length > 0

function authOf(raw: Record<string, unknown>): string | undefined {
  const type = text(raw.auth_type) ?? text(record(raw.auth)?.type)
  if (type) return type
  if (raw.requires_auth === false) return "none"
  return undefined
}

function oauthClientOf(value: unknown, callback: unknown): CatalogOAuthClient | undefined {
  const client = record(value)
  if (!client) return undefined
  // A vendor's console page, not an endpoint, so a query or fragment is fine.
  const setup = URL.parse(text(client.setup_url) ?? "")
  const setupUrl = setup?.protocol === "https:" && !setup.username && !setup.password ? setup.href : undefined
  const redirect = text(callback)
  const protocol = redirect && URL.parse(redirect)?.protocol
  return {
    vendor: text(client.vendor_name) ?? text(client.vendor) ?? "the vendor",
    ...(setupUrl && { setupUrl }),
    ...((protocol === "https:" || protocol === "http:") && { redirectUri: redirect }),
    scopes: Array.isArray(client.scopes) ? client.scopes.filter((scope): scope is string => Boolean(text(scope))) : [],
  }
}

/**
 * Parses the discover response without trusting its shape: a bare array or an
 * object holding `servers`, `data` or `items`. Returns undefined when the
 * gateway answered with something that isn't a catalog, so callers can fall
 * back to the installed-only view.
 */
export function parseCatalogEntries(raw: unknown): CatalogEntry[] | undefined {
  const rows = Array.isArray(raw) ? raw
    : [record(raw)?.servers, record(raw)?.data, record(raw)?.items].find(Array.isArray)
  if (!Array.isArray(rows)) return undefined
  const seen = new Set<string>()
  const entries: CatalogEntry[] = []
  for (const row of rows) {
    const item = record(row)
    const name = text(item?.name) ?? text(item?.server_name)
    if (!item || !name || seen.has(connectorKey(name))) continue
    seen.add(connectorKey(name))
    const tools = Array.isArray(item.tools)
      ? item.tools.map(tool => typeof tool === "string" ? tool : text(record(tool)?.name)).filter((tool): tool is string => Boolean(tool))
      : undefined
    const url = publicEndpoint(item.url)
    const oauthClient = oauthClientOf(item.oauth_client, record(raw)?.oauth_callback_url)
    entries.push({
      name,
      ...(text(item.title) && { title: text(item.title) }),
      ...(!url && text(item.url) && { urlRejected: true }),
      ...(!authOf(item) && hasItems(item.env_vars) && { needsCredentials: true }),
      ...(text(item.description) && { description: text(item.description) }),
      ...(text(item.category) && { category: text(item.category) }),
      ...(text(item.icon) && { icon: text(item.icon)!.toLowerCase() }),
      ...(url && { url }),
      ...(text(item.transport) && { transport: text(item.transport) }),
      ...(authOf(item) && { authType: authOf(item) }),
      ...(oauthClient && { oauthClient }),
      ...(tools?.length && { tools }),
      ...(item.installed === true && { installed: true }),
    })
  }
  // A nonempty response with no usable rows is a bad shape, not an empty catalog.
  if (rows.length && !entries.length) return undefined
  return entries
}

/**
 * Joins the catalog with the servers installed on the gateway, by name. The
 * installed list is the source of truth for ids and for this user's
 * connection state; the catalog only adds what a server can't say about itself.
 */
export function mergeConnectorCatalog(catalog: CatalogEntry[], installed: GatewayMcpServer[]): CatalogConnector[] {
  const byName = new Map<string, GatewayMcpServer>()
  for (const server of installed) {
    byName.set(connectorKey(server.name), server)
    if (!byName.has(connectorKey(server.id))) byName.set(connectorKey(server.id), server)
  }
  return catalog.map(entry => {
    const server = byName.get(connectorKey(entry.name))
    return {
      ...entry,
      // A gateway that flags an entry installed without listing it to this
      // user (no access) still counts as installed.
      installed: Boolean(server) || entry.installed === true,
      ...(server && { serverId: server.id }),
      ...(server?.userConnection && { userConnection: server.userConnection }),
      ...(server?.authStatus && { authStatus: server.authStatus }),
    }
  })
}

/** Adds the catalog's category and icon to installed servers that lack them. */
export function annotateInstalled(servers: GatewayMcpServer[], catalog: CatalogEntry[]): GatewayMcpServer[] {
  const byName = new Map(catalog.map(entry => [connectorKey(entry.name), entry]))
  return servers.map(server => {
    const entry = byName.get(connectorKey(server.name)) ?? byName.get(connectorKey(server.id))
    if (!entry) return server
    return {
      ...server,
      ...(entry.category && !server.category && { category: entry.category }),
      ...(entry.icon && !server.icon && { icon: entry.icon }),
    }
  })
}

/**
 * The request body that installs a catalog entry. No URL or secret is typed:
 * everything comes from the catalog. Undefined when the entry can't be
 * installed as published (no endpoint, an endpoint or auth method the
 * management API rejects), in which case an admin must add it by hand.
 */
export function catalogInstallServer(entry: CatalogEntry) {
  if (!entry.url) return undefined
  // Required secrets with no declared auth method would install with nothing to collect them.
  if (entry.needsCredentials && !entry.authType) return undefined
  const declared = entry.authType === "oauth" ? "oauth2" : entry.authType
  const auth = ["none", "oauth2", "api_key", "bearer_token", "basic"].find(type => type === declared)
  // An auth method we can't map must not silently install as unauthenticated.
  if (declared && !auth) return undefined
  const server = {
    server_name: entry.name.replace(/[^a-zA-Z0-9_.-]+/g, "_"),
    url: entry.url,
    transport: entry.transport === "sse" ? "sse" as const : "http" as const,
    ...(entry.description && { description: entry.description }),
    ...(auth && { auth_type: auth as "none" | "oauth2" | "api_key" | "bearer_token" | "basic" }),
  }
  return mcpOperation.safeParse({ action: "request", server }).success ? server : undefined
}

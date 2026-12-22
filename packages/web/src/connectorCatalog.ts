import { catalogInstallServer, type CatalogConnector, type GatewayMcpServer } from "@moyai/shared"

export type CardAction =
  | { kind: "add" }
  | { kind: "request" }
  | { kind: "connect" }
  | { kind: "connected" }
  | { kind: "none"; note?: string }

export interface CardState {
  installed: boolean
  action: CardAction
}

const unavailableNote = (connector: Pick<CatalogConnector, "url" | "urlRejected">) => connector.url
  ? "This connector can't be added automatically with the details the gateway shared. Add it by hand."
  : connector.urlRejected
    ? "The gateway's endpoint for this connector can't be used here. It needs a plain HTTPS address. Add it by hand."
    : "The gateway didn't share an endpoint for this connector."

export const connectorTitle = (connector: Pick<CatalogConnector, "name" | "title">) => connector.title ?? connector.name

/**
 * What a card offers this person. `actions` is the gateway management
 * permission list for the signed-in account (undefined when management isn't
 * available, e.g. a shared gateway key).
 */
export function connectorCardState(
  connector: Pick<CatalogConnector, "installed" | "userConnection" | "url" | "urlRejected" | "name" | "authType" | "needsCredentials" | "description" | "transport">,
  actions: readonly string[] | undefined,
): CardState {
  if (connector.installed) {
    // Per-user sign-in: "Connected" once a token exists, otherwise offer Connect.
    if (connector.userConnection === "connected") return { installed: true, action: { kind: "connected" } }
    if (connector.userConnection === "needed") return { installed: true, action: { kind: "connect" } }
    return { installed: true, action: { kind: "none" } }
  }
  if (actions?.includes("create")) {
    return catalogInstallServer(connector)
      ? { installed: false, action: { kind: "add" } }
      : { installed: false, action: { kind: "none", note: unavailableNote(connector) } }
  }
  if (actions?.includes("request")) {
    return catalogInstallServer(connector)
      ? { installed: false, action: { kind: "request" } }
      : { installed: false, action: { kind: "none", note: unavailableNote(connector) } }
  }
  return { installed: false, action: { kind: "none", note: "Ask an admin to add this connector." } }
}

export function actionLabel(action: CardAction): string | undefined {
  switch (action.kind) {
    case "add": return "Add"
    case "request": return "Request"
    case "connect": return "Connect"
    case "connected": return "Connected"
    case "none": return undefined
  }
}

const matches = (query: string, ...fields: (string | undefined)[]) =>
  !query || fields.some(field => field?.toLowerCase().includes(query))

export const OTHER_CATEGORY = "Other"
export const categoryOf = (value?: string) => value?.trim() || OTHER_CATEGORY

export type ConnectorState = "installed" | "available" | "requestable"
export const CONNECTOR_STATES: readonly ConnectorState[] = ["installed", "available", "requestable"]

/** Narrowing shared by the installed list and the catalog. An absent key means "All". */
export interface ConnectorFilter { state?: ConnectorState; auth?: string; category?: string }

export const isConnectorState = (value: unknown): value is ConnectorState => CONNECTOR_STATES.includes(value as ConnectorState)
export const hasFilter = (filter: ConnectorFilter) => Boolean(filter.state || filter.auth || filter.category)

/** Auth filter key: OAuth spellings collapse, a missing type is its own bucket. */
export function authKey(type?: string): string {
  const value = type?.trim().toLowerCase()
  return !value ? "unspecified" : value === "oauth" ? "oauth2" : value
}

/** The state a catalog entry falls under for this person; undefined when it can only be added by hand. */
export function catalogState(connector: Parameters<typeof connectorCardState>[0], actions: readonly string[] | undefined): ConnectorState | undefined {
  const { installed, action } = connectorCardState(connector, actions)
  return installed ? "installed" : action.kind === "add" ? "available" : action.kind === "request" ? "requestable" : undefined
}

const passes = (filter: ConnectorFilter, entry: { category?: string; authType?: string }) =>
  (!filter.category || categoryOf(entry.category) === filter.category) && (!filter.auth || authKey(entry.authType) === filter.auth)

/** Catalog entries still to install, filtered by search text, category, auth and state. */
export function filterCatalog(
  catalog: readonly CatalogConnector[], search: string, filter: ConnectorFilter = {}, actions?: readonly string[],
): CatalogConnector[] {
  const query = search.trim().toLowerCase()
  return catalog.filter(entry => !entry.installed
    && passes(filter, entry)
    && (!filter.state || catalogState(entry, actions) === filter.state)
    && matches(query, entry.name, entry.title, entry.description, entry.category))
}

export function filterInstalled(
  servers: readonly GatewayMcpServer[], search: string, host: (url?: string) => string, filter: ConnectorFilter = {},
): GatewayMcpServer[] {
  const query = search.trim().toLowerCase()
  if (filter.state && filter.state !== "installed") return []
  return servers.filter(server => passes(filter, server)
    && matches(query, server.name, server.description, server.transport, server.category, host(server.url)))
}

export interface Facet { name: string; count: number }
export interface ConnectorFacets { categories: Facet[]; auths: Facet[] }

const tally = (values: string[]): Facet[] => {
  const counts = new Map<string, number>()
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1)
  return [...counts].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
}

/** Category and auth choices across installed servers and catalog entries still to install, largest first. */
export function connectorFacets(servers: readonly GatewayMcpServer[], catalog: readonly CatalogConnector[] = []): ConnectorFacets {
  const entries = [...servers, ...catalog.filter(entry => !entry.installed)]
  return { categories: tally(entries.map(entry => categoryOf(entry.category))), auths: tally(entries.map(entry => authKey(entry.authType))) }
}

/**
 * Drop stored values that can't match anything right now, so they can't leave an empty page: a category or
 * auth no connector has, and Available/Requestable when there is no catalog or no permission to add or request.
 * The stored filter is untouched, so the values apply again once the data arrives.
 */
export function effectiveFilter(filter: ConnectorFilter, facets: ConnectorFacets, catalogStates = true): ConnectorFilter {
  return {
    ...(filter.state && (catalogStates || filter.state === "installed") && { state: filter.state }),
    ...(filter.auth && facets.auths.some(item => item.name === filter.auth) && { auth: filter.auth }),
    ...(filter.category && facets.categories.some(item => item.name === filter.category) && { category: filter.category }),
  }
}

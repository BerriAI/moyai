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

/** Catalog entries still to install, filtered by search text and category chip. */
export function filterCatalog(catalog: readonly CatalogConnector[], search: string, category?: string): CatalogConnector[] {
  const query = search.trim().toLowerCase()
  return catalog.filter(entry => !entry.installed
    && (!category || categoryOf(entry.category) === category)
    && matches(query, entry.name, entry.title, entry.description, entry.category))
}

/** Category chips for the catalog entries still to install, with counts, largest first. */
export function catalogCategories(catalog: readonly CatalogConnector[]): { name: string; count: number }[] {
  const counts = new Map<string, number>()
  for (const entry of catalog) if (!entry.installed) counts.set(categoryOf(entry.category), (counts.get(categoryOf(entry.category)) ?? 0) + 1)
  return [...counts].map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
}

export function filterInstalled(servers: readonly GatewayMcpServer[], search: string, host: (url?: string) => string): GatewayMcpServer[] {
  const query = search.trim().toLowerCase()
  return servers.filter(server => matches(query, server.name, server.description, server.transport, server.category, host(server.url)))
}

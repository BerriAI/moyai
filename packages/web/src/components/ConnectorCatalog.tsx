import React from "react"
import { ExternalLink } from "lucide-react"
import type { CatalogConnector } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { actionLabel, catalogCategories, connectorCardState, filterCatalog } from "../connectorCatalog"
import { installCatalogConnector } from "./ConnectorManagement"
import { useGatewayTask } from "./gatewayActions"
import { ConnectorIcon } from "./Mention"
import { ErrorNotice, ManagementDialog } from "./ManagementUI"

const AUTH_LABELS: Record<string, string> = {
  none: "None", oauth2: "OAuth", oauth: "OAuth", api_key: "API key", bearer_token: "Bearer token", basic: "Basic",
}
export const authLabel = (type?: string) => (type && AUTH_LABELS[type]) || type || "Not specified"
const transportLabel = (type?: string) => type === "sse" ? "Server-sent events" : "Streamable HTTP"

function host(url?: string) {
  try { return url ? new URL(url).host : undefined } catch { return undefined }
}

type Done = (message: string) => void

/** Gateway catalog: search, category chips and one card per connector still to install. */
export function CatalogSection({ catalog, search, actions, open, done }: {
  catalog: CatalogConnector[]; search: string; actions: readonly string[] | undefined
  open: (name: string) => void; done: Done
}) {
  const [category, setCategory] = React.useState<string>()
  const { busy, error, run } = useGatewayTask()
  const [pending, setPending] = React.useState<string>()
  const categories = catalogCategories(catalog)
  // A category that emptied out after an install must not leave an empty page.
  const active = categories.some(item => item.name === category) ? category : undefined
  const entries = filterCatalog(catalog, search, active)
  const request = !actions?.includes("create")
  const install = (entry: CatalogConnector) => { setPending(entry.name); void run(async () => {
    await installCatalogConnector(entry, request)
    done(request ? `Requested ${entry.name}. An admin will review it.` : `Added ${entry.name}. Connect your account to use it.`)
  }) }
  return <section aria-label="Catalog" className="connector-catalog">
    <h2 className="connector-heading">Catalog <span className="management-muted">{entries.length}</span></h2>
    <div className="management-filters" role="group" aria-label="Catalog category">
      <button aria-pressed={!active} onClick={() => setCategory(undefined)}>All</button>
      {categories.map(item => <button key={item.name} aria-pressed={active === item.name} onClick={() => setCategory(item.name)}>
        {item.name} <span>{item.count}</span></button>)}
    </div>
    {error && <ErrorNotice>{error}</ErrorNotice>}
    <div className="integration-grid">
      {entries.map(entry => {
        const { action } = connectorCardState(entry, actions)
        const label = actionLabel(action)
        return <div key={entry.name} className="integration-card">
          <button type="button" className="integration-card-main" onClick={() => open(entry.name)}>
            <ConnectorIcon name={entry.name} icon={entry.icon} size={22} />
            <strong>{entry.name}</strong>
            {entry.description && <small>{entry.description}</small>}
          </button>
          {label && <button className="integration-connect" data-state={action.kind} disabled={busy}
            onClick={() => install(entry)}>{busy && pending === entry.name ? "Working…" : action.kind === "add" ? "+ Add" : label}</button>}
        </div>
      })}
      {!entries.length && <p className="management-muted" role="status">
        {search.trim() || active ? "No matching connectors in the catalog."
          : catalog.length ? "Every catalog connector is already installed." : "The gateway's catalog is empty."}
      </p>}
    </div>
  </section>
}

/** Details for a connector that isn't installed yet: endpoint, transport, auth and tools. */
export function CatalogDetail({ connector, actions, close, done }: {
  connector: CatalogConnector; actions: readonly string[] | undefined; close: () => void; done: Done
}) {
  const { busy, error, run } = useGatewayTask()
  const { action } = connectorCardState(connector, actions)
  const request = action.kind === "request"
  return <ManagementDialog open title={connector.name} description={connector.description}
    onOpenChange={open => { if (!open && !busy) close() }}
    footer={(action.kind === "add" || request) ? <Button disabled={busy} onClick={() => void run(async () => {
      await installCatalogConnector(connector, request)
      done(request ? `Requested ${connector.name}. An admin will review it.` : `Added ${connector.name}. Connect your account to use it.`)
    })}>{busy ? "Working…" : request ? "Request" : "Add connector"}</Button> : undefined}>
    <div className="integration-details">
      {error && <ErrorNotice>{error}</ErrorNotice>}
      {action.kind === "none" && action.note && <p className="management-muted">{action.note}</p>}
      <dl>
        {connector.category && <div><dt>Category</dt><dd>{connector.category}</dd></div>}
        <div><dt>Endpoint</dt><dd>{connector.url ? <a className="integration-doc-link" href={connector.url} target="_blank" rel="noreferrer">
          {host(connector.url)}<ExternalLink size={13} /></a> : "Managed by your gateway"}</dd></div>
        <div><dt>Transport</dt><dd>{transportLabel(connector.transport)}</dd></div>
        <div><dt>Auth</dt><dd>{authLabel(connector.authType)}{connector.authType && connector.authType !== "none" && " · each person connects their own account"}</dd></div>
      </dl>
      <div>
        <strong>Tools</strong>
        {connector.tools?.length
          ? <ul className="connector-tools">{connector.tools.map(tool => <li key={tool}><code>{tool}</code></li>)}</ul>
          : <p className="management-muted">The gateway doesn't list tools until the connector is added.</p>}
      </div>
    </div>
  </ManagementDialog>
}

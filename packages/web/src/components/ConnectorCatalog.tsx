import React from "react"
import { ExternalLink } from "lucide-react"
import type { CatalogConnector } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { actionLabel, catalogCategories, connectorCardState, connectorTitle, filterCatalog } from "../connectorCatalog"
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

/** Shared by the catalog cards and the detail dialog so one connector can't be submitted twice. */
export function useCatalogInstall(actions: readonly string[] | undefined) {
  const { busy, error, run } = useGatewayTask()
  const [pending, setPending] = React.useState<string>()
  const request = !actions?.includes("create")
  return { busy, error, pending, install: (entry: CatalogConnector, done: Done) => {
    setPending(entry.name)
    void run(async () => {
      await installCatalogConnector(entry, request)
      done(request ? `Requested ${connectorTitle(entry)}. An admin will review it.`
        : `Added ${connectorTitle(entry)}. ${entry.oauthClient ? "Set it up next so people can connect." : "Connect your account to use it."}`)
    })
  } }
}
type Installer = ReturnType<typeof useCatalogInstall>

/** Gateway catalog: search, category chips and one card per connector still to install. */
export function CatalogSection({ catalog, search, actions, open, installer, done }: {
  catalog: CatalogConnector[]; search: string; actions: readonly string[] | undefined
  open: (name: string) => void; installer: Installer; done: Done
}) {
  const [category, setCategory] = React.useState<string>()
  const { busy, error, pending, install } = installer
  const categories = catalogCategories(catalog)
  // A category that emptied out after an install must not leave an empty page.
  const active = categories.some(item => item.name === category) ? category : undefined
  const entries = filterCatalog(catalog, search, active)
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
            <strong>{connectorTitle(entry)}</strong>
            {entry.description && <small>{entry.description}</small>}
            {entry.oauthClient && <small>Needs admin setup</small>}
          </button>
          {label && <button className="integration-connect" data-state={action.kind} disabled={busy}
            onClick={() => install(entry, done)}>{busy && pending === entry.name ? "Working…" : action.kind === "add" ? "+ Add" : label}</button>}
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
export function CatalogDetail({ connector, actions, installer, close, done }: {
  connector: CatalogConnector; actions: readonly string[] | undefined; installer: Installer; close: () => void; done: Done
}) {
  const { error, pending, install } = installer
  // The install task is shared; only this connector's own attempt locks or fails the dialog.
  const busy = installer.busy && pending === connector.name
  const failure = pending === connector.name ? error : ""
  const { action } = connectorCardState(connector, actions)
  const request = action.kind === "request"
  return <ManagementDialog open title={connectorTitle(connector)} description={connector.description}
    onOpenChange={open => { if (!open && !busy) close() }}
    footer={(action.kind === "add" || request) ? <Button disabled={installer.busy} onClick={() => install(connector, done)}>{busy ? "Working…" : request ? "Request" : "Add connector"}</Button> : undefined}>
    <div className="integration-details">
      {failure && <ErrorNotice>{failure}</ErrorNotice>}
      {action.kind === "none" && action.note && <p className="management-muted">{action.note}</p>}
      {connector.oauthClient && <p className="management-muted">After it's added, an admin needs to create an OAuth client with {connector.oauthClient.vendor} before anyone can connect.</p>}
      <dl>
        {connector.category && <div><dt>Category</dt><dd>{connector.category}</dd></div>}
        <div><dt>Endpoint</dt><dd>{connector.url ? <a className="integration-doc-link" href={connector.url} target="_blank" rel="noreferrer">
          {host(connector.url)}<ExternalLink size={13} /></a> : connector.urlRejected ? "Not shown" : "Managed by your gateway"}</dd></div>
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

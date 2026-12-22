import React from "react"
import { ExternalLink } from "lucide-react"
import type { CatalogConnector } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { actionLabel, connectorCardState, connectorTitle, hasFilter, type ConnectorFacets, type ConnectorFilter, type ConnectorState } from "../connectorCatalog"
import { installCatalogConnector } from "./ConnectorManagement"
import { useGatewayTask } from "./gatewayActions"
import { ConnectorIcon } from "./Mention"
import { ErrorNotice, ManagementDialog, Select } from "./ManagementUI"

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
      done(request ? `Requested ${connectorTitle(entry)}. An admin will review it.` : `Added ${connectorTitle(entry)}. Connect your account to use it.`)
    })
  } }
}
type Installer = ReturnType<typeof useCatalogInstall>

const STATE_LABELS: Record<ConnectorState, string> = { installed: "Installed", available: "Available", requestable: "Requestable" }

/**
 * Search-adjacent filters for every connector on the page: state, auth type and category,
 * with a result count and a way back to everything. The URL holds the values.
 */
export function ConnectorFilterBar({ filter, onChange, facets, catalogStates, shown, total, clear }: {
  filter: ConnectorFilter; onChange: (patch: Partial<ConnectorFilter>) => void; facets: ConnectorFacets
  catalogStates: boolean; shown: number; total: number; clear: () => void
}) {
  const set = onChange
  return <div className="connector-filters">
    <div className="management-filters" role="group" aria-label="Connector state">
      <button aria-pressed={!filter.state} onClick={() => set({ state: undefined })}>All</button>
      {(Object.keys(STATE_LABELS) as ConnectorState[]).map(state => {
        const unavailable = !catalogStates && state !== "installed"
        return <button key={state} aria-pressed={filter.state === state} disabled={unavailable}
          title={unavailable ? "Needs the gateway catalog and permission to add or request connectors" : undefined}
          onClick={() => set({ state })}>{STATE_LABELS[state]}</button>
      })}
      <Select aria-label="Auth type" value={filter.auth ?? ""} onChange={event => set({ auth: event.target.value || undefined })}>
        <option value="">Any auth</option>
        {facets.auths.map(item => <option key={item.name} value={item.name}>{authLabel(item.name === "unspecified" ? undefined : item.name)} ({item.count})</option>)}
      </Select>
    </div>
    {facets.categories.length > 0 && <div className="management-filters" role="group" aria-label="Connector category">
      <button aria-pressed={!filter.category} onClick={() => set({ category: undefined })}>All categories</button>
      {facets.categories.map(item => <button key={item.name} aria-pressed={filter.category === item.name} onClick={() => set({ category: item.name })}>
        {item.name} <span>{item.count}</span></button>)}
    </div>}
    <div className="connector-filter-summary">
      <span className="management-muted" role="status">{shown === total ? `${total} connectors` : `${shown} of ${total} connectors`}</span>
      {hasFilter(filter) && <Button variant="ghost" size="sm" onClick={clear}>Clear filters</Button>}
    </div>
  </div>
}

/** Gateway catalog: one card per connector still to install, already narrowed by the filter bar. */
export function CatalogSection({ entries, catalogSize, narrowed, actions, open, installer, done, clear }: {
  entries: CatalogConnector[]; catalogSize: number; narrowed: boolean; actions: readonly string[] | undefined
  open: (name: string) => void; installer: Installer; done: Done; clear: () => void
}) {
  const { busy, error, pending, install } = installer
  return <section aria-label="Catalog" className="connector-catalog">
    <h2 className="connector-heading">Catalog <span className="management-muted">{entries.length}</span></h2>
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
          </button>
          {label && <button className="integration-connect" data-state={action.kind} disabled={busy}
            onClick={() => install(entry, done)}>{busy && pending === entry.name ? "Working…" : action.kind === "add" ? "+ Add" : label}</button>}
        </div>
      })}
      {!entries.length && <p className="management-muted" role="status">
        {narrowed ? <>No matching connectors in the catalog. <Button variant="link" onClick={clear}>Clear filters</Button></>
          : catalogSize ? "Every catalog connector is already installed." : "The gateway's catalog is empty."}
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

/** Shown in place of the catalog when the gateway can't provide one, so its absence isn't silent. */
export function CatalogUnavailable() {
  return <section aria-label="Catalog" className="connector-catalog">
    <h2 className="connector-heading">Catalog</h2>
    <p className="management-muted" role="status">
      The connector catalog isn't available. Your gateway may not support it yet, or it isn't shared with this account.
      Installed connectors are listed above; ask an admin or add one on the gateway.
    </p>
  </section>
}

import React from "react"
import { ConnectorControls, ConnectorEditor, ConnectorReviews } from "./ConnectorManagement"
import { useGatewayActions } from "./gatewayActions"
import { Check, ChevronRight, ExternalLink, Github, Hash, Plus, RefreshCw, Webhook } from "lucide-react"
import type { Automation, CatalogConnector, GatewayMcpServer, IntegrationProvider } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api, type TriggerStatus } from "../v2-api"
import type { IntegrationCategory } from "../appRoute"
import { ConnectorIcon } from "./Mention"
import { CopyValue, ErrorNotice, ManagementDialog, PanelHeader, SearchField, errorMessage } from "./ManagementUI"
import "./integrations.css"
import { SlackAccess } from "./SlackAccount"
import { CatalogDetail, CatalogSection, CatalogUnavailable, ConnectorFilterBar, authLabel, useCatalogInstall } from "./ConnectorCatalog"
import { connectorKey } from "@moyai/shared"
import { connectorFacets, effectiveFilter, filterCatalog, filterInstalled, type ConnectorFilter } from "../connectorCatalog"
import { ChatSurfaceAccess } from "./ChatSurfaceAccount"

const MCP_DOCS = "https://docs.litellm.ai/docs/mcp"
const SLACK_DOCS = "https://docs.slack.dev/apis/events-api/using-http-request-urls/"
const SLACK_SIGNATURE_DOCS = "https://docs.slack.dev/authentication/verifying-requests-from-slack/"

const TRIGGERS = [
  { provider: "slack", name: "Slack mentions", description: "Run legacy Slack automations when someone mentions the app.", icon: Hash },
  { provider: "webhook", name: "Webhooks", description: "Run bot tasks from an HTTP request.", icon: Webhook },
] as const

// Registry URLs can contain credentials. Show their host without echoing secrets.
function endpointHost(value?: string): string {
  if (!value) return "Managed by your gateway"
  try {
    return new URL(value).host || "Managed by your gateway"
  } catch {
    return "Managed by your gateway"
  }
}

// Merge into the stored filter, not the effective one: values hidden while data loads must survive a click.
const withPatch = (stored: ConnectorFilter, patch: Partial<ConnectorFilter>): ConnectorFilter => {
  const next = { ...stored, ...patch }
  for (const key of ["state", "auth", "category"] as const) if (!next[key]) delete next[key]
  return next
}

interface IntegrationsPanelProps {
  query: string
  category: IntegrationCategory
  filter: ConnectorFilter
  onFilterChange: (filter: ConnectorFilter, query?: string) => void
  onQueryChange: (query: string) => void
  onCategoryChange: (category: IntegrationCategory, options?: { clearQuery: boolean }) => void
  onOpenGitHubSettings: () => void
  gatewaySignIn?: boolean
  onOpenSlackSettings?: () => void
}

export function IntegrationsPanel({
  query, category, filter: storedFilter, onFilterChange, onQueryChange, onCategoryChange, onOpenGitHubSettings, gatewaySignIn, onOpenSlackSettings,
}: IntegrationsPanelProps) {
  const actions = useGatewayActions()?.mcp
  const [dialog, show] = React.useState<"add" | "edit" | "requests">()
  const [notice, setNotice] = React.useState("")
  const done = (message: string) => {
    setNotice(message)
    show(undefined)
    setSelectedId(null)
    setCatalogName(undefined)
    onCategoryChange("connectors", { clearQuery: true })
    void refreshTools()
  }
  // A card install can finish after the user opened another dialog; report it without closing that one.
  // Clear the search and filters too: the new server is listed by slug, which the typed title may not match,
  // and an Available or Requestable filter would now hide it.
  // Go through a ref: the install outlives the click, so a captured callback would restore a stale route,
  // and after the user leaves this page the search is not ours to clear.
  const latestFilterChange = React.useRef(onFilterChange)
  latestFilterChange.current = onFilterChange
  const mounted = React.useRef(true)
  // Layout effect: its cleanup runs in the commit that removes the panel, not later like a passive effect.
  React.useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const installed = (message: string) => {
    setNotice(message)
    if (mounted.current) latestFilterChange.current({}, "")
    void refreshTools()
  }
  // One install at a time across the catalog cards and the detail dialog.
  const installer = useCatalogInstall(actions)
  const [mcps, setMcps] = React.useState<GatewayMcpServer[]>([])
  // Undefined when the gateway has no catalog: the page then shows installed servers only.
  const [catalog, setCatalog] = React.useState<CatalogConnector[]>()
  const [catalogName, setCatalogName] = React.useState<string>()
  const [dashboardUrl, setDashboardUrl] = React.useState<string>()
  const [connectUrl, setConnectUrl] = React.useState<string>()
  const [automations, setAutomations] = React.useState<Automation[]>([])
  const [triggerStatus, setTriggerStatus] = React.useState<TriggerStatus | null>(null)
  const [toolsLoading, setToolsLoading] = React.useState(true)
  const [triggersLoading, setTriggersLoading] = React.useState(true)
  const [toolsError, setToolsError] = React.useState("")
  const [triggersError, setTriggersError] = React.useState("")
  const [selectedId, setSelectedId] = React.useState<string | null>(null)
  const selectedServer = mcps.find(server => server.id === selectedId)
  React.useEffect(() => {
    if (dialog === "edit" && !toolsLoading && !selectedServer) {
      show(undefined)
      setSelectedId(null)
    }
  }, [dialog, toolsLoading, selectedServer])
  const canSaveKey = actions?.includes("disconnect")
  const connectionLink = (server: GatewayMcpServer) => server.authStatus && server.authStatus !== "connected"
    ? `/api/integrations/connectors/${encodeURIComponent(server.id)}/oauth/start`
    : connectUrl
  const [selectedTrigger, setSelectedTrigger] = React.useState<IntegrationProvider | null>(null)
  const [gatewayGuideOpen, setGatewayGuideOpen] = React.useState(false)
  const toolsRequest = React.useRef(0)
  const triggersRequest = React.useRef(0)

  const refreshTools = React.useCallback(async () => {
    const request = ++toolsRequest.current
    setToolsLoading(true)
    setToolsError("")
    try {
      const gateway = await api.listGatewayMcps()
      if (request !== toolsRequest.current) return
      setMcps(gateway.mcps)
      setCatalog(gateway.catalog)
      setDashboardUrl(gateway.dashboardUrl)
      setConnectUrl(gateway.connectUrl)
    } catch (error) {
      if (request === toolsRequest.current) setToolsError(errorMessage(error))
    } finally {
      if (request === toolsRequest.current) setToolsLoading(false)
    }
  }, [])

  const refreshTriggers = React.useCallback(async () => {
    const request = ++triggersRequest.current
    setTriggersLoading(true)
    setTriggersError("")
    try {
      const [result, status] = await Promise.all([api.listAutomations(), api.triggerStatus()])
      if (request === triggersRequest.current) {
        setAutomations(result.automations)
        setTriggerStatus(status)
      }
    } catch (error) {
      if (request === triggersRequest.current) setTriggersError(errorMessage(error))
    } finally {
      if (request === triggersRequest.current) setTriggersLoading(false)
    }
  }, [])

  React.useEffect(() => {
    void refreshTools()
    void refreshTriggers()
    return () => { toolsRequest.current++; triggersRequest.current++ }
  }, [refreshTools, refreshTriggers])

  React.useEffect(() => {
    const onFocus = () => { if (mcps.some(server => server.userConnection === "needed")) void refreshTools() }
    window.addEventListener("focus", onFocus)
    return () => window.removeEventListener("focus", onFocus)
  }, [mcps, refreshTools])

  const search = query.trim().toLowerCase()
  const facets = connectorFacets(mcps, catalog)
  // Available and Requestable need both the catalog and the permission list; either may be missing or still loading.
  const catalogStates = Boolean(catalog && actions)
  const filter = effectiveFilter(storedFilter, facets, catalogStates)
  const visibleServers = filterInstalled(mcps, search, endpointHost, filter)
  const visibleCatalog = catalog ? filterCatalog(catalog, search, filter, actions) : []
  const catalogUnavailable = !catalog && !toolsLoading && !toolsError
  const totalConnectors = mcps.length + (catalog?.filter(entry => !entry.installed).length ?? 0)
  const clearFilters = () => onFilterChange({}, "")
  const catalogEntry = catalogName ? catalog?.find(entry => connectorKey(entry.name) === connectorKey(catalogName)) : undefined
  const trigger = TRIGGERS.find((item) => item.provider === selectedTrigger)
  const matchingAutomations = automations.filter((item) => item.triggerType === "webhook" && item.webhookProvider === selectedTrigger)
  const enabledAutomations = matchingAutomations.filter((item) => item.enabled)
  const selectedStatus = !triggersLoading && !triggersError ? triggerStatus?.triggers.find((item) => item.provider === selectedTrigger) : undefined
  const endpoint = selectedStatus?.endpoint || ""
  const webhookExample = `curl --request POST '${endpoint.replace(/'/g, "'\\''")}' \\\n  --header 'Content-Type: application/json' \\\n  --header 'Authorization: Bearer <MOYAI_WEBHOOK_SECRET>' \\\n  --header 'x-webhook-id: your-unique-event-id' \\\n  --data '{"event":"deployment.completed","project":"my-project"}'`

  const connectors = category === "connectors"
  const refreshing = connectors ? toolsLoading : triggersLoading
  const refresh = connectors ? refreshTools : refreshTriggers
  const problem = connectors ? toolsError : triggersError

  return <div className="management-panel">
    <div className="panel-content">
      <PanelHeader title="Integrations">
        <Button variant="ghost" size="icon" title="Refresh" aria-label="Refresh integrations"
          onClick={() => void refresh()} disabled={refreshing}><RefreshCw className={refreshing ? "spinning" : undefined} /></Button>
        {actions?.includes("submissions") && <Button variant="outline" onClick={() => show("requests")}>Requests</Button>}
        {actions ? (actions.includes("create") || actions.includes("request")) && <Button onClick={() => show("add")}>
          <Plus />{actions.includes("create") ? "Add connector" : "Request connector"}</Button>
          : <Button onClick={() => setGatewayGuideOpen(true)}><Plus />Add connector</Button>}
      </PanelHeader>
      <div>
        <button className="management-row integration-link" onClick={onOpenGitHubSettings}>
          <Github size={21} /><span className="management-row-copy"><strong>GitHub</strong><small>Manage repository access in Settings</small></span>
          <ChevronRight size={16} />
        </button>
        <SlackAccess allowToolChoice={gatewaySignIn} onSetup={onOpenSlackSettings} />
        <ChatSurfaceAccess surface="teams" name="Microsoft Teams" allowToolChoice={gatewaySignIn} />
      </div>
      <div className="management-filters" role="group" aria-label="Integration type">
        <button aria-pressed={connectors} onClick={() => onCategoryChange("connectors")}>Connectors</button>
        <button aria-pressed={!connectors} onClick={() => onCategoryChange("triggers")}>Automation triggers</button>
      </div>
      {notice && <p className="management-muted" role="status">{notice}</p>}
      {actions && dialog === "requests" && <ConnectorReviews done={done} close={() => show(undefined)} canReview={actions.includes("approve")} />}
      {actions && (dialog === "add" || (dialog === "edit" && selectedServer)) && <ConnectorEditor
        server={dialog === "edit" ? selectedServer : undefined} request={!actions.includes("create")} done={done} close={() => show(undefined)} />}
      {problem && <ErrorNotice>{problem}<Button variant="ghost" onClick={() => void refresh()}>Retry</Button></ErrorNotice>}
      {connectors ? <>
        <div className="management-toolbar">
          <SearchField value={query} onChange={onQueryChange} placeholder="Search connectors" />
          <span className="management-muted">Type @ in chat</span>
        </div>
        <ConnectorFilterBar filter={filter} facets={facets} catalogStates={catalogStates}
          onChange={patch => onFilterChange(withPatch(storedFilter, patch))}
          shown={visibleServers.length + visibleCatalog.length} total={totalConnectors} clear={clearFilters} />
        {catalog && <h2 className="connector-heading">Your connectors <span className="management-muted">{visibleServers.length}</span></h2>}
        <section aria-label="Connectors" className="integration-grid" style={catalog ? { marginTop: 0 } : undefined}>
          {visibleServers.map(server => <div key={server.id} className="integration-card">
            <button type="button" className="integration-card-main" onClick={() => setSelectedId(server.id)}>
              <ConnectorIcon name={server.name} logoUrl={server.logoUrl} icon={server.icon} size={22} />
              <strong>{server.name}</strong>
              {server.description && <small>{server.description}</small>}
            </button>
            {server.byok && canSaveKey ? <button className="integration-connect" onClick={() => setSelectedId(server.id)}>{server.userConnection === "connected" ? "Connected" : "Connect"}</button> : server.userConnection && (connectionLink(server)
              ? <a className="integration-connect" data-state={server.userConnection} href={connectionLink(server)} target="_blank" rel="noreferrer">
                {server.userConnection === "needed" ? "Connect" : "Connected"}<ExternalLink size={13} /></a>
              : server.userConnection === "needed" && <span className="integration-connect" data-state="needed">Connect on gateway</span>)}
          </div>)}
          {!visibleServers.length && !problem && <p className="management-muted" role="status">
            {toolsLoading ? "Loading connectors…" : search || filter.state || filter.auth || filter.category ? "No matching connectors." : catalog ? "Nothing installed yet. Add one from the catalog below." : "No MCP servers available to this account."}
          </p>}
        </section>
        {catalog && filter.state !== "installed" && <CatalogSection entries={visibleCatalog} catalogSize={catalog.length} narrowed={Boolean(search || filter.state || filter.auth || filter.category)}
          actions={actions} open={setCatalogName} installer={installer} done={installed} clear={clearFilters} />}
        {catalogUnavailable && <CatalogUnavailable />}
      </> : <section aria-label="Automation triggers">
        {TRIGGERS.map(({ provider, name, description, icon: Icon }) => {
          const count = automations.filter(a => a.enabled && a.triggerType === "webhook" && a.webhookProvider === provider).length
          const status = triggerStatus?.triggers.find(item => item.provider === provider)
          return <button key={provider} className="management-row integration-link" onClick={() => setSelectedTrigger(provider)}>
            <Icon size={19} />
            <span className="management-row-copy"><strong>{name}</strong><small>{description}</small></span>
            <span className="management-status">{triggersLoading ? "Checking…" : triggersError || !status ? "Unavailable"
              : status.configured ? `${count} active` : status.accepting ? "Unverified" : "Setup required"}</span>
            <ChevronRight size={16} />
          </button>
        })}
      </section>}

      <ManagementDialog open={gatewayGuideOpen} onOpenChange={setGatewayGuideOpen} title="Add connector"
        description="Register an MCP server in LiteLLM and give your account or team access."
        footer={<>
          <Button variant="ghost" onClick={() => { setGatewayGuideOpen(false); void refreshTools(); onCategoryChange("connectors", { clearQuery: true }) }}>
            <RefreshCw />Refresh
          </Button>
          <Button asChild><a href={dashboardUrl || MCP_DOCS} target="_blank" rel="noreferrer">
            {dashboardUrl ? "Open MCP servers" : "LiteLLM setup guide"}<ExternalLink />
          </a></Button>
        </>}>
        <p className="management-muted">Return here and refresh after connecting.</p>
      </ManagementDialog>

      {catalogEntry && !catalogEntry.installed && <CatalogDetail connector={catalogEntry} actions={actions} installer={installer}
        close={() => setCatalogName(undefined)} done={message => { done(message); onFilterChange({}, "") }} />}

      <ManagementDialog open={Boolean(selectedServer) && !dialog} onOpenChange={open => { if (!open) setSelectedId(null) }}
        title={selectedServer?.name || "Connector"} description={selectedServer?.description || undefined}
        footer={<>
          {!actions && <Button variant="outline" asChild><a href={dashboardUrl || MCP_DOCS} target="_blank" rel="noreferrer">
            {dashboardUrl ? "Manage in LiteLLM" : "LiteLLM setup guide"}<ExternalLink /></a></Button>}
          {selectedServer?.userConnection && !(canSaveKey && selectedServer.byok) && connectionLink(selectedServer) && <Button asChild>
            <a href={connectionLink(selectedServer)} target="_blank" rel="noreferrer">
              {selectedServer.userConnection === "needed" ? "Connect account" : "Manage connection"}<ExternalLink /></a></Button>}
        </>}>
        {selectedServer && <div className="integration-details">
          {selectedServer.userConnection === "needed" && !(canSaveKey && selectedServer.byok) && <ErrorNotice>
            Your gateway account isn't connected to this server, so its tools are left out of sessions.
            {selectedServer.authStatus === "expired" ? " Your sign-in expired. Connect again to continue."
              : selectedServer.authStatus ? " Choose Connect account to sign in."
              : connectUrl ? " Connect it on the gateway, then refresh." : " Connect it on the gateway's connect page, then refresh."}
          </ErrorNotice>}
          <dl>
            {selectedServer.category && <div><dt>Category</dt><dd>{selectedServer.category}</dd></div>}
            <div><dt>Transport</dt><dd>{selectedServer.transport?.toUpperCase() || "MCP"}</dd></div>
            {selectedServer.authType && <div><dt>Auth</dt><dd>{authLabel(selectedServer.authType)}</dd></div>}
            <div><dt>Host</dt><dd>{endpointHost(selectedServer.url)}</dd></div>
          </dl>
          <CopyValue value={selectedServer.id} label="Server ID" />
          {actions ? <ConnectorControls key={selectedServer.id} actions={actions} server={selectedServer} done={done} refresh={refreshTools} edit={() => show("edit")} />
            : <small>Available tools depend on your harness and LiteLLM permissions.</small>}
        </div>}
      </ManagementDialog>

      <ManagementDialog open={Boolean(trigger)} onOpenChange={open => { if (!open) setSelectedTrigger(null) }}
        title={trigger?.name ?? "Automation trigger"}>
        {trigger && <div className="integration-details">
          {triggersLoading ? <p role="status">Checking verification…</p> : !selectedStatus ?
            <ErrorNotice>Verification unavailable.<Button variant="ghost" onClick={() => void refreshTriggers()}>Retry</Button></ErrorNotice> : <>
              {selectedStatus.configured ? <span className="management-status active"><Check size={16} />Request verification enabled</span>
                : selectedStatus.accepting
                  ? <ErrorNotice>Unsigned events are accepted in development. Configure verification before exposing this endpoint.</ErrorNotice>
                  : <ErrorNotice>Requests are blocked until an administrator configures verification.</ErrorNotice>}
              <CopyValue value={endpoint} label="Request URL" />
            </>}
          {selectedTrigger === "slack" ? <>
            <p>In Slack Event Subscriptions, paste the request URL and subscribe to <code>app_mention</code> with <code>app_mentions:read</code>. Install the app and invite it to a channel.</p>
            <p>Each channel mention runs all active Slack automations. DMs and replies use the workspace bot.</p>
            <a className="integration-doc-link" href={SLACK_DOCS} target="_blank" rel="noreferrer">Slack Events API <ExternalLink size={13} /></a>
          </> : <>
            <p>Add a webhook trigger in a bot's Settings to get a dedicated endpoint (<code>POST /hooks/automations/&lt;id&gt;</code>) and bearer token, shown once at creation. The shared URL below runs legacy webhook automations without a dedicated token. Use a unique <code>x-webhook-id</code> per delivery and reuse it for retries.</p>
            {endpoint && <CopyValue label="Example request" value={webhookExample} multiline />}
          </>}
          <details className="management-details">
            <summary>Deployment setup</summary>
            <p>Allow the public HTTPS hook through your access proxy. Set
              {selectedTrigger === "slack" ? <> <code>SLACK_SIGNING_SECRET</code> to your Slack signing secret</>
                : <> <code>MOYAI_WEBHOOK_SECRET</code> to a random secret shared with your sender</>}, then restart Commit.</p>
            <p><code>MOYAI_PUBLIC_URL</code> sets the request address.</p>
            {selectedTrigger === "slack" && <a className="integration-doc-link" href={SLACK_SIGNATURE_DOCS} target="_blank" rel="noreferrer">
              Verify requests <ExternalLink size={13} /></a>}
          </details>
          {!triggersError && !triggersLoading && <div>
            <strong>{enabledAutomations.length} active</strong>
            {matchingAutomations.map(item => <p key={item.id}>{item.name}{!item.enabled && " · Paused"}</p>)}
          </div>}
        </div>}
      </ManagementDialog>
    </div>
  </div>
}

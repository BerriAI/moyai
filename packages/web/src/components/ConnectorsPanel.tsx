import React from "react"
import { ConnectorControls, ConnectorEditor, ConnectorReviews, ConnectorSetup } from "./ConnectorManagement"
import { useGatewayActions } from "./gatewayActions"
import { ExternalLink, Plus, RefreshCw } from "lucide-react"
import { catalogAudiences, inCatalogScope, type CatalogConnector, type CatalogScopeFilter, type GatewayMcpServer } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { ConnectorIcon } from "./Mention"
import { CopyValue, ErrorNotice, ManagementDialog, PanelHeader, SearchField, errorMessage } from "./ManagementUI"
import "./integrations.css"

import { CatalogDetail, CatalogSection, authLabel, useCatalogInstall } from "./ConnectorCatalog"
import { connectorKey } from "@moyai/shared"
import { filterInstalled } from "../connectorCatalog"
import { ScopeBadge, ScopeToolbar, useCatalogScopes } from "./CatalogScope"
import { canSignInHere, connectorStartPath, useConnectorSignIn } from "./useConnectorSignIn"

const MCP_DOCS = "https://docs.litellm.ai/docs/mcp"
// Registry URLs can contain credentials. Show their host without echoing secrets.
function endpointHost(value?: string): string {
  if (!value) return "Managed by your gateway"
  try {
    return new URL(value).host || "Managed by your gateway"
  } catch {
    return "Managed by your gateway"
  }
}

interface ConnectorsPanelProps {
  query: string
  onQueryChange: (query: string) => void
}

export function ConnectorsPanel({
  query, onQueryChange,
}: ConnectorsPanelProps) {
  const actions = useGatewayActions()?.mcp
  const [dialog, show] = React.useState<"add" | "edit" | "requests" | "setup">()
  const [notice, setNotice] = React.useState("")
  const done = (message: string) => {
    setNotice(message)
    show(undefined)
    setSelectedId(null)
    setCatalogName(undefined)
    if (mounted.current) latestQueryChange.current("")
    void refreshTools()
  }
  // A card install can finish after the user opened another dialog; report it without closing that one.
  // Clear the search too: the new server is listed by slug, which the typed title may not match.
  // Go through a ref: the install outlives the click, so a captured callback would restore a stale route,
  // and after the user leaves this page the search is not ours to clear.
  const latestQueryChange = React.useRef(onQueryChange)
  latestQueryChange.current = onQueryChange
  const mounted = React.useRef(true)
  // Layout effect: its cleanup runs in the commit that removes the panel, not later like a passive effect.
  React.useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const installed = (message: string) => {
    setNotice(message)
    if (mounted.current) latestQueryChange.current("")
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
  const [toolsLoading, setToolsLoading] = React.useState(true)
  const [toolsError, setToolsError] = React.useState("")
  const [selectedId, setSelectedId] = React.useState<string | null>(null)
  const selectedServer = mcps.find(server => server.id === selectedId)
  React.useEffect(() => {
    if ((dialog === "edit" || dialog === "setup") && !toolsLoading && !selectedServer) {
      show(undefined)
      setSelectedId(null)
    }
  }, [dialog, toolsLoading, selectedServer])
  const canSaveKey = actions?.includes("disconnect")
  const connectionLink = (server: GatewayMcpServer) => server.authStatus && server.authStatus !== "connected"
    ? connectorStartPath(server.id)
    : connectUrl
  // Sign in beside the page. A blocked window leaves the link to open in a tab as before.
  // The reloaded status says whether it worked; the window's own report can be missed. Wait on the list
  // itself, not on one reload: a focus change can start a newer reload that replaces it.
  const [signedIn, setSignedIn] = React.useState<string[]>([])
  const signIn = useConnectorSignIn((serverId, waiting) => {
    // Close that connector's details, but leave an open edit or setup form and its unsaved changes alone.
    // A late report finds the person somewhere else, so it closes nothing.
    if (waiting && !dialog) setSelectedId(current => current === serverId ? null : current)
    setSignedIn(ids => ids.includes(serverId) ? ids : [...ids, serverId])
    void refreshTools()
  })
  React.useEffect(() => {
    // A failed reload proves nothing, so keep waiting for one that succeeds.
    if (!signedIn.length || toolsLoading || toolsError) return
    // Drop only the ones checked here; another can be added between this render and the effect.
    setSignedIn(ids => ids.filter(id => !signedIn.includes(id)))
    const names = mcps.filter(item => signedIn.includes(item.id) && item.userConnection === "connected").map(item => item.name)
    if (names.length === 1) setNotice(`${names[0]} connected. Type @${names[0]} in chat to use it.`)
    else if (names.length) setNotice(`${names.join(", ")} connected. Type @ in chat to use them.`)
  }, [signedIn, toolsLoading, toolsError, mcps])
  const signInHere = (server: GatewayMcpServer) => (event: React.MouseEvent) => {
    if (canSignInHere(server) && signIn.start(server.id)) event.preventDefault()
  }
  const connectLabel = (server: GatewayMcpServer) => signIn.pending === server.id ? "Waiting for sign-in…"
    : server.userConnection === "needed" ? "Connect" : "Connected"
  const canSetUp = actions?.includes("update")
  const setUp = (server: GatewayMcpServer) => { setSelectedId(server.id); show("setup") }
  const [gatewayGuideOpen, setGatewayGuideOpen] = React.useState(false)
  const toolsRequest = React.useRef(0)
  const scopes = useCatalogScopes()
  const [filter, setFilter] = React.useState<CatalogScopeFilter>({ scope: "all" })
  // Sharing can change on the gateway with the list, so every reload after the first reads both.
  const refetchScopes = React.useRef(scopes.refetch)
  refetchScopes.current = scopes.refetch

  const refreshTools = React.useCallback(async () => {
    const request = ++toolsRequest.current
    if (request > 1) void refetchScopes.current()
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

  React.useEffect(() => {
    void refreshTools()
    return () => { toolsRequest.current++ }
  }, [refreshTools])

  React.useEffect(() => {
    const onFocus = () => { if (mcps.some(server => server.userConnection === "needed")) void refreshTools() }
    window.addEventListener("focus", onFocus)
    return () => window.removeEventListener("focus", onFocus)
  }, [mcps, refreshTools])

  const search = query.trim().toLowerCase()
  // After a failed read the last answer may be out of date, so nothing is labelled until a retry works.
  const granted = scopes.isError ? undefined : scopes.data?.mcps
  const shared = granted && scopes.data
  const audiencesOf = (server: GatewayMcpServer) => shared
    && catalogAudiences(shared, Object.hasOwn(granted, server.id) ? granted[server.id] : undefined)
  const visibleServers = filterInstalled(mcps, search, endpointHost).filter(server => !shared || inCatalogScope(audiencesOf(server), filter))
  const catalogEntry = catalogName ? catalog?.find(entry => connectorKey(entry.name) === connectorKey(catalogName)) : undefined
  return <div className="management-panel">
    <div className="panel-content">
      <PanelHeader title="MCPs">
        <Button variant="ghost" size="icon" title="Refresh" aria-label="Refresh MCP servers"
          onClick={() => void refreshTools()} disabled={toolsLoading}><RefreshCw className={toolsLoading ? "spinning" : undefined} /></Button>
        {actions?.includes("submissions") && <Button variant="outline" onClick={() => show("requests")}>Requests</Button>}
        {actions ? (actions.includes("create") || actions.includes("request")) && <Button onClick={() => show("add")}>
          <Plus />{actions.includes("create") ? "Add MCP server" : "Request MCP server"}</Button>
          : <Button onClick={() => setGatewayGuideOpen(true)}><Plus />Add MCP server</Button>}
      </PanelHeader>
      {notice && <p className="management-muted" role="status">{notice}</p>}
      {actions && dialog === "requests" && <ConnectorReviews done={done} close={() => show(undefined)} canReview={actions.includes("approve")} />}
      {actions && (dialog === "add" || (dialog === "edit" && selectedServer)) && <ConnectorEditor
        server={dialog === "edit" ? selectedServer : undefined} request={!actions.includes("create")} done={done} close={() => show(undefined)} />}
      {dialog === "setup" && selectedServer && <ConnectorSetup key={selectedServer.id} server={selectedServer}
        client={catalog?.find(entry => entry.name === selectedServer.needsOAuthClient)?.oauthClient} done={done}
        close={() => { show(undefined); setSelectedId(null) }} />}
      {toolsError && <ErrorNotice>{toolsError}<Button variant="ghost" onClick={() => void refreshTools()}>Retry</Button></ErrorNotice>}
      <ScopeToolbar what="MCP servers" filter={shared ? filter : { scope: "all" }} onFilter={setFilter} ready={Boolean(shared)} partial={shared?.complete === false}
        failed={scopes.isError || Boolean(scopes.data && !granted)} retry={() => void scopes.refetch()} hint="Type @ in chat to use one.">
        <SearchField value={query} onChange={onQueryChange} placeholder="Search MCP servers" />
      </ScopeToolbar>
      {catalog && <h2 className="connector-heading">Your MCP servers <span className="management-muted">{visibleServers.length}</span></h2>}
      <section aria-label="MCP servers" className="integration-grid" style={catalog ? { marginTop: 0 } : undefined}>
        {visibleServers.map(server => <div key={server.id} className="integration-card">
          <button type="button" className="integration-card-main" onClick={() => setSelectedId(server.id)}>
            <ConnectorIcon name={server.name} logoUrl={server.logoUrl} icon={server.icon} size={22} />
            <strong>{server.name}</strong>
            {server.description && <small>{server.description}</small>}
            <ScopeBadge audiences={audiencesOf(server)} />
          </button>
          {server.needsOAuthClient ? canSetUp
            ? <button className="integration-connect" data-state="needed" onClick={() => setUp(server)}>Set up</button>
            : <span className="integration-connect" data-state="needed">Waiting on admin</span>
            : server.byok && canSaveKey ? <button className="integration-connect" onClick={() => setSelectedId(server.id)}>{server.userConnection === "connected" ? "Connected" : "Connect"}</button> : server.userConnection && (connectionLink(server)
            ? <a className="integration-connect" data-state={server.userConnection} href={connectionLink(server)} target="_blank" rel="noreferrer"
              aria-busy={signIn.pending === server.id} onClick={signInHere(server)}>
              {connectLabel(server)}{!canSignInHere(server) && <ExternalLink size={13} />}</a>
            : server.userConnection === "needed" && <span className="integration-connect" data-state="needed">Connect on gateway</span>)}
        </div>)}
        {!visibleServers.length && !toolsError && <p className="management-muted" role="status">
          {toolsLoading ? "Loading MCP servers…" : search ? "No matching MCP servers." : mcps.length && filter.scope !== "all" ? (shared?.complete === false ? "No MCP servers are known to be shared this way." : "No MCP servers are shared this way yet.") : catalog ? "Nothing installed yet. Add one from the catalog below." : "No MCP servers available to this account."}
        </p>}
      </section>
      {catalog && <CatalogSection catalog={catalog} search={query} actions={actions} open={setCatalogName} installer={installer} done={installed} />}

      <ManagementDialog open={gatewayGuideOpen} onOpenChange={setGatewayGuideOpen} title="Add MCP server"
        description="Register an MCP server in LiteLLM and give your account or team access."
        footer={<>
          <Button variant="ghost" onClick={() => { setGatewayGuideOpen(false); void refreshTools(); onQueryChange("") }}>
            <RefreshCw />Refresh
          </Button>
          <Button asChild><a href={dashboardUrl || MCP_DOCS} target="_blank" rel="noreferrer">
            {dashboardUrl ? "Open MCP servers" : "LiteLLM setup guide"}<ExternalLink />
          </a></Button>
        </>}>
        <p className="management-muted">Return here and refresh after connecting.</p>
      </ManagementDialog>

      {catalogEntry && !catalogEntry.installed && <CatalogDetail connector={catalogEntry} actions={actions} installer={installer}
        close={() => setCatalogName(undefined)} done={done} />}

      <ManagementDialog open={Boolean(selectedServer) && !dialog} onOpenChange={open => { if (!open) setSelectedId(null) }}
        title={selectedServer?.name || "Connector"} description={selectedServer?.description || undefined}
        footer={<>
          {!actions && <Button variant="outline" asChild><a href={dashboardUrl || MCP_DOCS} target="_blank" rel="noreferrer">
            {dashboardUrl ? "Manage in LiteLLM" : "LiteLLM setup guide"}<ExternalLink /></a></Button>}
          {selectedServer?.needsOAuthClient ? canSetUp && <Button onClick={() => setUp(selectedServer)}>Set up</Button>
            : selectedServer?.userConnection && !(canSaveKey && selectedServer.byok) && connectionLink(selectedServer) && <Button asChild>
            <a href={connectionLink(selectedServer)} target="_blank" rel="noreferrer" onClick={signInHere(selectedServer)}>
              {selectedServer.userConnection === "needed" ? "Connect account" : "Manage connection"}
              {!canSignInHere(selectedServer) && <ExternalLink />}</a></Button>}
        </>}>
        {selectedServer && <div className="integration-details">
          {selectedServer.needsOAuthClient ? <ErrorNotice>
            {canSetUp ? "Nobody can connect yet. Choose Set up to add its OAuth client." : "Nobody can connect yet. A gateway admin needs to add its OAuth client."}
          </ErrorNotice> : selectedServer.userConnection === "needed" && !(canSaveKey && selectedServer.byok) && <ErrorNotice>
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
    </div>
  </div>
}

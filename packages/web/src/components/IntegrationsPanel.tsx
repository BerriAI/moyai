import React from "react"
import { Check, ChevronRight, ExternalLink, Github, Hash, Plus, RefreshCw, Webhook } from "lucide-react"
import { connectorLabel, connectorDetails, ConnectorCatalogSchema, type ConnectorCatalog } from "@moyai/shared"
import { ConnectorSetupDialog, authorizationUrl } from "./ConnectorSetupDialog"
import type { Automation, GatewayMcpServer, IntegrationProvider } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api, type TriggerStatus } from "../v2-api"
import { ConnectorIcon } from "./Mention"
import { CopyValue, ErrorNotice, ManagementDialog, PanelHeader, SearchField, errorMessage } from "./ManagementUI"
import "./integrations.css"
import { SlackAccess } from "./SlackAccount"

const MCP_DOCS = "https://docs.litellm.ai/docs/mcp"
const SLACK_DOCS = "https://docs.slack.dev/apis/events-api/using-http-request-urls/"
const SLACK_SIGNATURE_DOCS = "https://docs.slack.dev/authentication/verifying-requests-from-slack/"

const TRIGGERS = [
  { provider: "slack", name: "Slack mentions", description: "Run automations when someone mentions the app.", icon: Hash },
  { provider: "webhook", name: "Webhooks", description: "Run automations from an HTTP request.", icon: Webhook },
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

interface IntegrationsPanelProps {
  target?: string
  onOpenGitHubSettings: () => void
  gatewaySignIn?: boolean
  onOpenSlackSettings?: () => void
  onCreateAutomation: (provider: IntegrationProvider) => void
}

export function IntegrationsPanel({
  target, onOpenGitHubSettings, gatewaySignIn, onCreateAutomation, onOpenSlackSettings,
}: IntegrationsPanelProps) {
  const [mcps, setMcps] = React.useState<GatewayMcpServer[]>([])
  const [dashboardUrl, setDashboardUrl] = React.useState<string>()
  const [automations, setAutomations] = React.useState<Automation[]>([])
  const [triggerStatus, setTriggerStatus] = React.useState<TriggerStatus | null>(null)
  const [toolsLoading, setToolsLoading] = React.useState(true)
  const [triggersLoading, setTriggersLoading] = React.useState(true)
  const [toolsError, setToolsError] = React.useState("")
  const [triggersError, setTriggersError] = React.useState("")
  const [query, setQuery] = React.useState("")
  const [category, setCategory] = React.useState<"connectors" | "triggers">("connectors")
  const [selectedServer, setSelectedServer] = React.useState<GatewayMcpServer | null>(null)
  const [selectedTrigger, setSelectedTrigger] = React.useState<IntegrationProvider | null>(null)
  const [gatewayGuideOpen, setGatewayGuideOpen] = React.useState(false)
  const [catalog, setCatalog] = React.useState<ConnectorCatalog>()
  const [setup, setSetup] = React.useState<string>()
  const initial = React.useRef(target)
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
      setDashboardUrl(gateway.dashboardUrl)
      const parsed = ConnectorCatalogSchema.safeParse(gateway)
      setCatalog(parsed.data)
      setSelectedServer(current => gateway.mcps.find(item => item.id === current?.id) ?? null)
      const key = initial.current
      initial.current = undefined
      if (key === "dashboard") setGatewayGuideOpen(true)
      else if (key) {
        const server = gateway.mcps.find(item => item.id === key) ??
          gateway.mcps.find(item => connectorLabel(item.name).toLowerCase() === key.toLowerCase() && item.state !== "external")
        if (key.startsWith("share-") && parsed.data?.action !== "configure") return
        if (server) setSelectedServer(server)
        else if (parsed.data && parsed.data.action !== "none") setSetup(key)
        else if (!parsed.data) setGatewayGuideOpen(true)
      }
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
    function resume() { if (selectedServer?.state === "connect" || setup) void refreshTools() }
    window.addEventListener("focus", resume)
    return () => window.removeEventListener("focus", resume)
  }, [refreshTools, selectedServer, setup])

  const search = query.trim().toLowerCase()
  const visibleServers = mcps.filter(server => [server.name, server.description, server.transport, endpointHost(server.url)]
    .some(value => value?.toLowerCase().includes(search)))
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
        {!toolsLoading && !toolsError && catalog?.action !== "none" &&
          <Button onClick={() => catalog ? setSetup("new") : setGatewayGuideOpen(true)}>
            <Plus />{catalog?.action === "request" ? "Request connector" : "Add connector"}
          </Button>}
      </PanelHeader>
      <div>
        <button className="management-row integration-link" onClick={onOpenGitHubSettings}>
          <Github size={21} /><span className="management-row-copy"><strong>GitHub</strong><small>Manage repository access in Settings</small></span>
          <ChevronRight size={16} />
        </button>
        <SlackAccess allowToolChoice={gatewaySignIn} onSetup={onOpenSlackSettings} />
      </div>
      <div className="management-filters" role="group" aria-label="Integration type">
        <button aria-pressed={connectors} onClick={() => setCategory("connectors")}>Connectors</button>
        <button aria-pressed={!connectors} onClick={() => setCategory("triggers")}>Automation triggers</button>
      </div>
      {problem && <ErrorNotice>{problem}<Button variant="ghost" onClick={() => void refresh()}>Retry</Button></ErrorNotice>}
      {connectors ? <>
        <div className="management-toolbar">
          <SearchField value={query} onChange={setQuery} placeholder="Search connectors" />
          <span className="management-muted">Type @ in chat</span>
        </div>
        <section aria-label="Connectors">
          {catalog?.pending.filter(key => connectorLabel(key).toLowerCase().includes(search)).map(key =>
            <div key={key} className="management-row"><ConnectorIcon name={key} />
              <span className="management-row-copy"><strong>{connectorLabel(key)}</strong><small>{connectorDetails(key)}</small></span>
              <span className="management-status">Pending approval</span></div>)}
          {visibleServers.map(server => <button type="button" key={server.id} className="management-row integration-link"
            onClick={() => setSelectedServer(server)}>
            <ConnectorIcon name={server.name} />
            <span className="management-row-copy"><strong>{connectorLabel(server.name)}</strong>
              {connectorDetails(server.name) && <small>{connectorDetails(server.name)}</small>}
              {server.description && <small>{server.description}</small>}
            </span>
            {server.state && <span className="management-status">{server.state === "connected" ? "Connected"
              : server.state === "connect" ? "Connect" : server.state === "external" ? "External sign-in" : "Unavailable"}</span>}
            <ChevronRight size={16} />
          </button>)}
          {!visibleServers.length && !catalog?.pending.length && !problem && <p className="management-muted" role="status">
            {toolsLoading ? "Loading connectors…" : search ? "No matching connectors." : "No MCP servers available to this account."}
          </p>}
        </section>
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

      {setup && catalog && catalog.action !== "none" && <ConnectorSetupDialog catalog={catalog} initial={setup}
        close={() => setSetup(undefined)} refresh={refreshTools} select={setSelectedServer} dashboard={dashboardUrl} />}
      <ManagementDialog open={gatewayGuideOpen} onOpenChange={setGatewayGuideOpen} title="Add connector"
        description="Register an MCP server in LiteLLM and give your account or team access."
        footer={<>
          <Button variant="ghost" onClick={() => { setGatewayGuideOpen(false); void refreshTools(); setCategory("connectors"); setQuery("") }}>
            <RefreshCw />Refresh
          </Button>
          <Button asChild><a href={dashboardUrl || MCP_DOCS} target="_blank" rel="noreferrer">
            {dashboardUrl ? "Open MCP servers" : "LiteLLM setup guide"}<ExternalLink />
          </a></Button>
        </>}>
        <p className="management-muted">Return here and refresh after connecting.</p>
      </ManagementDialog>

      <ManagementDialog open={Boolean(selectedServer)} onOpenChange={open => { if (!open) setSelectedServer(null) }}
        title={connectorLabel(selectedServer?.name || "Connector")} description={selectedServer && connectorDetails(selectedServer.name) || selectedServer?.description || undefined}
        footer={selectedServer?.state === "connect" && dashboardUrl
          ? <Button asChild><a href={authorizationUrl(dashboardUrl, selectedServer.id)} target="_blank" rel="noreferrer">Connect {connectorLabel(selectedServer.name)}<ExternalLink /></a></Button>
          : <Button variant="outline" asChild><a href={dashboardUrl || MCP_DOCS} target="_blank" rel="noreferrer">
          {dashboardUrl ? "View in LiteLLM" : "LiteLLM setup guide"}<ExternalLink /></a></Button>}>
        {selectedServer && <div className="integration-details">
          {selectedServer.state === "connected" && <p>Connected. Type @ in chat to select this connector.</p>}
          {selectedServer.state === "connect" && <p>Sign in on the connector’s Tools tab, then return here.</p>}
          {selectedServer.state === "external" && <p>This connector requires credentials from another client. Ask an admin for a shared or personal connection.</p>}
          {selectedServer.state === "unavailable" && <p>The last gateway health check failed.</p>}
          <dl>
            <div><dt>Transport</dt><dd>{selectedServer.transport?.toUpperCase() || "MCP"}</dd></div>
            {selectedServer.url && <div><dt>Host</dt><dd>{endpointHost(selectedServer.url)}</dd></div>}
          </dl>
          <CopyValue value={selectedServer.id} label="Server ID" />
          <small>Available tools depend on your agent and LiteLLM permissions.</small>
        </div>}
      </ManagementDialog>

      <ManagementDialog open={Boolean(trigger)} onOpenChange={open => { if (!open) setSelectedTrigger(null) }}
        title={trigger?.name ?? "Automation trigger"}
        footer={<Button onClick={() => { if (selectedTrigger) onCreateAutomation(selectedTrigger) }}><Plus />New automation</Button>}>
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
            <p>POST JSON to run all active webhook automations. Use a unique <code>x-webhook-id</code> per delivery and reuse it for retries.</p>
            {endpoint && <CopyValue label="Example request" value={webhookExample} multiline />}
          </>}
          <details className="management-details">
            <summary>Deployment setup</summary>
            <p>Allow the public HTTPS hook through your access proxy. Set
              {selectedTrigger === "slack" ? <> <code>SLACK_SIGNING_SECRET</code> to your Slack signing secret</>
                : <> <code>MOYAI_WEBHOOK_SECRET</code> to a random secret shared with your sender</>}, then restart Moyai.</p>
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

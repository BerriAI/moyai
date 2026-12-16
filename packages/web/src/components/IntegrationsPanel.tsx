import React from "react"
import { ArrowUpRight, Check, Copy, ExternalLink, Hash, Loader2, Plug, Plus, RefreshCw, ShieldAlert, ShieldCheck, Webhook } from "lucide-react"
import type { Automation, GatewayMcpServer, IntegrationProvider } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api, type TriggerStatus } from "../v2-api"
import { ErrorNotice, ManagementDialog, PanelHeader, SearchField } from "./ManagementUI"
import "./integrations.css"
import { GitHubAccess } from "./GitHubAccess"
import { McpServerLogo } from "./McpServerLogo"
import { SlackAccount } from "./SlackAccount"

const MCP_DOCS = "https://docs.litellm.ai/docs/mcp"
const SLACK_DOCS = "https://docs.slack.dev/apis/events-api/using-http-request-urls/"
const SLACK_SIGNATURE_DOCS = "https://docs.slack.dev/authentication/verifying-requests-from-slack/"

const TRIGGERS = [
  { provider: "slack", name: "Slack mentions", description: "Turn a mention of your Slack app into a new agent session.", icon: Hash },
  { provider: "webhook", name: "Webhooks", description: "Start work when another service sends an event to Moyai.", icon: Webhook },
] as const

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Something went wrong. Please try again."
}

// Registry URLs can contain credentials. Show their host without echoing secrets.
function endpointHost(value?: string): string {
  if (!value) return "Managed by your gateway"
  try {
    return new URL(value).host || "Managed by your gateway"
  } catch {
    return "Managed by your gateway"
  }
}

export function CopyValue({ value, label, multiline = false }: { value: string; label: string; multiline?: boolean }) {
  const [copied, setCopied] = React.useState(false)
  const [error, setError] = React.useState("")
  React.useEffect(() => {
    setCopied(false)
    setError("")
  }, [value])
  React.useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 2000)
    return () => window.clearTimeout(timer)
  }, [copied])
  return (
    <div className="integration-copy-field">
      <div className="integration-copy-label"><span>{label}</span>
        <Button type="button" variant="ghost" size="sm" aria-label={`Copy ${label.toLowerCase()}`} onClick={async () => {
          try {
            await navigator.clipboard.writeText(value)
            setCopied(true)
            setError("")
          } catch {
            setError("Could not copy. Select the text below to copy it manually.")
          }
        }}>{copied ? <Check size={13} /> : <Copy size={13} />}{copied ? "Copied" : "Copy"}</Button>
      </div>
      {multiline ? <pre tabIndex={0}>{value}</pre> : <input aria-label={label} readOnly value={value} onFocus={(event) => event.currentTarget.select()} />}
      <span className="integration-copy-feedback" role="status">{error || (copied ? `${label} copied.` : "")}</span>
    </div>
  )
}

export function IntegrationsPanel({ githubReturn, onGitHubReturnHandled, gatewaySignIn = false, onCreateAutomation, onOpenSlackSettings }: { githubReturn?: { result: string | null; error: string | null }; onGitHubReturnHandled?: () => void; gatewaySignIn?: boolean; onCreateAutomation: (provider: IntegrationProvider) => void; onOpenSlackSettings?: () => void }) {
  const [mcps, setMcps] = React.useState<GatewayMcpServer[]>([])
  const [slack, setSlack] = React.useState<Awaited<ReturnType<typeof api.slackBot>> | "error">()
  const [gatewayBaseUrl, setGatewayBaseUrl] = React.useState("")
  const [automations, setAutomations] = React.useState<Automation[]>([])
  const [triggerStatus, setTriggerStatus] = React.useState<TriggerStatus | null>(null)
  const [toolsLoading, setToolsLoading] = React.useState(true)
  const [triggersLoading, setTriggersLoading] = React.useState(true)
  const [toolsError, setToolsError] = React.useState("")
  const [triggersError, setTriggersError] = React.useState("")
  const [query, setQuery] = React.useState("")
  const [category, setCategory] = React.useState<"all" | "connections" | "triggers">("all")
  const [selectedServer, setSelectedServer] = React.useState<GatewayMcpServer | null>(null)
  const [selectedTrigger, setSelectedTrigger] = React.useState<IntegrationProvider | null>(null)
  const [gatewayGuideOpen, setGatewayGuideOpen] = React.useState(false)
  const toolsRequest = React.useRef(0)
  const triggersRequest = React.useRef(0)

  const refreshTools = React.useCallback(async () => {
    const request = ++toolsRequest.current
    setToolsLoading(true)
    setToolsError("")
    const [gateway, bot] = await Promise.allSettled([api.listGatewayMcps(), api.slackBot()])
    if (request !== toolsRequest.current) return
    setToolsLoading(false)
    setSlack(bot.status === "fulfilled" ? bot.value : "error")
    if (gateway.status === "fulfilled") {
      setMcps(gateway.value.mcps)
      setGatewayBaseUrl(gateway.value.gatewayBaseUrl)
    } else {
      setToolsError(errorMessage(gateway.reason))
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

  const search = query.trim().toLowerCase()
  const visibleServers = mcps.filter((server) => [server.name, server.description, server.transport, endpointHost(server.url)].some((value) => value?.toLowerCase().includes(search)))
  const visibleTriggers = TRIGGERS.filter((trigger) => `${trigger.name} ${trigger.description}`.toLowerCase().includes(search))
  const trigger = TRIGGERS.find((item) => item.provider === selectedTrigger)
  const matchingAutomations = automations.filter((item) => item.triggerType === "webhook" && item.webhookProvider === selectedTrigger)
  const enabledAutomations = matchingAutomations.filter((item) => item.enabled)
  const selectedStatus = !triggersLoading && !triggersError ? triggerStatus?.triggers.find((item) => item.provider === selectedTrigger) : undefined
  const endpoint = selectedStatus?.endpoint || ""
  const webhookExample = `curl --request POST '${endpoint.replace(/'/g, "'\\''")}' \\\n  --header 'Content-Type: application/json' \\\n  --header 'Authorization: Bearer <MOYAI_WEBHOOK_SECRET>' \\\n  --header 'x-webhook-id: your-unique-event-id' \\\n  --data '{"event":"deployment.completed","project":"my-project"}'`

  return (
    <div className="management-panel integrations-panel">
      <div className="panel-content">
        <PanelHeader eyebrow="Workspace" title="Integrations" description="Connect the tools your agents use and the events that start their work.">
          <Button variant="outline" onClick={() => { void refreshTools(); void refreshTriggers() }} disabled={toolsLoading || triggersLoading}>
            <RefreshCw size={14} className={toolsLoading || triggersLoading ? "integration-spinning" : ""} /> Refresh
          </Button>
          <Button onClick={() => setGatewayGuideOpen(true)}><Plus size={14} /> Add tool server</Button>
        </PanelHeader>

        <GitHubAccess result={githubReturn?.result} returnError={githubReturn?.error} onReturnHandled={onGitHubReturnHandled} />
        {category !== "triggers" && (slack === "error"
          ? <ErrorNotice>Could not load the Slack workspace. Use Refresh to try again.</ErrorNotice>
          : slack?.bot && slack.workspace
            ? <SlackAccount key={`${slack.workspace}:${slack.bot}`} bot={slack.bot} workspace={slack.workspace} allowToolChoice={gatewaySignIn} />
            : slack?.available && <section className="integration-card" aria-label="Slack">
              <div className="integration-section-header">
                <div className="flex items-center gap-3">
                  <span className="integration-icon integration-icon-slack"><Hash size={19} /></span>
                  <div><h2>Slack</h2><p>{onOpenSlackSettings ? "Connect Slack from workspace settings." : "A workspace admin needs to connect Slack first."}</p></div>
                </div>
                {onOpenSlackSettings && <Button variant="outline" onClick={onOpenSlackSettings}>Open Slack settings <ArrowUpRight size={13} /></Button>}
              </div>
            </section>)}

        <div className="integration-toolbar">
          <div className="integration-filters" aria-label="Integration category">
            {([ ["all", "All"], ["connections", "Connections"], ["triggers", "Triggers"] ] as const).map(([value, label]) => (
              <button type="button" key={value} aria-pressed={category === value} onClick={() => setCategory(value)}>{label}</button>
            ))}
          </div>
          <SearchField value={query} onChange={setQuery} placeholder="Search integrations…" />
        </div>

        {category !== "triggers" && <section className="integration-section" aria-labelledby="integration-connections-heading">
          <div className="integration-section-header">
            <div><h2 id="integration-connections-heading">Connections <span>{mcps.length}</span></h2><p>MCP servers available through your LiteLLM gateway.</p></div>
            {gatewayBaseUrl && <span className="integration-gateway-label"><Plug size={12} /> {endpointHost(gatewayBaseUrl)}</span>}
          </div>
          {toolsError && <ErrorNotice><span>{toolsError}</span><Button variant="outline" size="sm" onClick={() => void refreshTools()}>Retry</Button></ErrorNotice>}
          {toolsLoading && mcps.length === 0 ? <div className="integration-empty" role="status"><Loader2 className="integration-spinning" size={20} /><p>Loading gateway servers…</p></div> : visibleServers.length > 0 ? (
            <div className="integration-grid">
              {visibleServers.map((server) => <button type="button" key={server.id} className="integration-card" onClick={() => setSelectedServer(server)}>
                <div className="integration-card-top"><McpServerLogo server={server} /><span className="integration-status">Registered</span></div>
                <h3>{server.name}</h3>
                <p>{server.description || `Tools managed through ${endpointHost(server.url)}.`}</p>
                <div className="integration-card-footer"><span>{server.transport ? server.transport.toUpperCase() : "MCP"}</span><span>View details <ArrowUpRight size={13} /></span></div>
              </button>)}
            </div>
          ) : !toolsError && <div className="integration-empty"><Plug size={25} /><h3>{search ? "No matching tool servers" : "Bring your tools to Moyai"}</h3><p>{search ? "Try another name or clear your search." : "Add an MCP server in LiteLLM, grant access, then refresh this list."}</p><Button variant="outline" onClick={() => search ? setQuery("") : setGatewayGuideOpen(true)}>{search ? "Clear search" : "Set up a tool server"}</Button></div>}
        </section>}

        {category !== "connections" && <section className="integration-section" aria-labelledby="integration-triggers-heading">
          <div className="integration-section-header"><div><h2 id="integration-triggers-heading">Triggers <span>2</span></h2><p>Start an automation when an event arrives.</p></div></div>
          {triggersError && <ErrorNotice><span>Could not load trigger status. {triggersError}</span><Button variant="outline" size="sm" onClick={() => void refreshTriggers()}>Retry</Button></ErrorNotice>}
          <div className="integration-grid">
            {visibleTriggers.map(({ provider, name, description, icon: Icon }) => {
              const count = automations.filter((item) => item.enabled && item.triggerType === "webhook" && item.webhookProvider === provider).length
              const status = triggerStatus?.triggers.find((item) => item.provider === provider)
              return <button type="button" className="integration-card" key={provider} onClick={() => setSelectedTrigger(provider)}>
                <div className="integration-card-top"><span className={`integration-icon integration-icon-${provider}`}><Icon size={20} /></span><span className="integration-status">{triggersLoading ? "Loading…" : triggersError || !status ? "Status unavailable" : status.configured ? "Verification enabled" : status.accepting ? "Unverified dev mode" : "Setup required"}</span></div>
                <h3>{name}</h3><p>{description}</p>
                <div className="integration-card-footer"><span>{triggersLoading || triggersError ? "Inbound event" : `${count} enabled ${count === 1 ? "automation" : "automations"}`}</span><span>Setup guide <ArrowUpRight size={13} /></span></div>
              </button>
            })}
          </div>
          {visibleTriggers.length === 0 && <div className="integration-empty"><p>No triggers match your search.</p><Button variant="outline" onClick={() => setQuery("")}>Clear search</Button></div>}
        </section>}

        <ManagementDialog open={gatewayGuideOpen} onOpenChange={setGatewayGuideOpen} title="Add a tool server" description="Manage MCP servers and access in your LiteLLM gateway." footer={<><Button variant="outline" asChild><a href={MCP_DOCS} target="_blank" rel="noreferrer">LiteLLM setup guide <ExternalLink size={13} /></a></Button><Button onClick={() => { setGatewayGuideOpen(false); void refreshTools() }}>Refresh servers</Button></>}>
          <ol className="integration-steps">
            <li><h3>Add the server in LiteLLM</h3><p>Open MCP Servers in your gateway dashboard, choose Add New MCP Server, and enter its URL, transport, and authentication settings.</p></li>
            <li><h3>Grant access to Moyai</h3><p>Grant access to the user or team that runs your sessions. Complete any required provider authentication in the gateway.</p></li>
            <li><h3>Refresh your collection</h3><p>The server will appear here when the gateway returns it. Test individual tools in LiteLLM.</p></li>
          </ol>
        </ManagementDialog>

        <ManagementDialog open={Boolean(selectedServer)} onOpenChange={(open) => { if (!open) setSelectedServer(null) }} title={selectedServer?.name || "Tool server"} description={selectedServer?.description || "A tool server registered in your AI gateway."} footer={<Button variant="outline" asChild><a href={MCP_DOCS} target="_blank" rel="noreferrer">Manage in LiteLLM <ExternalLink size={13} /></a></Button>}>
          {selectedServer && <div className="integration-server-details">
            <dl><div><dt>Registration</dt><dd>Listed by the gateway</dd></div><div><dt>Transport</dt><dd>{selectedServer.transport || "Not provided"}</dd></div><div><dt>Host</dt><dd>{endpointHost(selectedServer.url)}</dd></div></dl>
            <CopyValue value={selectedServer.id} label="Server ID" />
            <p className="integration-help">Tool availability and authentication are managed by your gateway. Being listed here does not confirm that a server is healthy or enabled for every agent.</p>
          </div>}
        </ManagementDialog>

        <ManagementDialog wide open={Boolean(trigger)} onOpenChange={(open) => { if (!open) setSelectedTrigger(null) }} title={trigger ? `Set up ${trigger.name.toLowerCase()}` : "Set up a trigger"} description={trigger?.description} footer={<><Button variant="outline" onClick={() => setSelectedTrigger(null)}>Close</Button><Button onClick={() => { if (selectedTrigger) { onCreateAutomation(selectedTrigger); setSelectedTrigger(null) } }}><Plus size={14} /> Create automation</Button></>}>
          {trigger && <div className="integration-trigger-guide">
            {triggersLoading ? <p className="integration-help" role="status">Loading verification settings…</p> : !selectedStatus ? <ErrorNotice><span>Verification status is unavailable. {triggersError}</span><Button variant="outline" size="sm" onClick={() => void refreshTriggers()}>Retry</Button></ErrorNotice> : <>
              <div className={`integration-setup-notice ${selectedStatus.configured ? "is-verified" : ""}`}>{selectedStatus.configured ? <ShieldCheck size={17} /> : <ShieldAlert size={17} />}<div><strong>{selectedStatus.configured ? "Request verification enabled" : selectedStatus.accepting ? "Unverified development endpoint" : "Administrator setup required"}</strong><p>{selectedStatus.configured ? selectedTrigger === "slack" ? "Moyai verifies Slack request signatures and rejects timestamps older than five minutes." : "Every request must include the configured shared secret as a Bearer token." : selectedStatus.accepting ? "Unsigned events are accepted only because this deployment uses development authentication without GitHub access. Configure request verification before exposing this endpoint." : `This endpoint rejects events until your administrator configures ${selectedTrigger === "slack" ? "SLACK_SIGNING_SECRET" : "MOYAI_WEBHOOK_SECRET"} on the server.`}</p></div></div>
              <CopyValue value={endpoint} label="Request URL" />
              
            </>}
            {selectedTrigger === "slack" ? <ol className="integration-steps">
              <li><h3>Connect your Slack app</h3><p>In Event Subscriptions, paste the Request URL above. Subscribe to <code>app_mention</code> with the <code>app_mentions:read</code> scope, then install the app in your workspace.</p></li>
              <li><h3>Choose the work to run</h3><p>Create a Slack mention automation with instructions for your agent. Each mention starts every enabled Slack automation, with the event included as context.</p></li>
              <li><h3>Give it a try</h3><p>Invite the app to a channel and mention it. The new session appears in Moyai. Replies and direct messages are not supported by this trigger.</p></li>
            </ol> : <ol className="integration-steps">
              <li><h3>Create a webhook automation</h3><p>Choose Webhook as its trigger and describe the task. Each accepted delivery starts every enabled Webhook automation in this deployment.</p></li>
              <li><h3>Send a JSON event</h3><p>POST your payload to the Request URL with <code>Content-Type: application/json</code> and <code>Authorization: Bearer &lt;your shared secret&gt;</code>. Moyai includes the event JSON in each automation’s prompt.</p></li>
              <li><h3>Identify each delivery</h3><p>Set <code>x-webhook-id</code> to a unique delivery ID. Reuse that ID when retrying the same event so Moyai can ignore duplicates.</p></li>
            </ol>}
            <details className="management-details"><summary>Deployment setup</summary><div className="integration-deployment-details"><p>Use your deployment’s public HTTPS address. The access proxy must allow this hook path to reach Moyai for request verification.</p>{selectedTrigger === "slack" ? <p>Store your Slack app’s Signing Secret in <code>SLACK_SIGNING_SECRET</code> on the server, then restart and refresh. <a href={SLACK_SIGNATURE_DOCS} target="_blank" rel="noreferrer">Verification guide</a></p> : <p>Set a long, random <code>MOYAI_WEBHOOK_SECRET</code> on the server, restart, and store the same secret in your sending service.</p>}<p>The request address is configured with <code>MOYAI_PUBLIC_URL</code>.</p></div></details>
            {selectedTrigger === "webhook" && endpoint && <><CopyValue label="Example request" value={webhookExample} multiline /><p className="integration-help">Replace the secret placeholder before sending. An accepted request starts matching enabled automations. Use a new delivery ID for each new event.</p></>}
            <div className="integration-linked-automations"><h3>{triggersLoading ? "Loading automations…" : triggersError ? "Automation status unavailable" : `${enabledAutomations.length} enabled ${enabledAutomations.length === 1 ? "automation" : "automations"}`}</h3>{!triggersLoading && !triggersError && (matchingAutomations.length ? <ul>{matchingAutomations.map((item) => <li key={item.id}><span>{item.name}</span><span>{item.enabled ? "Enabled" : "Paused"}</span></li>)}</ul> : <p>Create an automation to choose what happens when an event arrives.</p>)}</div>
            {selectedTrigger === "slack" && <a className="integration-doc-link" href={SLACK_DOCS} target="_blank" rel="noreferrer">Read Slack’s Events API setup guide <ExternalLink size={13} /></a>}
          </div>}
        </ManagementDialog>
      </div>
    </div>
  )
}

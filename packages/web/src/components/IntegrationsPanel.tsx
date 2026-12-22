import React from "react"
import { Check, ChevronRight, ExternalLink, Github, Hash, RefreshCw, Webhook } from "lucide-react"
import type { Automation, IntegrationProvider } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api, type TriggerStatus } from "../v2-api"
import type { IntegrationCategory } from "../appRoute"
import { ChatSurfaceAccess } from "./ChatSurfaceAccount"
import { SlackAccess } from "./SlackAccount"
import { CopyValue, ErrorNotice, ManagementDialog, PanelHeader, errorMessage } from "./ManagementUI"
import "./integrations.css"

const TeamsSetupRow = React.lazy(() => import("./TeamsSetup").then(module => ({ default: module.TeamsSetupRow })))

const SLACK_DOCS = "https://docs.slack.dev/apis/events-api/using-http-request-urls/"
const SLACK_SIGNATURE_DOCS = "https://docs.slack.dev/authentication/verifying-requests-from-slack/"

const TRIGGERS = [
  { provider: "slack", name: "Slack mentions", description: "Run legacy Slack automations when someone mentions the app.", icon: Hash },
  { provider: "webhook", name: "Webhooks", description: "Run bot tasks from an HTTP request.", icon: Webhook },
] as const

interface IntegrationsPanelProps {
  category: IntegrationCategory
  onCategoryChange: (category: IntegrationCategory) => void
  onOpenGitHubSettings: () => void
  gatewaySignIn?: boolean
  onOpenSlackSettings?: () => void
  /** Admins can add Moyai to Microsoft Teams from here. */
  teamsAdmin?: boolean
}

export function IntegrationsPanel({
  category, onCategoryChange, onOpenGitHubSettings, gatewaySignIn, onOpenSlackSettings, teamsAdmin,
}: IntegrationsPanelProps) {
  const [automations, setAutomations] = React.useState<Automation[]>([])
  const [triggerStatus, setTriggerStatus] = React.useState<TriggerStatus | null>(null)
  const [triggersLoading, setTriggersLoading] = React.useState(true)
  const [triggersError, setTriggersError] = React.useState("")
  const [selectedTrigger, setSelectedTrigger] = React.useState<IntegrationProvider | null>(null)
  const triggersRequest = React.useRef(0)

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

  const triggers = category === "triggers"
  React.useEffect(() => {
    if (!triggers) return
    void refreshTriggers()
    return () => { triggersRequest.current++ }
  }, [triggers, refreshTriggers])

  const trigger = TRIGGERS.find((item) => item.provider === selectedTrigger)
  const matchingAutomations = automations.filter((item) => item.triggerType === "webhook" && item.webhookProvider === selectedTrigger)
  const enabledAutomations = matchingAutomations.filter((item) => item.enabled)
  const selectedStatus = !triggersLoading && !triggersError ? triggerStatus?.triggers.find((item) => item.provider === selectedTrigger) : undefined
  const endpoint = selectedStatus?.endpoint || ""
  const webhookExample = `curl --request POST '${endpoint.replace(/'/g, "'\\''")}' \\\n  --header 'Content-Type: application/json' \\\n  --header 'Authorization: Bearer <MOYAI_WEBHOOK_SECRET>' \\\n  --header 'x-webhook-id: your-unique-event-id' \\\n  --data '{"event":"deployment.completed","project":"my-project"}'`

  return <div className="management-panel">
    <div className="panel-content">
      <PanelHeader title="Connections">
        {triggers && <Button variant="ghost" size="icon" title="Refresh" aria-label="Refresh automation triggers"
          onClick={() => void refreshTriggers()} disabled={triggersLoading}><RefreshCw className={triggersLoading ? "spinning" : undefined} /></Button>}
      </PanelHeader>
      <div className="management-filters" role="group" aria-label="Connection type">
        <button aria-pressed={!triggers} onClick={() => onCategoryChange("connections")}>Accounts</button>
        <button aria-pressed={triggers} onClick={() => onCategoryChange("triggers")}>Automation triggers</button>
      </div>
      {triggers && triggersError && <ErrorNotice>{triggersError}<Button variant="ghost" onClick={() => void refreshTriggers()}>Retry</Button></ErrorNotice>}
      {!triggers ? <div>
        <button className="management-row integration-link" onClick={onOpenGitHubSettings}>
          <Github size={21} /><span className="management-row-copy"><strong>GitHub</strong><small>Manage repository access in Settings</small></span>
          <ChevronRight size={16} />
        </button>
        <SlackAccess allowToolChoice={gatewaySignIn} onSetup={onOpenSlackSettings} />
        <ChatSurfaceAccess surface="teams" name="Microsoft Teams" allowToolChoice={gatewaySignIn}
          setup={teamsAdmin ? done => <React.Suspense fallback={null}><TeamsSetupRow onConnected={done} /></React.Suspense> : undefined} />
      </div> : <section aria-label="Automation triggers">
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

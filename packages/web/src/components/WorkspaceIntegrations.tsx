import React from "react"
import { Check, ExternalLink, Hash, RefreshCw, ShieldAlert } from "lucide-react"
import { parse } from "yaml"
import { reviewSlackManifest, type SlackStatus } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { ErrorNotice, Field, ManagementDialog, PanelHeader, errorMessage } from "./ManagementUI"
import { CopyValue } from "./IntegrationsPanel"

const template = reviewSlackManifest({ display_information: { name: "Moyai" } }).updated
const createUrl = `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(template))}`

export default function WorkspaceIntegrations() {
  const [status, setStatus] = React.useState<SlackStatus>()
  const [error, setError] = React.useState("")
  const [dialog, setDialog] = React.useState<"connect" | "disconnect" | null>(null)
  const [loading, setLoading] = React.useState(true)

  async function refresh() {
    setLoading(true)
    setError("")
    try { setStatus(await api.slackStatus()) }
    catch (err) { setError(errorMessage(err)) }
    finally { setLoading(false) }
  }
  React.useEffect(() => { void refresh() }, [])

  return <div className="management-panel integrations-panel">
    <div className="panel-content">
      <PanelHeader eyebrow="Admin" title="Workspace Integrations" description="Connect a workspace bot so people can start Moyai sessions from chat.">
        <Button variant="outline" disabled={loading} onClick={() => void refresh()}><RefreshCw size={14} /> Refresh</Button>
      </PanelHeader>
      {(error || status?.error) && <ErrorNotice>{error || status?.error}</ErrorNotice>}
      {status && <section className="integration-card" aria-label="Slack">
        <div className="integration-section-header w-full">
          <div className="flex items-center gap-3">
            <span className="integration-icon integration-icon-slack"><Hash size={19} /></span>
            <div><h2>Slack</h2><p>{status.bot ? `${status.workspace} · @${status.bot}` : "Respond to mentions and direct messages."}</p></div>
          </div>
          <div className="flex items-center gap-3 flex-wrap">
            {status.revision && <>
              <span className={`management-status ${status.state === "running" ? "active" : ""}`}>{status.state === "running" ? "Connected" : "Needs attention"}</span>
              <Button variant="outline" onClick={() => setDialog("disconnect")}>Disconnect</Button>
            </>}
            <Button disabled={loading} onClick={() => setDialog("connect")}>{status.revision ? "Manage" : "Connect Slack"}</Button>
          </div>
        </div>
      </section>}
      {status && dialog && <SlackDialog status={status} disconnect={dialog === "disconnect"} onClose={() => setDialog(null)}
        onSaved={next => { setStatus(next); setDialog(null); setError("") }} />}
    </div>
  </div>
}

function SlackDialog({ status, disconnect, onSaved, onClose }: {
  status: SlackStatus; disconnect: boolean; onSaved: (status: SlackStatus) => void; onClose: () => void
}) {
  const [step, setStep] = React.useState<"manifest" | "credentials">(status.revision ? "credentials" : "manifest")
  const [input, setInput] = React.useState("")
  const [review, setReview] = React.useState<ReturnType<typeof reviewSlackManifest>>()
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const changes = review?.checks.some(check => !check.ok)

  function validate() {
    setError("")
    try {
      const parsed = parse(input, { maxAliasCount: 0, prettyErrors: false })
      setReview(reviewSlackManifest(parsed))
    } catch (err) {
      setError(err instanceof Error && err.message.startsWith("Check ") ? err.message : "Paste a valid Slack app manifest in YAML or JSON.")
    }
  }

  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    setBusy(true)
    setError("")
    try {
      const next = disconnect && status.revision
        ? await api.disconnectSlack(status.revision)
        : await api.connectSlack(status.revision, String(form.get("botToken")), String(form.get("appToken")))
      onSaved(next)
    } catch (err) { setError(errorMessage(err)) }
    finally { setBusy(false) }
  }

  const title = disconnect ? "Disconnect Slack?" : status.revision ? "Manage Slack" : "Connect Slack"
  return <ManagementDialog open onOpenChange={open => { if (!open && !busy) onClose() }} title={title}
    description={disconnect ? `Stop @${status.bot} in ${status.workspace} and remove the saved tokens. People will need to link their accounts again.`
      : step === "manifest" ? "Check an existing app or create one with Moyai’s recommended permissions."
      : "Install the app in Slack, then enter both tokens from that app. Replacing the tokens reconnects the bot."}
    footer={<>
      {step === "credentials" && !disconnect
        ? <Button variant="outline" disabled={busy} onClick={() => { setError(""); setStep("manifest") }}>Review manifest</Button>
        : <Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>}
      {disconnect || step === "credentials"
        ? <Button type="submit" form="slack-settings" disabled={busy}>{busy ? "Working…" : disconnect ? "Disconnect" : "Test & Connect"}</Button>
        : review ? <Button onClick={() => setStep("credentials")}>{changes ? "I’ve updated Slack" : "Continue"}</Button>
          : <Button disabled={!input.trim()} onClick={validate}>Validate manifest</Button>}
    </>}>
    <div className="management-form">
      {!disconnect && step === "manifest" ? <>
        <Field label="Slack app manifest" hint="In Slack, open Your Apps → your app → App Manifest. Copy the YAML or JSON here.">
          <textarea value={input} rows={6} maxLength={100000} spellCheck={false} placeholder="Paste YAML or JSON" onChange={e => {
            setInput(e.target.value); setReview(undefined); setError("")
          }} />
        </Field>
        {review && <>
          <ul className="grid grid-cols-2 gap-2 text-xs" aria-label="Manifest checks">
            {review.checks.map(check => <li className="flex items-center gap-2" key={check.label}>
              {check.ok ? <Check className="text-emerald-500" size={14} aria-label="Ready" /> : <span className="text-amber-500">Add</span>}{check.label}
            </li>)}
          </ul>
          {review.switchesDelivery && <div className="integration-setup-notice" role="alert"><ShieldAlert size={16} /><div>
            <strong>Switching to Socket Mode changes delivery</strong>
            <p>Slack will send events and interactions over the socket. Existing HTTP handlers, including mention automations, may stop receiving them. Create a dedicated app to keep those handlers active.</p>
          </div></div>}
          {changes ? <>
            <p className="integration-help">Copy the updated manifest back into Slack, save it, and reinstall the app if permissions changed.</p>
            <div className="[&_pre]:max-h-48 [&_pre]:overflow-auto">
              <CopyValue value={JSON.stringify(review.updated, null, 2)} multiline label="Updated manifest" />
            </div>
          </> : <p role="status">This manifest includes all required settings.</p>}
        </>}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <a className="integration-doc-link" href="https://api.slack.com/apps" target="_blank" rel="noreferrer">Your Slack apps <ExternalLink size={13} /></a>
          <Button asChild variant="outline"><a href={createUrl} target="_blank" rel="noreferrer" onClick={() => { setStep("credentials"); setError("") }}>
            Create a new Slack app <ExternalLink size={13} />
          </a></Button>
        </div>
      </> : <form id="slack-settings" className="management-form" onSubmit={save}>
        {!disconnect && <>
          <Field label="Bot token" hint="Copy the Bot User OAuth Token from OAuth & Permissions.">
            <input type="password" name="botToken" autoComplete="off" placeholder="xoxb-…" required maxLength={4096} />
          </Field>
          <Field label="App-level token" hint="Under Basic Information → App-Level Tokens, generate a token with connections:write.">
            <input type="password" name="appToken" autoComplete="off" placeholder="xapp-…" required maxLength={4096} />
          </Field>
        </>}
      </form>}
      {error && <ErrorNotice>{error}</ErrorNotice>}
    </div>
  </ManagementDialog>
}

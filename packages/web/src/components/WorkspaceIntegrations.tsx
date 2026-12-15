import React from "react"
import { Check, ExternalLink, Hash, RefreshCw, ShieldAlert } from "lucide-react"
import { parse } from "yaml"
import { reviewSlackManifest, type SlackStatus } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { ErrorNotice, Field, ManagementDialog, PanelHeader, errorMessage } from "./ManagementUI"
import { CopyValue } from "./IntegrationsPanel"

export default function WorkspaceIntegrations() {
  const [status, setStatus] = React.useState<SlackStatus>()
  const [error, setError] = React.useState("")
  const [dialog, setDialog] = React.useState<"connect" | "disconnect" | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [installing, setInstalling] = React.useState(false)

  async function refresh(preserveError = false) {
    setLoading(true)
    if (!preserveError) setError("")
    try { setStatus(await api.slackStatus()) }
    catch (err) { setError(errorMessage(err)) }
    finally { setLoading(false) }
  }
  React.useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const oauthError = params.get("slack_error")
    if (oauthError) setError(oauthError)
    if (oauthError || params.has("slack")) {
      params.delete("slack")
      params.delete("slack_error")
      const next = params.toString()
      window.history.replaceState({}, "", `${window.location.pathname}${next ? `?${next}` : ""}${window.location.hash}`)
    }
    void refresh(Boolean(oauthError))
  }, [])

  async function installToSlack() {
    setInstalling(true)
    setError("")
    try {
      const { url } = await api.startSlackOAuth()
      window.location.assign(url)
    } catch (err) {
      setError(errorMessage(err))
      setInstalling(false)
    }
  }

  const badgeLabel = status?.state === "running" ? "Connected" : status?.state === "pending" ? "Pending OAuth" : "Needs attention"
  const subtitle = status?.bot
    ? `${status.workspace} · @${status.bot}`
    : status?.state === "pending"
      ? "App credentials saved. Complete OAuth to install the bot in Slack."
      : "Respond to mentions and direct messages via Slack OAuth and the Events API."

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
            <div><h2>Slack</h2><p>{subtitle}</p></div>
          </div>
          <div className="flex items-center gap-3 flex-wrap">
            {status.revision && <>
              <span className={`management-status ${status.state === "running" ? "active" : ""}`}>{badgeLabel}</span>
              <Button variant="outline" onClick={() => setDialog("disconnect")}>Disconnect</Button>
            </>}
            {status.state === "pending" && (
              <Button disabled={loading || installing} onClick={() => void installToSlack()}>
                {installing ? "Redirecting…" : "Add to Slack"}
              </Button>
            )}
            <Button variant={status.state === "pending" ? "outline" : "default"} disabled={loading} onClick={() => setDialog("connect")}>
              {status.revision ? "Manage" : "Connect Slack"}
            </Button>
          </div>
        </div>
      </section>}
      {status && dialog && <SlackDialog status={status} disconnect={dialog === "disconnect"} onClose={() => setDialog(null)}
        onSaved={next => { setStatus(next); setError(""); if (disconnectOrRunning(dialog, next)) setDialog(null) }}
        onInstall={installToSlack} installing={installing} />}
    </div>
  </div>
}

function disconnectOrRunning(dialog: "connect" | "disconnect", next: SlackStatus) {
  return dialog === "disconnect" || next.state === "running"
}

function SlackDialog({ status, disconnect, onSaved, onClose, onInstall, installing }: {
  status: SlackStatus
  disconnect: boolean
  onSaved: (status: SlackStatus) => void
  onClose: () => void
  onInstall: () => Promise<void>
  installing: boolean
}) {
  const [step, setStep] = React.useState<"manifest" | "credentials">(status.revision ? "credentials" : "manifest")
  const [input, setInput] = React.useState("")
  const [review, setReview] = React.useState<ReturnType<typeof reviewSlackManifest>>()
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const urls = { eventsUrl: status.eventsUrl, redirectUrl: status.redirectUrl }
  const template = reviewSlackManifest({ display_information: { name: "Moyai" } }, urls).updated
  const createUrl = `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(template))}`
  const changes = review?.checks.some(check => !check.ok)

  function validate() {
    setError("")
    try {
      const parsed = parse(input, { maxAliasCount: 0, prettyErrors: false })
      setReview(reviewSlackManifest(parsed, urls))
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
        : await api.saveSlackApp(status.revision, {
          clientId: String(form.get("clientId")),
          clientSecret: String(form.get("clientSecret")),
          signingSecret: String(form.get("signingSecret")),
        })
      onSaved(next)
    } catch (err) { setError(errorMessage(err)) }
    finally { setBusy(false) }
  }

  const title = disconnect ? "Disconnect Slack?" : status.revision ? "Manage Slack" : "Connect Slack"
  return <ManagementDialog open onOpenChange={open => { if (!open && !busy && !installing) onClose() }} title={title}
    description={disconnect ? `Stop @${status.bot ?? "the Slack bot"} and remove the saved app credentials and OAuth tokens. People will need to link their accounts again.`
      : step === "manifest" ? "Configure your Slack app for OAuth v2 and the signed HTTP Events API."
      : "Enter your Slack app credentials from Basic Information → App Credentials, then complete OAuth with Add to Slack."}
    footer={<>
      {step === "credentials" && !disconnect
        ? <Button variant="outline" disabled={busy || installing} onClick={() => { setError(""); setStep("manifest") }}>Review manifest</Button>
        : <Button variant="outline" disabled={busy || installing} onClick={onClose}>Cancel</Button>}
      {disconnect || step === "credentials"
        ? <>
          {!disconnect && status.revision && (
            <Button type="button" variant="outline" disabled={busy || installing} onClick={() => void onInstall()}>
              {installing ? "Redirecting…" : status.state === "running" ? "Reinstall in Slack" : "Add to Slack"}
            </Button>
          )}
          <Button type="submit" form="slack-settings" disabled={busy || installing}>
            {busy ? "Working…" : disconnect ? "Disconnect" : "Save credentials"}
          </Button>
        </>
        : review ? <Button onClick={() => setStep("credentials")}>{changes ? "I’ve updated Slack" : "Continue"}</Button>
          : <Button disabled={!input.trim()} onClick={validate}>Validate manifest</Button>}
    </>}>
    <div className="management-form">
      {!disconnect && step === "manifest" ? <>
        <Field label="Events API Request URL" hint="Slack sends signed event callbacks and URL verification challenges here.">
          <CopyValue value={status.eventsUrl} label="Events API URL" />
        </Field>
        <Field label="OAuth Redirect URL" hint="Add this under OAuth & Permissions → Redirect URLs.">
          <CopyValue value={status.redirectUrl} label="OAuth Redirect URL" />
        </Field>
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
          {review.replacesEventsUrl && <div className="integration-setup-notice" role="alert"><ShieldAlert size={16} /><div>
            <strong>Updating the Events API Request URL</strong>
            <p>This app already sends Events API payloads to another URL. Save your credentials in Moyai before updating the URL in Slack so URL verification succeeds, or create a dedicated Slack app.</p>
          </div></div>}
          {changes ? <>
            <p className="integration-help">Save the app credentials in Moyai first so URL verification succeeds, then copy the updated manifest into Slack.</p>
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
          <Field label="Client ID" hint="Found under Basic Information → App Credentials.">
            <input type="text" name="clientId" defaultValue={status.clientId ?? ""} autoComplete="off" required maxLength={256} />
          </Field>
          <Field label="Client Secret" hint="Found under Basic Information → App Credentials.">
            <input type="password" name="clientSecret" autoComplete="off" required maxLength={4096} />
          </Field>
          <Field label="Signing Secret" hint="Used to verify X-Slack-Signature on incoming Events API requests and URL verification challenges.">
            <input type="password" name="signingSecret" autoComplete="off" required maxLength={4096} />
          </Field>
        </>}
      </form>}
      {error && <ErrorNotice>{error}</ErrorNotice>}
    </div>
  </ManagementDialog>
}

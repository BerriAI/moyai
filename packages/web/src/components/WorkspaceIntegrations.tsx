import React from "react"
import { ExternalLink, Hash, RefreshCw } from "lucide-react"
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
      await refresh(true)
    }
  }

  const subtitle = status?.bot
    ? `${status.workspace} · @${status.bot} — mention the bot to start a session, then reply in the thread.`
    : status?.state === "pending"
      ? "Authorize Moyai in Slack to finish connecting your workspace."
      : "Start a Moyai session with an @mention and keep working in the same Slack thread."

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
            {status.state === "running" && <span className="management-status active">Connected</span>}
            {status.clientId && <Button variant="outline" onClick={() => setDialog("connect")}>Manage</Button>}
            {status.revision && <Button variant="outline" onClick={() => setDialog("disconnect")}>Disconnect</Button>}
            {status.state !== "running" && (
              <Button disabled={loading || installing} onClick={() => {
                if (status.state === "pending") void installToSlack()
                else setDialog("connect")
              }}>
                {installing ? "Redirecting…" : "Connect Slack"}
              </Button>
            )}
          </div>
        </div>
      </section>}
      {status && dialog && <SlackDialog status={status} disconnect={dialog === "disconnect"} onClose={() => setDialog(null)}
        onSaved={next => { setStatus(next); setError(""); setDialog(null) }}
        onInstall={installToSlack} installing={installing} />}
    </div>
  </div>
}

function SlackDialog({ status, disconnect, onSaved, onClose, onInstall, installing }: {
  status: SlackStatus
  disconnect: boolean
  onSaved: (status: SlackStatus) => void
  onClose: () => void
  onInstall: () => Promise<void>
  installing: boolean
}) {
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const editing = Boolean(status.clientId)
  const urls = { eventsUrl: status.eventsUrl, redirectUrl: status.redirectUrl }
  const template = reviewSlackManifest({ display_information: { name: "Moyai" } }, urls).updated
  const createUrl = `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(template))}`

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
      if (!disconnect && !editing) await onInstall()
    } catch (err) { setError(errorMessage(err)) }
    finally { setBusy(false) }
  }

  const title = disconnect ? "Disconnect Slack?" : editing ? "Manage Slack" : "Connect Slack"
  return <ManagementDialog open onOpenChange={open => { if (!open && !busy && !installing) onClose() }} title={title}
    description={disconnect ? `Stop @${status.bot ?? "the Slack bot"} and remove the saved app credentials and OAuth tokens. People will need to link their accounts again.`
      : "Enter the credentials from your Slack app’s Basic Information page."}
    footer={<>
      <Button variant="outline" disabled={busy || installing} onClick={onClose}>Cancel</Button>
      {!disconnect && status.state === "running" &&
        <Button variant="outline" disabled={busy || installing} onClick={() => void onInstall()}>Reinstall in Slack</Button>}
      <Button type="submit" form="slack-settings" disabled={busy || installing}>
        {busy ? "Working…" : disconnect ? "Disconnect" : editing ? "Save credentials" : "Save and connect"}
      </Button>
    </>}>
    <div className="management-form">
      <form id="slack-settings" className="management-form" onSubmit={save}>
        {!disconnect && <>
          {!editing && <div className="integration-setup-notice"><div>
            <strong>Create an app for this Moyai deployment</strong>
            <p>Slack opens with your bot’s settings already filled in. Choose your workspace and create the app, then come back here.</p>
            <a className="integration-doc-link" href={createUrl} target="_blank" rel="noopener noreferrer">Create Slack app <ExternalLink size={13} /></a>
          </div></div>}
          {status.deploymentCredentials && <div className="integration-setup-notice"><div>
            <strong>This deployment provides these Slack app credentials.</strong>
            <p>To override a secret for this app, enter its replacement below. Saved credentials take precedence over deployment defaults.</p>
          </div></div>}
          <Field label="Client ID">
            <input type="text" name="clientId" defaultValue={status.clientId ?? ""} autoComplete="off" required readOnly={status.deploymentCredentials} maxLength={256} />
          </Field>
          <Field label="Client Secret">
            <input type="password" name="clientSecret" autoComplete="off" required={!status.clientSecretSet}
              placeholder={status.clientSecretSet ? "Saved, leave blank to keep" : undefined} maxLength={4096} />
          </Field>
          <Field label="Signing Secret">
            <input type="password" name="signingSecret" autoComplete="off" required={!status.signingSecretSet}
              placeholder={status.signingSecretSet ? "Saved, leave blank to keep" : undefined} maxLength={4096} />
          </Field>
        </>}
      </form>
      {!disconnect && <details className="integration-help">
        <summary>Using an existing app or verifying the event URL?</summary>
        <p>Keep your existing app settings and add the permissions and events shown below. If Slack asks to verify the request URL, retry under Event Subscriptions after saving your credentials here.</p>
        <CopyValue value={JSON.stringify(template, null, 2)} multiline label="Moyai app settings" />
      </details>}
      {error && <ErrorNotice>{error}</ErrorNotice>}
    </div>
  </ManagementDialog>
}

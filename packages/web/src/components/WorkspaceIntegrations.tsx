import React from "react"
import { useLocation, useNavigate } from "react-router"
import { ExternalLink, Slack, RefreshCw } from "lucide-react"
import { managerCallback, slackManagerScopes, reviewSlackManifest, slackCredentialFormState, type SlackStatus } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { CopyValue, ErrorNotice, Field, ManagementDialog, PanelHeader, errorMessage } from "./ManagementUI"
import { SlackAccess } from "./SlackAccount"

export default function WorkspaceIntegrations({ allowToolChoice }: { allowToolChoice?: boolean }) {
  const location = useLocation()
  const navigate = useNavigate()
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
    const params = new URLSearchParams(location.search)
    const oauthError = params.get("slack_error")
    if (oauthError) setError(oauthError)
    if (oauthError || params.has("slack")) {
      params.delete("slack")
      params.delete("slack_error")
      const next = params.toString()
      navigate({ pathname: location.pathname, search: next ? `?${next}` : "", hash: location.hash }, { replace: true })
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

  const subtitle = status?.bot ? `${status.workspace} · @${status.bot}`
    : status?.state === "pending" ? "Authorize Moyai in Slack to finish setup."
    : "Mention Moyai to start a session in a Slack thread."

  return <section className="settings-section">
    <PanelHeader title="Slack">
      <Button variant="ghost" size="icon" title="Refresh" aria-label="Refresh Slack status"
        disabled={loading} onClick={() => void refresh()}><RefreshCw className={loading ? "spinning" : undefined} /></Button>
    </PanelHeader>
    {(error || status?.error) && <ErrorNotice>{error || status?.error}</ErrorNotice>}
    {status && <div className="management-row integration-access">
      <Slack size={21} />
      <div className="management-row-copy">
        <h2>{subtitle}</h2>
        {status.state === "running" && <p>Connected</p>}
      </div>
      <div className="management-actions">
        {status.clientId && <Button variant="outline" onClick={() => setDialog("connect")}>Manage</Button>}
        {status.revision && <Button variant="ghost" onClick={() => setDialog("disconnect")}>Disconnect</Button>}
        {status.state !== "running" && <Button disabled={loading || installing} onClick={() => {
          if (status.state === "pending") void installToSlack()
          else setDialog("connect")
        }}>{installing ? "Redirecting…" : status.state === "pending" ? "Authorize in Slack" : "Connect Slack"}</Button>}
      </div>
    </div>}
    {status?.state === "running" && <SlackAccess key={status.revision} allowToolChoice={allowToolChoice} />}
    {status && dialog && <SlackDialog status={status} disconnect={dialog === "disconnect"} onClose={() => setDialog(null)}
      onSaved={next => { setStatus(next); setError(""); setDialog(null) }}
      onInstall={installToSlack} installing={installing} />}
  </section>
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
  const fields = slackCredentialFormState(status)
  const { editing } = fields
  const urls = { eventsUrl: status.eventsUrl, interactiveUrl: status.interactiveUrl, redirectUrl: status.redirectUrl }
  const template = reviewSlackManifest({ display_information: { name: "Moyai" } }, urls).updated
  const botRedirect = status.redirectUrl.replace(/\/api\/admin\/integrations\/slack\/oauth\/callback$/, managerCallback)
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
      <Button variant={disconnect ? "destructive" : "default"} type="submit" form="slack-settings" disabled={busy || installing}>
        {busy ? "Working…" : disconnect ? "Disconnect" : editing ? "Save credentials" : "Save and connect"}
      </Button>
    </>}>
    <div className="management-form">
      <form id="slack-settings" className="management-form" onSubmit={save}>
        {!disconnect && <>
          {!editing && <a className="integration-doc-link" href={createUrl} target="_blank" rel="noopener noreferrer">
            Create a preconfigured Slack app <ExternalLink size={13} />
          </a>}
          {status.deploymentCredentials &&
            <p>Saved secrets override the deployment defaults for this app.</p>}
          <Field label="Client ID">
            <input type="text" name="clientId" autoComplete="off" required maxLength={256} {...fields.clientId} />
          </Field>
          <Field label="Client Secret">
            <input type="password" name="clientSecret" autoComplete="off" maxLength={4096} {...fields.clientSecret} />
          </Field>
          <Field label="Signing Secret">
            <input type="password" name="signingSecret" autoComplete="off" maxLength={4096} {...fields.signingSecret} />
          </Field>
        </>}
      </form>
      {!disconnect && <details className="management-details">
        <summary>Give bots their own Slack mentions</summary>
        <p>In your Slack app’s OAuth &amp; Permissions, add {slackManagerScopes.join(" and ")} under User Token Scopes.
          Add this redirect URL so bot owners can authorize Slack once and install bots from chat.</p>
        <CopyValue value={botRedirect} label="Bot redirect URL" />
        <p>Named bots receive only @mentions. Editing or deleting a mention may still leave the original task running. To stop a task, open its session in Moyai.</p>
      </details>}
      {!disconnect && <details className="management-details">
        <summary>Existing app and URL verification</summary>
        <p>Add these permissions and events. After saving, retry URL verification in Slack Event Subscriptions.</p>
        <CopyValue value={JSON.stringify(template, null, 2)} multiline label="Moyai app settings" />
      </details>}
      {error && <ErrorNotice>{error}</ErrorNotice>}
    </div>
  </ManagementDialog>
}

import React from "react"
import { Download, ExternalLink, RefreshCw } from "lucide-react"
import type { TeamsStatus } from "@moyai/shared"
import { api } from "../v2-api"
import { Button } from "@/components/ui/button"
import { CopyValue, ErrorNotice, Field, ManagementDialog, PanelHeader, errorMessage } from "./ManagementUI"
import { AddToTeams, TeamsLogo } from "./TeamsSetup"

function isHttps(endpoint: string) {
  try { return new URL(endpoint).protocol === "https:" }
  catch { return false }
}

export default function MicrosoftTeams() {
  const [status, setStatus] = React.useState<TeamsStatus>()
  const [statusError, setStatusError] = React.useState("")
  const [saveError, setSaveError] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const [dialog, setDialog] = React.useState<"credentials" | "disconnect" | "install">()
  const [retry, refresh] = React.useReducer(n => n + 1, 0)
  const statusHeading = React.useRef<HTMLHeadingElement>(null)
  React.useEffect(() => {
    let active = true
    setStatusError("")
    void api.teamsStatus().then(s => { if (active) setStatus(s) }).catch(err => { if (active) setStatusError(errorMessage(err)) })
    return () => { active = false }
  }, [retry])

  function showDialog(next?: typeof dialog) {
    setSaveError("")
    setDialog(next)
  }

  function closeDialog() {
    if (saveError) refresh()
    showDialog()
  }

  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!status || busy) return
    setBusy(true)
    setSaveError("")
    const data = new FormData(event.currentTarget)
    try {
      setStatus(await api.saveTeams(status.revision, dialog === "disconnect" ? undefined : {
        clientId: String(data.get("clientId")), tenantId: String(data.get("tenantId")), clientSecret: String(data.get("clientSecret")),
      }))
      setStatusError("")
      setDialog(undefined)
    } catch (err) { setSaveError(errorMessage(err)) }
    finally { setBusy(false) }
  }

  const connected = Boolean(status?.revision || status?.deployment)
  const needsHttps = Boolean(status && !isHttps(status.endpoint))
  const editing = Boolean(status?.revision)
  const canStartSetup = !editing && !needsHttps && Boolean(status?.oneClick)
  const disconnecting = dialog === "disconnect"
  const installing = dialog === "install"
  return <section className="settings-section">
    <PanelHeader title="Microsoft Teams" description="Start Moyai sessions from Teams chats and channel mentions." />
    {!dialog && statusError && <ErrorNotice>{statusError} <Button variant="outline" onClick={refresh}>Retry</Button></ErrorNotice>}
    {!status && !statusError && <p role="status">Loading Teams settings…</p>}
    {status && <div className="management-row integration-access">
      <TeamsLogo size={21} />
      <div className="management-row-copy">
        <h2 ref={statusHeading} tabIndex={-1} className={`management-status${connected && !needsHttps ? " active" : ""}`}>{needsHttps && connected ? "Connection needs attention" : connected ? "Connected" : "Not connected"}</h2>
        <p>{needsHttps ? (connected ? "Make Moyai reachable over HTTPS so your Teams bot can receive messages."
          : "Make Moyai reachable over HTTPS before connecting Teams.")
          : status.deployment ? "This bot is managed by your deployment."
          : editing ? "Install Moyai in Teams, then message it or mention @Moyai in a channel."
          : status.oneClick ? "Sign in with Microsoft to set up Moyai for your organization."
          : "Connect an Azure Bot to your Moyai workspace."}</p>
      </div>
      <div className="management-actions">
        {editing ? <>
          <Button onClick={() => showDialog("install")}>Install in Teams</Button>
          <Button variant="outline" onClick={() => showDialog("credentials")}>Edit credentials</Button>
          <Button variant="ghost" onClick={() => showDialog("disconnect")}>Disconnect</Button>
        </> : !needsHttps && (canStartSetup
          ? <Button variant="ghost" onClick={() => showDialog("credentials")}>Use an existing Azure Bot</Button>
          : <Button onClick={() => showDialog("credentials")}>{status.deployment ? "Connect a different bot" : "Connect Microsoft Teams"}</Button>)}
        <AddToTeams revision={status.revision} canStart={canStartSetup} onConnected={setStatus}
          focusStatus={() => statusHeading.current?.focus()} />
        {needsHttps && <Button variant="outline" onClick={refresh}><RefreshCw />Check again</Button>}
      </div>
    </div>}
    {editing && status && <dl className="teams-bot-details" aria-label="Bot details">
      <div><dt>Microsoft app ID</dt><dd>{status.clientId}</dd></div>
      <div><dt>Directory (tenant) ID</dt><dd>{status.tenantId}</dd></div>
    </dl>}
    {dialog && status && <ManagementDialog open onOpenChange={open => {
      if (!open && !busy) closeDialog()
    }} title={installing ? "Install Moyai in Teams" : disconnecting ? "Disconnect Microsoft Teams?" : editing ? "Edit Teams credentials" : "Connect Microsoft Teams"}
      description={installing ? "If Moyai is already in your organization’s Teams app catalog, open it from Apps in Teams."
        : disconnecting ? "This removes the credentials saved in Moyai. If your deployment provides a Teams bot, Moyai will use it instead. Account links for the saved bot won’t carry over."
        : editing ? "Use the same app and tenant IDs to replace the secret without breaking account links."
        : "Set up a bot in Azure, then connect it to this workspace."}
      footer={installing ? <>
        <Button variant="outline" asChild><a href="https://teams.microsoft.com/" target="_blank" rel="noreferrer">Open Teams<ExternalLink /></a></Button>
        <Button asChild><a href={api.teamsPackageUrl} download><Download />Download app package</a></Button>
      </> : <>
        <Button variant="ghost" disabled={busy} onClick={closeDialog}>Cancel</Button>
        <Button type="submit" form="teams-credentials" variant={disconnecting ? "destructive" : "default"} disabled={busy}>
          {disconnecting ? (busy ? "Disconnecting…" : "Disconnect") : busy ? "Verifying…" : editing ? "Verify & save" : "Verify & connect"}
        </Button>
      </>}>
      {installing ? <p>Otherwise, download the app package and upload it in Teams under Apps → Manage your apps → Upload an app. If you can’t upload it, send the package to your Teams admin.</p>
        : <form id="teams-credentials" onSubmit={save} className="management-form">
          {dialog === "credentials" && <>
            {!editing && <ol className="teams-connect-steps">
              <li>
                <a className="integration-doc-link" href="https://portal.azure.com/#create/Microsoft.AzureBot" target="_blank" rel="noreferrer">Create an Azure Bot <ExternalLink size={14} /></a>
                <p>Choose Single Tenant and enable the Microsoft Teams channel.</p>
              </li>
              <li>
                <p>In the bot’s Configuration, set the messaging endpoint to this URL.</p>
                <CopyValue label="Messaging endpoint" value={status.endpoint} />
              </li>
              <li>Enter the bot’s credentials below.</li>
            </ol>}
            {editing && <CopyValue label="Messaging endpoint" value={status.endpoint} />}
            <Field label="Microsoft app ID"><input name="clientId" required defaultValue={status.clientId} /></Field>
            <Field label="Directory (tenant) ID"><input name="tenantId" required defaultValue={status.tenantId} /></Field>
            <Field label="Client secret value"><input type="password" name="clientSecret" required autoComplete="off" /></Field>
            {editing && <p className="management-muted">Changing either ID requires everyone to link again.</p>}
          </>}
          {saveError && <ErrorNotice>{saveError}</ErrorNotice>}
        </form>}
    </ManagementDialog>}
  </section>
}

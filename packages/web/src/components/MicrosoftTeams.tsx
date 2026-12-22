import React from "react"
import { Download, ExternalLink } from "lucide-react"
import type { TeamsStatus } from "@moyai/shared"
import { api } from "../v2-api"
import { Button } from "@/components/ui/button"
import { CopyValue, ErrorNotice, Field, ManagementDialog, PanelHeader, errorMessage } from "./ManagementUI"
import { ChatSurfaceAccess } from "./ChatSurfaceAccount"
import { AddToTeams, TeamsLogo } from "./TeamsSetup"

/**
 * Admin setup for the Microsoft Teams bot: "Add to Microsoft Teams" does it from a Microsoft sign-in.
 * An existing Azure Bot can still be connected by hand. People link their own accounts in Integrations.
 */
export default function MicrosoftTeams({ allowToolChoice }: { allowToolChoice?: boolean }) {
  const [status, setStatus] = React.useState<TeamsStatus>()
  const [error, setError] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const [dialog, setDialog] = React.useState<"connect" | "disconnect">()
  const [retry, refresh] = React.useReducer(n => n + 1, 0)
  React.useEffect(() => {
    let active = true
    setError("")
    void api.teamsStatus().then(s => { if (active) setStatus(s) }).catch(err => { if (active) setError(errorMessage(err)) })
    return () => { active = false }
  }, [retry])

  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!status || busy) return
    setBusy(true)
    setError("")
    const data = new FormData(event.currentTarget)
    try {
      setStatus(await api.saveTeams(status.revision, dialog === "disconnect" ? undefined : {
        clientId: String(data.get("clientId")), tenantId: String(data.get("tenantId")), clientSecret: String(data.get("clientSecret")),
      }))
      setDialog(undefined)
    } catch (err) { setError(errorMessage(err)) }
    finally { setBusy(false) }
  }

  const manual = status?.revision ? "Manage bot" : "Use an existing Azure Bot"
  return <section className="settings-section">
    <PanelHeader title="Microsoft Teams" />
    {!dialog && error && <ErrorNotice>{error} <Button variant="outline" onClick={refresh}>Retry</Button></ErrorNotice>}
    {!status && !error && <p role="status">Loading Teams settings…</p>}
    {status && <div className="management-row integration-access">
      <TeamsLogo size={21} />
      <div className="management-row-copy">
        <h2>{status.revision ? "Moyai is connected to Teams" : status.deployment ? "Bot set by the deployment" : "Add Moyai to Microsoft Teams"}</h2>
        <p>{status.revision ? "Mention @Moyai in a channel or send it a direct message."
          : status.deployment ? "This server’s TEAMS_* settings run the bot. Add to Microsoft Teams to manage it in Moyai instead."
          : status.oneClick ? "Sign in with Microsoft. Moyai creates the bot and adds it to your organization’s Teams apps."
          : "Start Moyai sessions from direct messages and channel mentions."}</p>
      </div>
      <div className="management-actions">
        {status.revision && <Button variant="outline" asChild><a href={api.teamsPackageUrl} download><Download />App package</a></Button>}
        {status.oneClick && <AddToTeams revision={status.revision} variant={status.revision ? "outline" : "default"} onConnected={setStatus} />}
      </div>
    </div>}
    {status && !status.oneClick && !status.revision && <p className="management-muted">
      Add to Microsoft Teams needs Moyai on a public HTTPS URL and a Microsoft sign-in client. Until then, connect an existing Azure Bot.
    </p>}
    {status && <details className="teams-advanced" open={!status.oneClick && !status.revision}>
      <summary>{status.revision ? "Bot credentials" : "Advanced: use an existing Azure Bot"}</summary>
      <Button variant="outline" onClick={() => setDialog("connect")}>{manual}</Button>
    </details>}
    {(status?.revision || status?.deployment) &&
      <ChatSurfaceAccess key={status.revision} surface="teams" name="Microsoft Teams" allowToolChoice={allowToolChoice} />}
    {dialog && status && <ManagementDialog open onOpenChange={open => {
      if (!open && !busy) { setDialog(undefined); setError(""); refresh() }
    }} title={dialog === "disconnect" ? "Disconnect Microsoft Teams?" : manual}
      description={dialog === "disconnect" ? "This removes the encrypted bot credentials. Everyone will need to link again after reconnecting."
        : "Use a single-tenant Azure Bot with the Microsoft Teams channel enabled. Set its messaging endpoint to this public HTTPS URL."}
      footer={<>
        {dialog === "connect" && status.revision && <Button variant="outline" disabled={busy} onClick={() => setDialog("disconnect")}>Disconnect</Button>}
        <Button type="submit" form="teams-setup" disabled={busy}>{busy ? "Working…" : dialog === "disconnect" ? "Disconnect" : "Verify and save"}</Button>
      </>}>
      <form id="teams-setup" onSubmit={save} className="management-form">
        {dialog === "connect" && <>
          <a className="integration-doc-link" href="https://portal.azure.com/#create/Microsoft.AzureBot" target="_blank" rel="noreferrer">Create an Azure Bot <ExternalLink size={14} /></a>
          <CopyValue label="Messaging endpoint" value={status.endpoint} />
          <Field label="Microsoft app ID"><input name="clientId" required defaultValue={status.clientId} /></Field>
          <Field label="Directory (tenant) ID"><input name="tenantId" required defaultValue={status.tenantId} /></Field>
          <Field label="Client secret value"><input type="password" name="clientSecret" required autoComplete="off" /></Field>
          {status.revision && <p className="management-muted">Use the same app and tenant IDs to rotate the secret. Changing either ID requires everyone to link again.</p>}
        </>}
        {error && <ErrorNotice>{error}</ErrorNotice>}
      </form>
    </ManagementDialog>}
  </section>
}

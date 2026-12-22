import React from "react"
import { Download, ExternalLink, MessagesSquare } from "lucide-react"
import type { TeamsStatus } from "@moyai/shared"
import { api } from "../v2-api"
import { Button } from "@/components/ui/button"
import { CopyValue, ErrorNotice, Field, ManagementDialog, PanelHeader, errorMessage } from "./ManagementUI"
import { ChatSurfaceAccess } from "./ChatSurfaceAccount"
import white from "../assets/moyai-mark-white.svg"
import blue from "../assets/moyai-mark-blue.svg"

async function icon(src: string, size: number) {
  const image = new Image()
  image.src = src
  await image.decode()
  const canvas = document.createElement("canvas")
  canvas.width = canvas.height = size
  canvas.getContext("2d")!.drawImage(image, 0, 0, size, size)
  const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve))
  if (!blob) throw new Error("Couldn’t create the Teams icon.")
  return new Uint8Array(await blob.arrayBuffer())
}

async function downloadPackage(status: TeamsStatus, form: FormData) {
  const { zipSync, strToU8 } = await import("fflate")
  const { origin, hostname } = new URL(status.endpoint)
  const manifest = {
    $schema: "https://developer.microsoft.com/en-us/json-schemas/teams/v1.19/MicrosoftTeams.schema.json",
    manifestVersion: "1.19", version: "1.0.0", id: status.clientId,
    name: { short: "Moyai", full: "Moyai coding agent" },
    developer: { name: "Moyai", websiteUrl: origin, privacyUrl: form.get("privacy"), termsOfUseUrl: form.get("terms") },
    description: { short: "Work with Moyai in Teams", full: "Message Moyai or mention it in a channel to start and steer a coding session." },
    icons: { color: "color.png", outline: "outline.png" }, accentColor: "#2563EB",
    bots: [{ botId: status.clientId, supportsFiles: false, scopes: ["personal", "team", "groupChat"] }],
    validDomains: [hostname], webApplicationInfo: { id: status.clientId },
    authorization: { permissions: { resourceSpecific: [{ name: "ChannelMessage.Read.Group", type: "Application" }] } },
  }
  const zip = zipSync({ "manifest.json": strToU8(JSON.stringify(manifest, null, 2)),
    "color.png": await icon(blue, 192), "outline.png": await icon(white, 32) })
  const link = document.createElement("a")
  link.href = URL.createObjectURL(new Blob([new Uint8Array(zip)], { type: "application/zip" }))
  link.download = "moyai-teams.zip"
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}

/** Admin setup for the Microsoft Teams bot. People link their own accounts in Integrations. */
export default function MicrosoftTeams({ allowToolChoice }: { allowToolChoice?: boolean }) {
  const [status, setStatus] = React.useState<TeamsStatus>()
  const [error, setError] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const [dialog, setDialog] = React.useState<"connect" | "disconnect" | "package">()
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
      if (dialog === "package") await downloadPackage(status, data)
      else setStatus(await api.saveTeams(status.revision, dialog === "disconnect" ? undefined : {
        clientId: String(data.get("clientId")), tenantId: String(data.get("tenantId")), clientSecret: String(data.get("clientSecret")),
      }))
      setDialog(undefined)
    } catch (err) { setError(errorMessage(err)) }
    finally { setBusy(false) }
  }

  const connect = status?.revision ? "Manage bot" : "Connect Teams"
  const action = dialog === "disconnect" ? "Disconnect" : dialog === "package" ? "Download app package" : "Verify and save"
  return <section className="settings-section">
    <PanelHeader title="Microsoft Teams" />
    {!dialog && error && <ErrorNotice>{error} <Button variant="outline" onClick={refresh}>Retry</Button></ErrorNotice>}
    {!status && !error && <p role="status">Loading Teams settings…</p>}
    {status && <div className="management-row integration-access">
      <MessagesSquare size={21} />
      <div className="management-row-copy">
        <h2>{status.revision ? "Bot credentials verified" : status.deployment ? "Bot set by the deployment" : "Workspace bot"}</h2>
        <p>{status.revision ? "Install the app in Teams, then mention @Moyai in a channel or send a direct message."
          : status.deployment ? "This server’s TEAMS_* settings run the bot. Connect Teams here to manage it in Moyai instead."
          : "Start Moyai sessions from direct messages and channel mentions."}</p>
      </div>
      <div className="management-actions">
        {status.revision && <Button variant="outline" onClick={() => setDialog("package")}><Download />App package</Button>}
        <Button variant={status.revision ? "outline" : "default"} onClick={() => setDialog("connect")}>{connect}</Button>
      </div>
    </div>}
    {(status?.revision || status?.deployment) &&
      <ChatSurfaceAccess key={status.revision} surface="teams" name="Microsoft Teams" allowToolChoice={allowToolChoice} />}
    {dialog && status && <ManagementDialog open onOpenChange={open => {
      if (!open && !busy) { setDialog(undefined); setError(""); refresh() }
    }} title={dialog === "disconnect" ? "Disconnect Microsoft Teams?" : dialog === "package" ? "Install Moyai in Teams" : connect}
      description={dialog === "disconnect" ? "This removes the encrypted bot credentials. Everyone will need to link again after reconnecting."
        : dialog === "package" ? "Upload the ZIP as a custom app in Teams. ChannelMessage.Read.Group lets Moyai receive replies without another mention in the installed team."
        : "Use a single-tenant Azure Bot with the Microsoft Teams channel enabled. Set its messaging endpoint to this public HTTPS URL."}
      footer={<>
        {dialog === "connect" && status.revision && <Button variant="outline" disabled={busy} onClick={() => setDialog("disconnect")}>Disconnect</Button>}
        <Button type="submit" form="teams-setup" disabled={busy}>{busy ? "Working…" : action}</Button>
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
        {dialog === "package" && <>
          <Field label="Privacy policy URL"><input name="privacy" type="url" required pattern="https://.+" /></Field>
          <Field label="Terms of use URL"><input name="terms" type="url" required pattern="https://.+" /></Field>
        </>}
        {error && <ErrorNotice>{error}</ErrorNotice>}
      </form>
    </ManagementDialog>}
  </section>
}

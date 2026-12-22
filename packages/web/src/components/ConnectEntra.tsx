import React from "react"
import { ExternalLink } from "lucide-react"
import type { EntraConnectStart, GatewayAuthMethod, SsoSettingsView } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { CopyValue, ErrorNotice, errorMessage } from "./ManagementUI"

/** The same block as docs/connect-entra.md. */
const LITELLM_CONFIG = `general_settings:
  enable_jwt_auth: true
  litellm_jwtauth:
    user_id_jwt_field: oid
    user_email_jwt_field: email
    team_ids_jwt_field: groups
    user_id_upsert: true`

function PersonalKeyNotice({ method }: { method?: GatewayAuthMethod }) {
  return method === "personal-key"
    ? <p className="management-muted">Personal keys don’t work with SSO. Choose <b>Service account token</b> or <b>Token exchange</b> in Settings → AI Gateway first.</p> : null
}

/** The admin approves on Microsoft's page and Moyai creates the app, so nobody copies IDs or secrets. */
export function ConnectEntra({ method, onConnected, onManual }: {
  method?: GatewayAuthMethod; onConnected: (settings: SsoSettingsView) => void; onManual: () => void
}) {
  const [start, setStart] = React.useState<EntraConnectStart>()
  const [opened, setOpened] = React.useState(false)
  const [error, setError] = React.useState("")
  const [attempt, setAttempt] = React.useState(0)
  const connected = React.useRef(onConnected)
  connected.current = onConnected

  React.useEffect(() => {
    // Aborting the request also tells the server to stop and remove what it created.
    const abort = new AbortController()
    let timer = 0
    setStart(undefined); setOpened(false); setError("")
    const fail = (err: unknown) => { if (!abort.signal.aborted) setError(errorMessage(err)) }
    void api.startEntra().then(next => {
      if (abort.signal.aborted) return
      setStart(next)
      const poll = () => {
        timer = window.setTimeout(() => void api.finishEntra(next.attempt, abort.signal).then(result => {
          if (abort.signal.aborted) return
          if (result.status === "connected") connected.current(result.settings)
          else poll()
        }).catch(fail), next.intervalSeconds * 1000)
      }
      poll()
    }).catch(fail)
    return () => { abort.abort(); window.clearTimeout(timer) }
  }, [attempt])

  function open() {
    if (!start) return
    void navigator.clipboard?.writeText(start.userCode).catch(() => {})
    window.open(start.verificationUrl, "_blank", "noopener")
    setOpened(true)
  }

  return <div className="sso-connect">
    {error ? <><ErrorNotice>{error}</ErrorNotice><div><Button onClick={() => setAttempt(value => value + 1)}>Try again</Button></div></> : <>
      <PersonalKeyNotice method={method} />
      <p>Paste this code on Microsoft’s page and approve. Moyai sets up the rest.</p>
      <output className="sso-code" aria-label="Microsoft code">{start?.userCode ?? "…"}</output>
      <div className="sso-connect-actions">
        <Button size="lg" disabled={!start} onClick={open}>Copy code and open Microsoft <ExternalLink size={14} aria-hidden /></Button>
        <span role="status" className="management-muted">{opened ? "Waiting for your approval…" : ""}</span>
      </div>
      <p className="management-muted">Microsoft will show “Microsoft Graph Command Line Tools”. That is Microsoft’s own setup app.</p>
    </>}
    <div><Button variant="ghost" size="sm" onClick={onManual}>Enter details by hand</Button></div>
  </div>
}

export function EntraConnection({ settings, method, busy, onEdit, onRemove }: {
  settings: SsoSettingsView; method?: GatewayAuthMethod; busy: boolean; onEdit: () => void; onRemove: () => void
}) {
  const app = settings.entra
  return <>
    <PersonalKeyNotice method={method} />
    {app && <div className="sso-check">
      <h2>Connected. Choose who can sign in.</h2>
      <p className="management-muted">Nobody can sign in with Microsoft until you assign them. Assign one group per team.</p>
      <div className="sso-connect-actions">
        <Button asChild><a href={app.assignUrl} target="_blank" rel="noreferrer">Assign groups <ExternalLink size={14} aria-hidden /></a></Button>
        {app.api && <Button asChild variant="outline"><a href={app.api.assignUrl} target="_blank" rel="noreferrer">Assign the same groups to LiteLLM <ExternalLink size={14} aria-hidden /></a></Button>}
      </div>
      {app.api && <>
        <CopyValue label="LiteLLM environment" value={app.api.environment} multiline />
        <CopyValue label="LiteLLM config" value={LITELLM_CONFIG} multiline />
      </>}
      <CopyValue label="Password sign-in, if you get locked out" value={`${new URL(settings.callbackUrl).origin}/?local`} />
      {app.secretExpiresAt && <p className="management-muted">The client secret expires {new Date(app.secretExpiresAt).toLocaleDateString(undefined, { dateStyle: "long" })}.</p>}
    </div>}
    <div className="sso-connect-actions">
      <Button variant="outline" disabled={busy} onClick={onEdit}>Edit details</Button>
      <Button variant="outline" disabled={busy} onClick={onRemove}>Turn off SSO</Button>
    </div>
  </>
}

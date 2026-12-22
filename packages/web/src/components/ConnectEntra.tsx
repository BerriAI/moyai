import React from "react"
import { ExternalLink } from "lucide-react"
import type { EntraConnectResult, EntraConnectStart, SsoSettingsView } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { CopyValue, ErrorNotice, errorMessage } from "./ManagementUI"

export type EntraConnected = Extract<EntraConnectResult, { status: "connected" }>

/** The admin approves on Microsoft's page and Moyai creates the app, so nobody copies IDs or secrets. */
export function ConnectEntra({ onConnected, onManual }: { onConnected: (result: EntraConnected) => void; onManual: () => void }) {
  const [start, setStart] = React.useState<EntraConnectStart>()
  const [opened, setOpened] = React.useState(false)
  const [error, setError] = React.useState("")
  const [attempt, setAttempt] = React.useState(0)
  const connected = React.useRef(onConnected)
  connected.current = onConnected

  React.useEffect(() => {
    let stopped = false
    let timer = 0
    setStart(undefined); setOpened(false); setError("")
    const fail = (err: unknown) => { if (!stopped) setError(errorMessage(err)) }
    void api.startEntra().then(next => {
      if (stopped) return
      setStart(next)
      const poll = () => {
        timer = window.setTimeout(() => void api.finishEntra(next.attempt).then(result => {
          if (stopped) return
          if (result.status === "connected") connected.current(result)
          else poll()
        }).catch(fail), next.intervalSeconds * 1000)
      }
      poll()
    }).catch(fail)
    return () => { stopped = true; window.clearTimeout(timer) }
  }, [attempt])

  function open() {
    if (!start) return
    void navigator.clipboard?.writeText(start.userCode).catch(() => {})
    window.open(start.verificationUrl, "_blank", "noopener")
    setOpened(true)
  }

  return <div className="sso-connect">
    {error ? <><ErrorNotice>{error}</ErrorNotice><div><Button onClick={() => setAttempt(value => value + 1)}>Try again</Button></div></> : <>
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

export function EntraConnection({ settings, result, busy, onEdit, onRemove }: {
  settings: SsoSettingsView; result?: EntraConnected; busy: boolean; onEdit: () => void; onRemove: () => void
}) {
  return <>
    {result && <div className="sso-check">
      <h2>Connected. Now choose who can sign in.</h2>
      <p className="management-muted">Nobody can sign in with Microsoft until you assign them. Assign one group per team.</p>
      <div className="sso-connect-actions">
        <Button asChild><a href={result.assignUrl} target="_blank" rel="noreferrer">Assign groups <ExternalLink size={14} aria-hidden /></a></Button>
        {result.api && <Button asChild variant="outline"><a href={result.api.assignUrl} target="_blank" rel="noreferrer">Assign the same groups to LiteLLM <ExternalLink size={14} aria-hidden /></a></Button>}
      </div>
      {result.api && <CopyValue label="LiteLLM environment" value={result.api.environment} multiline />}
      <CopyValue label="Password sign-in, if you get locked out" value={`${new URL(settings.callbackUrl).origin}/?local`} />
      <p className="management-muted">The client secret expires {new Date(result.secretExpiresAt).toLocaleDateString(undefined, { dateStyle: "long" })}.</p>
    </div>}
    <div className="sso-connect-actions">
      <Button variant="outline" disabled={busy} onClick={onEdit}>Edit details</Button>
      <Button variant="outline" disabled={busy} onClick={onRemove}>Turn off SSO</Button>
    </div>
  </>
}

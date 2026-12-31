import React from "react"
import type { McpConsent } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { MoyaiBrand } from "../brand"
import { clearMcpRequest, type PendingMcpRequest } from "../mcpRequest"
import { api } from "../v2-api"
import { ErrorNotice, errorMessage } from "./ManagementUI"

/** Asks the signed-in person whether an MCP client, such as Claude Code or the AI gateway, may act as them. */
export function McpConsentPage({ request, expires, account, onDone }: PendingMcpRequest & { account?: string; onDone: () => void }) {
  const [client, setClient] = React.useState<McpConsent>()
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")

  React.useEffect(() => {
    if (!request) return setError("This link is incomplete. Connect again from the app.")
    // Another site must not be able to trick someone into clicking Allow inside a frame.
    if (window.top !== window) return setError("Open this page in its own tab.")
    let active = true
    void api.mcpConsent(request).then(value => { if (active) setClient(value) }, err => { if (active) setError(errorMessage(err)) })
    return () => { active = false }
  }, [request])

  async function decide(approved: boolean) {
    if (!request) return
    if (Date.now() >= expires) {
      setClient(undefined)
      return setError("This request expired. Connect again from the app.")
    }
    setBusy(true)
    setError("")
    try {
      const { url } = await api.decideMcpConsent(request, approved)
      clearMcpRequest()
      location.replace(url)
    } catch (err) {
      setError(errorMessage(err))
      setBusy(false)
    }
  }

  return <main className="center">
    <section className="login">
      <MoyaiBrand />
      <div className="login-heading">
        <h1>{client ? <>Connect <bdi>{client.clientName}</bdi> to Moyai?</> : "Connect to Moyai"}</h1>
        {account && <p className="muted">{account}</p>}
      </div>
      {error && <ErrorNotice>{error}</ErrorNotice>}
      {client ? <>
        <p>It can start and message your sessions, read their conversations, change their model or harness, and create or edit your automations. Incognito chats stay private, and tool approvals still wait for you in Moyai.</p>
        <p>Continue only if you just started this. The app chose its own name, and you will return to:</p>
        <code className="mcp-consent-callback">{client.redirectUri}</code>
        <p className="muted">You can disconnect it in Settings → Connections.</p>
      </> : !error && <p role="status">Checking this request…</p>}
      <div className="slack-confirm-actions">
        {client ? <>
          <Button variant="ghost" disabled={busy} onClick={() => void decide(false)}>Cancel</Button>
          <Button disabled={busy} onClick={() => void decide(true)}>{busy ? "Connecting…" : "Allow access"}</Button>
        </> : error && <Button onClick={() => { clearMcpRequest(); onDone() }}>Open Moyai</Button>}
      </div>
    </section>
  </main>
}

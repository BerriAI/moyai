import React from "react"
import { Plug } from "lucide-react"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { ErrorNotice, errorMessage, useLoad } from "./ManagementUI"

/** Claude and other MCP clients this person approved. Hidden until there is one. */
export function McpConnections() {
  const { data, error: loadError, refresh } = useLoad(api.mcpConnections)
  const [busy, setBusy] = React.useState<string>()
  const [error, setError] = React.useState("")
  const [confirming, setConfirming] = React.useState<string>()

  async function disconnect(id: string) {
    setBusy(id)
    setError("")
    try {
      await api.disconnectMcp(id)
      await refresh()
    } catch (err) { setError(errorMessage(err)) }
    setBusy(undefined)
    setConfirming(undefined)
  }

  if (!data?.connections.length && !loadError && !error) return null
  return <section className="settings-section-group" aria-label="Connected apps">
    <h2>Connected apps</h2>
    <p className="management-muted">These apps can start and manage Moyai work as you.</p>
    {(error || loadError) && <ErrorNotice>{error || loadError}</ErrorNotice>}
    <div className="connection-list">
      {data?.connections.map(({ id, clientName, createdAt, paused, registration }) => <div key={id} className="connection-row">
        <Plug size={21} aria-hidden="true" />
        <div className="connection-copy">
          <strong>{clientName}</strong>
          <span className="management-status">{confirming === id ? "It will need your approval to connect again."
            : paused ? "Paused while you’re on another team or your sign-in can’t be checked."
              : `Connected ${new Date(createdAt).toLocaleDateString()}`}</span>
          <details className="mcp-connection-details">
            <summary>Connection details</summary>
            {registration ? <dl>
              <dt>OAuth client ID</dt><dd><code>{registration.clientId}</code></dd>
              <dt>Registered callback URLs</dt>
              {registration.redirectUris.map((uri, index) => <dd key={index}><code>{uri}</code></dd>)}
              <dt>Callback used for this approval</dt><dd><code>{registration.redirectUriUsed}</code></dd>
            </dl> : <p>Registration details will be available when you connect again.</p>}
          </details>
        </div>
        {confirming === id ? <>
          <Button variant="ghost" size="sm" disabled={busy !== undefined} onClick={() => setConfirming(undefined)}>Cancel</Button>
          <Button variant="destructive" size="sm" disabled={busy !== undefined} aria-label={`Confirm disconnecting ${clientName}`}
            onClick={() => void disconnect(id)}>{busy === id ? "Disconnecting…" : "Disconnect"}</Button>
        </> : <Button variant="outline" size="sm" disabled={busy !== undefined} aria-label={`Disconnect ${clientName}`}
          onClick={() => setConfirming(id)}>Disconnect</Button>}
      </div>)}
    </div>
  </section>
}

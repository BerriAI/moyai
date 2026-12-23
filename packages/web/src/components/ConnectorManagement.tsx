import React from "react"
import { ExternalLink } from "lucide-react"
import { catalogInstallServer, mcpOperation, type CatalogEntry, type CatalogOAuthClient, type McpOperation, type GatewayMcpServer } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { CopyValue, ErrorNotice, Field, ManagementDialog, errorMessage } from "./ManagementUI"
import { gatewayAction, useGatewayTask } from "./gatewayActions"

const manage = <T,>(operation: McpOperation, signal?: AbortSignal) => gatewayAction<T>({ group: "mcp", operation }, signal)
type Done = (status: string) => void
type DialogProps = { done: Done; close: () => void }
type Server = { server_id: string; server_name: string; description?: string; transport: string; approval_status: string; submitted_by: string; host?: string; auth_type?: string }

/**
 * Installs a catalog connector (admin) or submits it for review (member) with
 * the details the gateway published. Nothing is typed, so no URL or secret can
 * be entered here.
 */
export async function installCatalogConnector(entry: CatalogEntry, request: boolean) {
  const server = catalogInstallServer(entry)
  const operation = mcpOperation.safeParse({ action: request ? "request" : "create", server })
  if (!operation.success) throw new Error(`${entry.name} can't be added automatically. Add it by hand with its endpoint.`)
  await manage(operation.data)
}

export function ConnectorEditor({ server, request, done, close }: DialogProps & { server?: GatewayMcpServer; request: boolean }) {
  const [name, setName] = React.useState(server?.name ?? "")
  const [url, setUrl] = React.useState("")
  const [description, setDescription] = React.useState(server?.description ?? "")
  const [transport, setTransport] = React.useState(server?.transport === "sse" ? "sse" : "http")
  const [auth, setAuth] = React.useState("none")
  const { busy, error, run, clearError } = useGatewayTask()
  const submit = () => run(async () => {
    const operation = mcpOperation.safeParse(server ? {
      action: "update", server_id: server.id, changes: {
        description: description.trim(), ...(url.trim() && { url: url.trim(), transport }),
      },
    } : {
      action: request ? "request" : "create",
      server: { server_name: name.trim(), url: url.trim(), description: description.trim() || undefined, transport, auth_type: auth },
    })
    if (!operation.success) throw new Error("Enter a name and a deployed HTTPS MCP endpoint without a query, credentials or a source repository link.")
    await manage(operation.data)
    done(request ? "Request submitted for admin review." : "Connector saved. Test access before using its tools.")
  })
  return <ManagementDialog open title={server ? "Edit " + name : request ? "Request connector" : "Add connector"}
    onOpenChange={open => { if (!open && !busy) close() }}
    footer={<><Button variant="ghost" disabled={busy} onClick={close}>Cancel</Button>
      <Button type="submit" form="connector-editor" disabled={busy}>{busy ? "Saving…" : server ? "Save changes" : request ? "Submit request" : "Add connector"}</Button></>}>
    <form id="connector-editor" className="gateway-form" onChange={clearError} onSubmit={e => { e.preventDefault(); void submit() }}>
      {!server && <Field label="Name" hint="Use a short tool prefix without spaces."><input required pattern="[a-zA-Z0-9_.\-]+" maxLength={128} value={name} onChange={e => setName(e.target.value)} placeholder="Calendar" /></Field>}
      <Field label={server ? "Replace endpoint (optional)" : "MCP endpoint"} hint={server ? "Leave blank to keep the current endpoint." : "Use the running server’s HTTPS address."}>
        <input required={!server} type="url" value={url} onChange={e => setUrl(e.target.value)} placeholder="https://example.org/mcp" />
      </Field>
      {(!server || url) && <Field label="Transport"><select className="management-input" value={transport} onChange={e => setTransport(e.target.value)}>
        <option value="http">Streamable HTTP</option><option value="sse">Server-sent events</option>
      </select></Field>}
      {!server && <Field label="Authentication" hint={auth === "none" ? undefined : "Each person connects their own account after registration."}>
        <select className="management-input" value={auth} onChange={e => setAuth(e.target.value)}>
          <option value="none">None</option><option value="oauth2">OAuth</option>
          <option value="api_key">API key</option><option value="bearer_token">Bearer token</option>
        </select>
      </Field>}
      <Field label="Description (optional)"><textarea rows={2} value={description} onChange={e => setDescription(e.target.value)} /></Field>
      {error && <ErrorNotice>{error}</ErrorNotice>}
    </form>
  </ManagementDialog>
}

/** Saves the OAuth client an admin registered with the vendor. The secret goes to the gateway and is never read back. */
export function ConnectorSetup({ server, client, done, close }: DialogProps & { server: GatewayMcpServer; client?: CatalogOAuthClient }) {
  const [clientId, setClientId] = React.useState("")
  const [clientSecret, setClientSecret] = React.useState("")
  const { busy, error, run, clearError } = useGatewayTask()
  const vendor = client?.vendor ?? "the vendor"
  return <ManagementDialog open title={"Set up " + server.name}
    description={`Create an OAuth client with ${vendor} once. After that, each person can connect their own account.`}
    onOpenChange={open => { if (!open && !busy) close() }}
    footer={<><Button variant="ghost" disabled={busy} onClick={close}>Cancel</Button>
      <Button type="submit" form="connector-setup" disabled={busy || !clientId.trim() || !clientSecret.trim()}>{busy ? "Saving…" : "Save"}</Button></>}>
    <form id="connector-setup" className="gateway-form" onChange={clearError} onSubmit={e => {
      e.preventDefault()
      void run(async () => {
        await api.saveConnectorOAuthClient(server.id, { clientId: clientId.trim(), clientSecret: clientSecret.trim() })
        done(`${server.name} is set up. Connect your account to use it.`)
      })
    }}>
      {client?.setupUrl && <a className="integration-doc-link" href={client.setupUrl} target="_blank" rel="noreferrer">
        Open {vendor} setup page<ExternalLink size={13} /></a>}
      {client?.redirectUri && <CopyValue value={client.redirectUri} label="Redirect URI" />}
      <Field label="Client ID"><input required autoComplete="off" spellCheck={false} disabled={busy} value={clientId} onChange={e => setClientId(e.target.value)} /></Field>
      <Field label="Client secret" hint="Stored on your gateway. Moyai doesn't keep it or show it again.">
        <input required type="password" autoComplete="new-password" disabled={busy} value={clientSecret} onChange={e => setClientSecret(e.target.value)} /></Field>
      {error && <ErrorNotice>{error}</ErrorNotice>}
    </form>
  </ManagementDialog>
}

export function ConnectorReviews({ done, close, canReview }: DialogProps & { canReview: boolean }) {
  const [requests, setRequests] = React.useState<Server[]>()
  const [problem, setProblem] = React.useState("")
  const [selected, select] = React.useState<Server>()
  const [notes, setNotes] = React.useState("")
  const { busy, error, run } = useGatewayTask()
  React.useEffect(() => {
    const controller = new AbortController()
    void manage<{ items: Server[] }>({ action: "submissions" }, controller.signal)
      .then(result => setRequests(result.items.filter(item => item.approval_status === "pending_review")))
      .catch(e => { if (!controller.signal.aborted) setProblem(errorMessage(e)) })
    return () => controller.abort()
  }, [])
  return <ManagementDialog open title="Connector requests" onOpenChange={open => { if (!open && !busy) close() }}>
    {(error || problem) && <ErrorNotice>{error || problem}</ErrorNotice>}
    {selected ? <div className="gateway-form">
      <strong>{selected.server_name}</strong>
      <p>{selected.description}</p>
      <span>{selected.host || "Unknown host"} · {selected.transport} · {selected.auth_type || "No authentication"}</span>
      <small>Requested by {selected.submitted_by}</small>
      {canReview && <>
        <Field label="Reason if rejected (optional)"><input value={notes} onChange={e => setNotes(e.target.value)} /></Field>
        <div className="management-actions">
          <Button variant="outline" disabled={busy} onClick={() => void run(async () => {
            await manage({ action: "reject", server_id: selected.server_id, review_notes: notes.trim() || undefined })
            done("Request rejected.")
          })}>Reject</Button>
          <Button disabled={busy || !selected.host} onClick={() => void run(async () => {
            await manage({ action: "approve", server_id: selected.server_id })
            done("Request approved. Test access before using the connector.")
          })}>Approve</Button>
        </div>
      </>}
      <Button variant="ghost" onClick={() => { select(undefined); setNotes("") }}>Back to requests</Button>
    </div> : requests ? requests.length ? requests.map(item =>
      <button key={item.server_id} className="management-row integration-link" onClick={() => select(item)}>
        <span className="management-row-copy"><strong>{item.server_name}</strong><small>{item.host}</small></span>
        <span className="management-muted">{item.submitted_by}</span>
      </button>) : <p>No pending requests.</p> : !problem && <p role="status">Loading requests…</p>}
  </ManagementDialog>
}

export function ConnectorControls({ server, actions, edit, done, refresh }: {
  server: GatewayMcpServer; actions: string[]; edit: () => void; done: Done; refresh: () => void
}) {
  const { busy, run, error } = useGatewayTask()
  const [tools, setTools] = React.useState<{ name: string }[]>()
  const [confirm, setConfirm] = React.useState(false)
  const [key, setKey] = React.useState("")
  const server_id = server.id
  const controls = React.useRef<HTMLDivElement>(null)
  // A late response must not close a different connector's dialog.
  const finish = (message: string) => {
    if (controls.current) done(message)
    else refresh()
  }
  return <div ref={controls} className="gateway-form">
    {server.byok && actions.includes("disconnect") && <form className="gateway-form" onSubmit={e => {
      e.preventDefault()
      void run(async () => {
        const response = await fetch("/api/integrations/mcps/" + encodeURIComponent(server_id) + "/credential", {
          method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ credential: key }),
        })
        if (!response.ok) throw new Error("Couldn’t save this connector key. Check your access.")
        setKey("")
        finish("Key saved. Test access to verify the connection.")
      })
    }}>
      <Field label="Personal connector key"><input autoComplete="off" type="password" required disabled={busy} value={key} onChange={e => setKey(e.target.value)} /></Field>
      <Button disabled={busy || !key.trim()} variant="outline" type="submit">Save key</Button>
    </form>}
    {error && <ErrorNotice>{error}</ErrorNotice>}
    {tools && <div role="status">{tools.length ? <><strong>Available tools</strong>{tools.map(t => <p key={t.name}>{t.name}</p>)}</>
      : "No tools available. Check sign-in, server health and access."}</div>}
    <div className="management-actions">
      {actions.includes("tools") && <Button disabled={busy} onClick={() => void run(async () => {
        setTools(undefined)
        setTools((await manage<{ tools: { name: string }[] }>({ action: "tools", server_id })).tools)
      })}>Test access</Button>}
      {actions.includes("update") && <Button disabled={busy} variant="outline" onClick={edit}>Edit</Button>}
      {actions.includes("disconnect") && server.userConnection === "connected" && <Button variant="outline" disabled={busy} onClick={() => void run(async () => {
        await manage({ action: "disconnect", kind: server.byok ? "byok" : "oauth2", server_id })
        finish("Account disconnected.")
      })}>Disconnect</Button>}
      {actions.includes("delete") && <Button variant="ghost" disabled={busy} onClick={() => setConfirm(true)}>Delete</Button>}
    </div>
    {confirm && <>
      <p>Delete this connector for everyone on the gateway?</p>
      <Button disabled={busy} onClick={() => void run(async () => {
        await manage({ action: "delete", server_id })
        finish("Deletion requested.")
      })}>Confirm deletion</Button>
      <Button variant="ghost" onClick={() => setConfirm(false)}>Cancel</Button>
    </>}
  </div>
}

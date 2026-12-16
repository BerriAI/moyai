import React from "react"
import { connectorLabel, connectorVariant, type ConnectorCatalog, type ConnectorSetup, type GatewayMcpServer } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { ErrorNotice, Field, ManagementDialog, errorMessage } from "./ManagementUI"
import { ConnectorIcon } from "./Mention"

export function authorizationUrl(dashboard: string, id: string) {
  const url = new URL(dashboard)
  url.searchParams.set("server", id)
  url.searchParams.set("server_tab", "tools")
  return url.href
}

export function ConnectorSetupDialog({ catalog, initial, close, refresh, select, dashboard }: {
  catalog: ConnectorCatalog
  initial?: string
  close: () => void
  refresh: () => Promise<void>
  select: (server: GatewayMcpServer) => void
  dashboard?: string
}) {
  const preset = initial?.replace(/^(share|setup)-/, "")
  const [provider, setProvider] = React.useState<ConnectorSetup["provider"] | undefined>(
    preset === "linear" || preset === "pylon" ? preset : undefined)
  const [audience, setAudience] = React.useState<ConnectorSetup["audience"]>(
    initial?.startsWith("share-") && catalog.teams.length && catalog.action === "configure" ? "teams" : "personal")
  const [selected, setSelected] = React.useState<string[]>(catalog.teams.length === 1 ? [catalog.teams[0].id] : [])
  // Keep an ID only for unchanged retries. Never retain the token to compare attempts.
  const requestId = React.useRef<string | undefined>(undefined)
  function resetAttempt() {
    requestId.current = undefined
    setError("")
  }
  const [region, setRegion] = React.useState<"us" | "eu">("us")
  const [writes, setWrites] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const [result, setResult] = React.useState<{ id: string; status: string }>()
  const request = catalog.action === "request"
  const name = provider && connectorLabel(provider)
  const shared = audience !== "personal"
  const organization = catalog.teams.filter(team => team.in_organization)
  const created = result && catalog.mcps.find(server => server.id === result.id)
  const formId = React.useId()

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!provider || busy || catalog.action === "none" || duplicate || (request && pending)) return
    const form = event.currentTarget
    const data = new FormData(form)
    if (shared) requestId.current ??= crypto.randomUUID()
    setBusy(true)
    setError("")
    try {
      const receipt = await api.setupConnector({
        provider, action: catalog.action, audience, teams: data.getAll("team").map(String),
        region,
        read_only: !writes,
        ...(shared ? { request_id: requestId.current, token: String(data.get("token") || "").trim() } : {}),
      })
      form.reset()
      setResult(receipt)
      await refresh()
    } catch (reason) {
      setError(errorMessage(reason))
    } finally { setBusy(false) }
  }

  const action = request ? "Request connector" : "Add connector"
  const submitLabel = request ? "Send request" : shared ? "Connect and share" : "Continue to sign in"
  const duplicate = provider && !shared && catalog.mcps.find(server => {
    if (connectorLabel(server.name) !== name || server.state === "external") return false
    const variant = connectorVariant(server.name)
    if (request) return !variant || variant.region === region
    return variant && !variant.shared && variant.region === region && variant.readOnly === !writes
  })
  // Older personal names don't encode region or tool access. Offer the existing
  // connection without assuming that it matches the selected settings.
  const legacy = !request && !shared && !duplicate && catalog.mcps.find(server =>
    server.state !== "external" && connectorLabel(server.name) === name &&
    !connectorVariant(server.name) && /_personal(?:_[a-f0-9]{12})?$/.test(server.name))
  const pending = provider && catalog.pending.some(key => connectorLabel(key) === name &&
    (connectorVariant(key)?.region ?? region) === region)
  return <ManagementDialog open onOpenChange={open => { if (!open && !busy) close() }}
    title={name ? (request ? "Request " : "Connect ") + name : action}
    description={!provider ? "Choose a connector for this workspace." : undefined}
    footer={result ? <>
      <Button variant="outline" onClick={close}>Done</Button>
      {result.status === "created" && !shared && created?.state !== "connected" && dashboard &&
        <Button asChild><a href={authorizationUrl(dashboard, result.id)} target="_blank" rel="noreferrer">Sign in to {name}</a></Button>}
      {result.status === "sharing_failed" && dashboard &&
        <Button asChild><a href={dashboard} target="_blank" rel="noreferrer">Check access in LiteLLM</a></Button>}
    </> : provider ? <>
      <Button variant="ghost" disabled={busy} onClick={() => { setProvider(undefined); setAudience("personal"); setRegion("us"); setWrites(false); resetAttempt() }}>Back</Button>
      {duplicate ? <Button onClick={() => { close(); select(duplicate) }}>View connector</Button>
        : !(pending && request) && <Button form={formId} disabled={busy || (audience === "teams" && !selected.some(id => catalog.teams.some(t => t.id === id)))}>{busy ? "Saving…" : legacy ? "Add separate connection" : submitLabel}</Button>}
    </> : dashboard && <Button variant="ghost" asChild><a href={dashboard} target="_blank" rel="noreferrer">More connectors in LiteLLM</a></Button>}>
    {!provider ? (["pylon", "linear"] as const).map(key =>
      <button className="management-row integration-link" key={key} onClick={() => setProvider(key)}>
        <ConnectorIcon name={key} /><span className="management-row-copy"><strong>{connectorLabel(key)}</strong>
        <small>{key === "pylon" ? "Customer tickets and conversations" : "Team issues and projects"}</small></span>
      </button>) : result ? <p role="status">
        {result.status === "pending" ? "Sent for admin review. Your request will appear in Integrations."
          : result.status === "sharing_failed" ? "The connector was saved, but team access could not be confirmed. Check access before retrying."
          : !shared && created?.state === "connected" ? "Connected. Type @ in chat to use this connector."
          : !shared ? "Finish signing in through LiteLLM, then return to Moyai."
          : created ? "Access was granted. Type @ in chat to use this connector."
          : "Saved. Refresh Integrations to check availability."}
      </p> : <form id={formId} onSubmit={submit} onChangeCapture={resetAttempt} className="integration-details">
      {!request && <Field label="Available to">
        <select className="management-input" value={audience} disabled={busy}
          onChange={event => setAudience(event.target.value as ConnectorSetup["audience"])}>
          <option value="personal">Just me</option>
          {catalog.teams.length > 0 && <option value="teams">Specific teams</option>}
          {organization.length > 0 && <option value="organization">All current teams in my organization</option>}
        </select>
      </Field>}
        {provider === "pylon" && <Field label="Pylon region"><select className="management-input" value={region} disabled={busy} onChange={event => setRegion(event.target.value === "eu" ? "eu" : "us")}>
          <option value="us">United States</option><option value="eu">Europe</option>
        </select></Field>}
        {!request && <div><strong>Tool access</strong>
          <p className="management-muted">{provider === "pylon" ? "Read tickets, messages, threads and accounts." : "Read issues and team details."}</p>
          <label className="management-check"><input type="checkbox" checked={writes} disabled={busy} onChange={event => setWrites(event.target.checked)} />
            {provider === "pylon" ? "Also create threads, add notes and link issues" : "Also create and update issues"}</label>
        </div>}
      {duplicate ? <p>{name} is already configured. Open the existing connector to check its status.</p>
        : pending && request ? <p role="status">Pending admin approval</p> : <>
        {legacy && <div>
          <p>An older {name} connection exists. Check its settings before adding another.</p>
          <Button type="button" variant="outline" disabled={busy} onClick={() => { close(); select(legacy) }}>View connector</Button>
        </div>}
        {audience === "teams" && <fieldset className="connector-teams" disabled={busy}><legend>Teams with access</legend>
          {catalog.teams.map(team => <label className="management-check" key={team.id}>
            <input type="checkbox" name="team" value={team.id} checked={selected.includes(team.id)}
              onChange={event => setSelected(event.target.checked ? [...selected, team.id] : selected.filter(id => id !== team.id))} />{team.name}
          </label>)}</fieldset>}
        {audience === "organization" && <p className="management-muted">Sharing with {organization.map(t => t.name).join(", ")}. New teams need a separate grant.</p>}
        {shared ? <Field label={name + " API token"} hint={provider === "pylon"
          ? "Everyone acts as this account. Use a dedicated Pylon account with the MCP Access role."
          : "Everyone acts as this account. Use a dedicated account with limited permissions."}>
          <input type="password" autoComplete="off" name="token" required disabled={busy} maxLength={4096} />
        </Field> : <p className="management-muted">{request
          ? "An admin will review your request. If approved, sign in with your own account."
          : "Only your account will be connected. You’ll sign in through LiteLLM."}</p>}
        {error && <ErrorNotice>{error}</ErrorNotice>}
      </>}
    </form>}
  </ManagementDialog>
}

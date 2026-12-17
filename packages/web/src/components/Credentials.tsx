import React from "react"
import { Building2, Clock3, KeyRound, Plus, Save, ShieldCheck, UserRound, UsersRound, X } from "lucide-react"
import type { Credential, CredentialRequest, CredentialView } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import "./credentials.css"

const message = (error: unknown) => error instanceof Error ? error.message : "Credential unavailable."
const audiences = [["user", "Only me", UserRound], ["team", "Team", UsersRound], ["organization", "Organization", Building2]] as const

function Summary({ item, view }: { item: Credential; view: CredentialView }) {
  return <div className="credential-summary">
    <strong>{item.name}</strong>
    <small>{item.scope === "user" ? "Only me" : view[item.scope]} · {item.use === "shell" ? "Shell / SDK" : "Gateway tool"}</small>
    <code>{item.target}</code>
    <small>{item.expires ? `Expires ${new Date(item.expires).toLocaleString()}` : "Saved permanently"}</small>
  </div>
}

function ValueInput() {
  return <label>Value<input type="password" name="value" autoComplete="new-password" spellCheck={false} required maxLength={16384} /></label>
}

function CredentialForm({ view, busy, attach }: {
  view: CredentialView; busy: boolean; attach: (input: object) => void
}) {
  const { request } = view
  const [scope, setScope] = React.useState<Credential["scope"]>("user")
  const [temporary, setTemporary] = React.useState(true)
  const [use, setUse] = React.useState(request?.use ?? "shell")
  const [servers, setServers] = React.useState<{ id: string; name: string }[]>([])
  React.useEffect(() => {
    if (request || use !== "tool") return
    const controller = new AbortController()
    void api.listGatewayMcps(controller.signal).then(res => setServers(res.mcps)).catch(() => {})
    return () => controller.abort()
  }, [use, request])
  const shared = scope !== "user"
  const canSave = !shared || view.admin
  function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const input = event.currentTarget.elements.namedItem("value") as HTMLInputElement
    input.value = ""
    attach({ ...Object.fromEntries(form), use, scope, temporary, request: request?.id })
  }
  return (
    <form className="credential-form" onSubmit={submit}>
      <label>Credential name<input name="name" autoComplete="off" placeholder="Staging orders" required maxLength={100} /></label>
      <ValueInput />
      {!request && <div className="credential-options">
        <button type="button" aria-pressed={use === "shell"} onClick={() => setUse("shell")}>Shell / SDK</button>
        <button type="button" aria-pressed={use === "tool"} onClick={() => setUse("tool")}>Gateway tool</button>
      </div>}
      <label>{use === "shell" ? "Environment variable" : "Gateway MCP server ID"}
        <input key={use} name="target" defaultValue={request?.target} readOnly={!!request} required maxLength={128}
          list={use === "tool" ? "credential-servers" : undefined} autoComplete="off" spellCheck={false}
          placeholder={use === "shell" ? "STAGING_API_TOKEN" : "Choose a server or enter its ID"} />
        <datalist id="credential-servers">{servers.map(server => <option key={server.id} value={server.id}>{server.name}</option>)}</datalist>
      </label>
      <fieldset><legend>Who can use it?</legend><div className="credential-options">
        {audiences.map(([id, label, Icon]) => <button type="button" key={id} aria-pressed={scope === id}
          disabled={id !== "user" && !view[id]} onClick={() => {
            setScope(id)
            if (id !== "user" && !view.admin) setTemporary(true)
          }}><Icon size={17} />{label}{id !== "user" && <small>{view[id] || "Unavailable"}</small>}</button>)}
      </div></fieldset>
      <fieldset><legend>How long should we keep it?</legend><div className="credential-options">
        <button type="button" aria-pressed={temporary} onClick={() => setTemporary(true)}><Clock3 size={15} />This session only</button>
        <button type="button" disabled={!canSave} aria-pressed={!temporary} onClick={() => setTemporary(false)}><Save size={15} />Save permanently</button>
      </div></fieldset>
      <small>{!canSave ? "Only admins can save shared credentials permanently." : temporary ? "Removed when you end this session or after 24 hours of inactivity."
        : shared ? `Moyai will reuse this for ${view[scope]} members when it’s the only match.`
          : "Moyai will reuse this in future sessions when it’s the only match."}</small>
      {use === "shell" && <small><ShieldCheck size={15} /> {shared && !temporary ? `${view[scope]} members can run code that reads this value.` : "The command you authorize can read this value."}</small>}
      <Button type="submit" disabled={busy}>{temporary ? "Attach to session" : "Save and attach"}</Button>
    </form>
  )
}

export function SessionCredentials({ session, running }: { session: string; running: boolean }) {
  const dialog = React.useRef<HTMLDialogElement>(null)
  const [view, setView] = React.useState<CredentialView>()
  const [pending, setPending] = React.useState<CredentialRequest>()
  const [attachedCount, setAttachedCount] = React.useState(0)
  const [adding, setAdding] = React.useState(false)
  const [open, setOpen] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  React.useEffect(() => {
    let active = true
    async function poll() {
      const status = await api.pendingCredential(session).catch(() => null)
      if (!active || !status) return
      setPending(running ? status.request : undefined)
      setAttachedCount(status.attachedCount)
    }
    void poll()
    const timer = running ? setInterval(poll, 2000) : undefined
    return () => { active = false; clearInterval(timer) }
  }, [running, session])
  const refresh = async () => {
    const data = await api.credentials(session)
    setView(data)
    setPending(data.request)
    setAttachedCount(data.attached.length)
  }
  async function perform(action: () => Promise<unknown>, close = false) {
    setBusy(true)
    setError("")
    try {
      await action()
      await refresh()
      if (close) dialog.current?.close()
    } catch (e) { setError(message(e)) }
    finally { setBusy(false) }
  }
  function show() {
    setView(undefined)
    setAdding(false)
    setOpen(true)
    dialog.current?.showModal()
    setError("")
    void refresh().catch(e => setError(message(e)))
  }
  const attached = view?.items.filter(item => view.attached.includes(item.id)) ?? []
  const request = view?.request
  const saved = view?.items.filter(item => !item.temporary &&
    (!request || (item.target === request.target && item.use === request.use)) &&
    !attached.some(current => current.target === item.target && current.use === item.use)) ?? []
  const choosing = request && saved.length > 0
  const showForm = request ? !choosing : adding || (!saved.length && !attached.length)
  const title = choosing ? "Choose a credential" : request || showForm ? "Attach credential" : "Session credentials"
  return <div className="credential-entry">
    {pending ? <div className="credential-request" role="status">
      <strong><KeyRound size={16} /> Credential needed</strong>
      <p>{pending.reason}</p><code>{pending.target}</code>
      <div className="credential-actions">
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => void perform(() => api.attachCredential(session, { skip: pending.id }))}>Skip request</Button>
        <Button size="sm" disabled={busy} onClick={show}>Attach credential</Button>
      </div>
    </div> : <Button size="sm" variant="ghost" onClick={show}><KeyRound size={15} />Credentials{attachedCount > 0 && ` (${attachedCount})`}</Button>}
    {error && !open && <small role="alert">{error}</small>}
    <dialog className="credential-panel" ref={dialog} aria-label={title} onClose={() => setOpen(false)}>
      <header><h2>{title}</h2><Button variant="ghost" aria-label="Close" onClick={() => dialog.current?.close()}><X size={18} /></Button></header>
      {error && <p role="alert">{error}</p>}
      {open && !view && !error && <small>Loading credentials…</small>}
      {open && view && <>
        {request && <p>{request.reason}</p>}
        {!request && attached.length > 0 && <section className="credential-list">
          <h3>Attached to this session</h3>
          {attached.map(item => <div key={item.id} className="credential-row">
            <Summary item={item} view={view} />
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void perform(() => api.removeCredential(session, item.id))}>Remove from session</Button>
          </div>)}
          <Button variant="outline" disabled={busy} onClick={() => void perform(() => api.removeCredential(session), true)}>Remove all from session</Button>
        </section>}
        {showForm && <CredentialForm key={request?.id} view={view} busy={busy}
          attach={data => void perform(() => api.attachCredential(session, data), true)} />}
        {!request && !showForm && <Button variant="outline" disabled={busy} onClick={() => setAdding(true)}>
          <Plus size={15} />Add credential
        </Button>}
        {saved.length > 0 && <section className="credential-list">
          {!request && <h3>Saved credentials</h3>}
          {saved.map(item => <div className="credential-row" key={item.id}>
            <Summary item={item} view={view} />
            <Button size="sm" disabled={busy} onClick={() => void perform(() =>
              api.attachCredential(session, { id: item.id, request: request?.id }), true)}>Attach to session</Button>
          </div>)}
        </section>}
      </>}
    </dialog>
  </div>
}

export function SavedCredentials() {
  const [view, setView] = React.useState<CredentialView>()
  const [rotating, setRotating] = React.useState("")
  const [error, setError] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  async function update(action?: () => Promise<unknown>) {
    setError("")
    setBusy(true)
    try {
      await action?.()
      setView(await api.credentials())
      setRotating("")
    } catch (e) { setError(message(e)) }
    finally { setBusy(false) }
  }
  React.useEffect(() => { void update() }, [])
  return <section className="credential-list">
    <h1>Credentials</h1>
    {error && <p role="alert">{error}</p>}
    {view?.items.length === 0 && <p>Choose Save permanently when attaching a credential to reuse it here.</p>}
    {view?.items.map(item => <div key={item.id}>
      <div className="credential-row">
        <Summary item={item} view={view} />
        {item.manage && <div className="credential-actions">
          <Button variant="outline" disabled={busy} onClick={() => setRotating(rotating === item.id ? "" : item.id)}>{rotating === item.id ? "Cancel" : "Rotate"}</Button>
          <Button variant="ghost" disabled={busy} onClick={() => {
            if (window.confirm(`Delete ${item.name} and revoke access in all sessions?`)) void update(() => api.deleteCredential(item.id))
          }}>Delete</Button>
        </div>}
      </div>
      {rotating === item.id && <form className="credential-form" onSubmit={event => {
        event.preventDefault()
        const value = String(new FormData(event.currentTarget).get("value"))
        event.currentTarget.reset()
        void update(() => api.rotateCredential(item.id, value))
      }}><ValueInput /><Button type="submit" disabled={busy}>Replace value</Button></form>}
    </div>)}
  </section>
}

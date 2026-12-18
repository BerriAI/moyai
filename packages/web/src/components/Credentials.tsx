import React from "react"
import { Building2, Clock3, KeyRound, Plus, Save, ShieldCheck, UserRound, UsersRound, X } from "lucide-react"
import type { Credential, CredentialRequest, CredentialService, CredentialView } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import "./credentials.css"

const message = (error: unknown) => error instanceof Error ? error.message : "Credential unavailable."
const route = (target: CredentialService, resource?: string) => `${target.method} https://${target.host}${target.path.replace("{id}", resource ?? "{id}")}`

function Summary({ item, view }: { item: Credential; view: CredentialView }) {
  return <div className="credential-summary">
    <strong>{item.name}</strong>
    <small>{item.shared === "organization" ? "Organization" : item.shared ? view.team ?? "Team" : "Only me"}</small>
    <code>{item.target}</code>
    <small>{item.expires ? `Expires ${new Date(item.expires).toLocaleString()}` : "Saved permanently"}</small>
  </div>
}

function ValueInput() {
  return <label>Value<input type="password" name="value" autoComplete="new-password" spellCheck={false} required maxLength={16384} /></label>
}

function ResourceInput() {
  return <label>Resource ID<input name="resource" required pattern="[0-9]+" maxLength={32} /></label>
}

function CredentialForm({ view, busy, attach }: { view: CredentialView; busy: boolean; attach: (input: object) => void }) {
  const { request } = view
  const [shared, setShared] = React.useState<Credential["shared"]>(null)
  const [temporary, setTemporary] = React.useState(true)
  const [selected, setSelected] = React.useState(request?.target ?? view.targets[0]?.id)
  const target = view.targets.find(item => item.id === selected)
  if (!target) return <p>Ask an administrator to register this service before attaching a credential.</p>
  function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const input = event.currentTarget.elements.namedItem("value") as HTMLInputElement
    input.value = ""
    attach({ name: form.get("name"), value: form.get("value"), target: target!.id, temporary, shared: temporary ? null : shared,
      resource: request ? undefined : form.get("resource") || undefined, request: request?.id })
  }
  return (
    <form className="credential-form" onSubmit={submit}>
      {!request && <label>Service<select value={selected} onChange={event => setSelected(event.target.value)}>
        {view.targets.map(item => <option key={item.id} value={item.id}>{item.id} · {item.host}</option>)}
      </select></label>}
      {!request && <small>{route(target)}</small>}
      {!request && target.path.includes("{id}") && <ResourceInput />}
      <label>Credential name<input name="name" autoComplete="off" placeholder="Staging orders" required maxLength={100} /></label>
      <ValueInput />
      <fieldset><legend>How long should we keep it?</legend><div className="credential-options">
        <button type="button" aria-pressed={temporary} onClick={() => setTemporary(true)}><Clock3 size={15} />This session only</button>
        <button type="button" aria-pressed={!temporary} onClick={() => setTemporary(false)}><Save size={15} />Save permanently</button>
      </div></fieldset>
      {!temporary && (view.team || view.organization) && <fieldset><legend>Who can use it?</legend><div className="credential-options">
        <button type="button" aria-pressed={!shared} onClick={() => setShared(null)}><UserRound size={17} />Only me</button>
        {view.team && <button type="button" aria-pressed={shared === "team"} onClick={() => setShared("team")}><UsersRound size={17} />{view.team}</button>}
        {view.organization && <button type="button" aria-pressed={shared === "organization"} onClick={() => setShared("organization")}><Building2 size={17} />Organization</button>}
      </div></fieldset>}
      <small>{temporary ? "Only you can use this. Deleted when you remove it or delete the session, or after 24 hours without use."
        : shared === "organization" ? "Moyai will reuse this for everyone in your organization when it’s the only match."
          : shared ? `Moyai will reuse this for ${view.team} members when it’s the only match.`
          : "Moyai will reuse this in future sessions when it’s the only match."}</small>
      <small><ShieldCheck size={15} /> Any code in this workspace can use the approved operation while it is attached.</small>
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
      setPending(status.request)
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
  // The agent can ask, or its question can end, while the panel is open.
  React.useEffect(() => {
    if (open && view && pending?.id !== view.request?.id) void refresh().catch(e => setError(message(e)))
  }, [open, pending?.id])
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
  const requested = view?.targets.find(item => item.id === request?.target)
  const saved = view?.items.filter(item => !item.expires && !view.attached.includes(item.id) &&
    (request ? item.target === request.target : !attached.some(current => current.target === item.target))) ?? []
  const showForm = adding || (!saved.length && (!!request || !attached.length))
  const title = request && saved.length ? "Choose a credential" : request || showForm ? "Attach credential" : "Session credentials"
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
        {request && requested && <section className="credential-summary">
          <strong>{requested.id}</strong>
          <code>{route(requested, request.resource)}</code>
        </section>}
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
        {!showForm && <Button variant="outline" disabled={busy} onClick={() => setAdding(true)}>
          <Plus size={15} />{request ? "Enter another credential" : "Add credential"}
        </Button>}
        {saved.length > 0 && <section className="credential-list">
          {!request && <h3>Saved credentials</h3>}
          {saved.map(item => <form className="credential-row" key={item.id} onSubmit={event => {
            event.preventDefault()
            const resource = new FormData(event.currentTarget).get("resource") || undefined
            void perform(() => api.attachCredential(session, { id: item.id, request: request?.id, resource }), true)
          }}>
            <Summary item={item} view={view} />
            {!request && view.targets.find(target => target.id === item.target)?.path.includes("{id}") && <ResourceInput />}
            <Button type="submit" size="sm" disabled={busy}>Attach to session</Button>
          </form>)}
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

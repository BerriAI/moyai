import React from "react"
import { BookOpenText, Bot, Building2, Check, ChevronRight, Eye, Pencil, Plus, RefreshCw, Trash2, UserRound, Users } from "lucide-react"
import type { KnowledgeEntry, KnowledgePage, KnowledgeResult, KnowledgeSpace } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { CopyValue, EmptyState, ErrorNotice, Field, ManagementDialog, PanelHeader, SearchField, errorMessage } from "./ManagementUI"
import { formatRelativeTime } from "./kanbanState"
import "./knowledge.css"

const flag = "litellm_settings:\n  beta_memory_features_enabled: true"
const labels = { all: "All", personal: "Personal", team: "Teams", org: "Organizations", agent: "Bots" }
const icons = { personal: UserRound, team: Users, org: Building2, agent: Bot }
type Tab = keyof typeof labels
type Draft = { space: KnowledgeSpace; entry?: KnowledgeEntry }

function Setup({ enabledVersion, retry }: { enabledVersion: boolean; retry: () => void }) {
  return <div className="knowledge-setup">
    <PanelHeader title="Knowledge" description="Connect LiteLLM memory so your agents can remember things across chats." />
    <ol>
      <li><span>{enabledVersion ? <Check size={16} /> : 1}</span><div>
        <h2>{enabledVersion ? "LiteLLM supports memory content search" : "Upgrade LiteLLM to v1.116.0 or later"}</h2>
        {!enabledVersion && <p>Ask your admin to install a gateway build with memory content search and apply the database migrations.</p>}
      </div></li>
      <li><span>2</span><div><h2>Enable beta memory features</h2>
        <p>Add this to the gateway’s <code>config.yaml</code> and restart the gateway workers.</p>
        <CopyValue label="Memory settings" value={flag} multiline />
        <p>PostgreSQL is enough to save and search knowledge. Sign in with your own gateway account.</p>
        <p>For bot knowledge, Moyai’s service account also needs to register agents and manage users and keys.</p>
      </div></li>
      <li><span>3</span><div><h2>Add S3 Vectors <small>Optional</small></h2>
        <p>Recommended for large collections. For semantic search, you can also keep embeddings in PostgreSQL.</p>
        <details><summary><ChevronRight size={14} />Show configuration</summary>
          <p>Choose an embedding model on the gateway. Create a cosine index in an S3 vector bucket with the same dimensions as the model. Grant the gateway access and replace the example names below.</p>
          <CopyValue label="S3 Vectors settings" multiline value={flag + '\n  memory_embedding_model: memory-embeddings\n  memory_s3_vector_index: "example-memory-vectors:facts"'} />
          <p>Restart the gateway. Embeddings can incur charges. If you switch later, re-save older entries to include them in semantic search.</p>
        </details>
      </div></li>
    </ol>
    <Button onClick={retry}><RefreshCw />Check again</Button>
  </div>
}

function audience(space: KnowledgeSpace) {
  switch (space.scope) {
    case "personal": return "Only you can see this knowledge."
    case "team": return "Shared with everyone on the " + space.name + " team."
    case "org": return "Shared with everyone in " + space.name + "."
    case "agent": return "Available to everyone who can use " + space.name + "."
  }
}

function Editor({ draft, spaces, botId, close, done }: {
  draft: Draft; spaces: KnowledgeSpace[]; botId?: string; close: () => void; done: () => void
}) {
  const { entry } = draft
  const [space, setSpace] = React.useState(draft.space)
  const [value, setValue] = React.useState(entry?.value ?? "")
  const [confirm, setConfirm] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const writable = !entry || entry.can_edit
  async function save() {
    setBusy(true)
    setError("")
    const content = value.trim()
    try {
      if (entry) await api.saveKnowledge(confirm ? "DELETE" : "PUT", entry.memory_id, confirm ? undefined : { content }, botId)
      else await api.saveKnowledge("POST", undefined, { content, scope: space.scope, scope_id: space.scope_id }, botId)
      done()
    } catch (err) { setError(errorMessage(err)); setBusy(false) }
  }
  return <ManagementDialog open onOpenChange={open => { if (!open && !busy) close() }}
    title={confirm ? "Delete knowledge?" : !entry ? "Add knowledge" : writable ? "Edit knowledge" : "Saved knowledge"}
    description={confirm ? "This removes the entry from " + space.name + " for everyone with access." : undefined}
    footer={<>
      {entry && writable && !confirm && <Button className="mr-auto" variant="ghost" disabled={busy} onClick={() => setConfirm(true)}><Trash2 />Delete</Button>}
      <Button variant="outline" disabled={busy} onClick={() => confirm ? setConfirm(false) : close()}>{writable ? "Cancel" : "Done"}</Button>
      {writable && <Button variant={confirm ? "destructive" : "default"} disabled={busy || (!confirm && !value.trim())} onClick={save}>
        {confirm ? "Delete" : entry ? "Save changes" : "Save"}
      </Button>}
    </>}>
    {!confirm && <>
      {entry ? <strong>{space.name}</strong> : <Field label="Save in">
        <select value={spaces.indexOf(space)} onChange={e => setSpace(spaces[Number(e.target.value)])} disabled={busy}>
          {spaces.map((s, i) => <option key={i} value={i}>{s.name} · {labels[s.scope]}</option>)}
        </select>
      </Field>}
      <p className="management-muted">{audience(space)}</p>
    </>}
    {writable && !confirm ? <Field label="What should agents remember?">
      <textarea rows={5} value={value} maxLength={2000} disabled={busy} placeholder="E.g. I prefer a short summary before the details." onChange={e => setValue(e.target.value)} />
    </Field> : <p className="knowledge-quote">{entry?.value}</p>}
    {error && <ErrorNotice>{error}</ErrorNotice>}
  </ManagementDialog>
}

function Rows({ data, edit, select }: {
  data: KnowledgePage; edit: (draft: Draft) => void; select: (space: KnowledgeSpace) => void
}) {
  return <div>
    <div className="knowledge-row labels"><span>Saved knowledge</span><span>Saved in</span><span>Updated</span></div>
    {data.memories.map(entry => {
      const space = data.spaces.find(s => s.scope === entry.scope && s.scope_id === entry.scope_id)
      if (!space) return null
      const Icon = icons[space.scope]
      const open = () => edit({ entry, space })
      const updated = new Date(entry.updated_at)
      return <div className="knowledge-row" key={entry.memory_id}>
        <button className="fact" onClick={open}>{entry.value}</button>
        <button className={"source " + space.scope} onClick={() => select(space)}><Icon size={16} />{space.name}</button>
        <time title={updated.toLocaleString()}>{formatRelativeTime(updated)}</time>
        <Button variant="ghost" size="icon-sm" aria-label={entry.can_edit ? "Edit entry" : "View entry"} onClick={open}>
          {entry.can_edit ? <Pencil /> : <Eye />}
        </Button>
      </div>
    })}
  </div>
}

export function KnowledgeSettings({ query, onQueryChange }: { query: string; onQueryChange: (query: string) => void }) {
  const [tab, setTab] = React.useState<Tab>("all")
  const [id, setId] = React.useState("")
  const [page, setPage] = React.useState(1)
  const [reload, refresh] = React.useReducer(n => n + 1, 0)
  const [result, setResult] = React.useState<KnowledgeResult>()
  const [bots, setBots] = React.useState<{ id: string; name: string }[]>([])
  const [error, setError] = React.useState("")
  const [loading, setLoading] = React.useState(true)
  const [draft, edit] = React.useState<Draft>()
  const [shared, setShared] = React.useState(false)
  const botId = tab === "agent" ? id : undefined
  const mounted = React.useRef(true)
  React.useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])

  React.useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setLoading(true)
    setError("")
    async function load() {
      try {
        if (tab === "agent" && !botId) {
          const list = (await api.listBots()).bots.filter(b => b.enabled)
          if (!signal.aborted) { setBots(list); setId(list[0]?.id ?? "") }
          return
        }
        const params = new URLSearchParams({ query: query.trim(), page: String(page) })
        if (tab !== "all" && !shared) params.set("scope", tab)
        if (botId) params.set("botId", botId)
        else if (id) params.set("scope_id", id)
        const data = await api.knowledge(params, signal)
        if (!signal.aborted) setResult(data)
      } catch (err) {
        if (!signal.aborted) { setResult(undefined); setError(errorMessage(err)) }
      } finally { if (!signal.aborted) setLoading(false) }
    }
    const timer = window.setTimeout(load, query ? 250 : 0)
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [tab, id, query, page, shared, reload, botId])

  function select(next: Tab, destination = "") {
    setTab(next); setId(destination); onQueryChange(""); setPage(1); setShared(false); setResult(undefined)
  }
  if (result && "setup" in result) return <Setup enabledVersion={result.setup === "enable"} retry={() => { setResult(undefined); refresh() }} />
  const data = result
  const spaces = data?.spaces ?? []
  const options = spaces.filter(s => s.scope === tab)
  const current = botId ? options[0] : options.find(s => s.scope_id === id)
  const target = current ?? (tab === "all" ? spaces.find(s => s.scope === "personal") : options[0])
  const add = () => target && edit({ space: target })
  return <div className="settings-section knowledge">
    <PanelHeader title="Knowledge" description="What your agents remember across conversations.">
      {target && <Button disabled={loading} onClick={add}><Plus />Add knowledge</Button>}
    </PanelHeader>
    <section>
      <div className="knowledge-toolbar">
        <nav aria-label="Knowledge categories">{(Object.keys(labels) as Tab[]).map(t =>
          <button key={t} aria-pressed={t === tab} onClick={() => select(t)}>{labels[t]}</button>)}</nav>
        <SearchField value={query} onChange={q => { onQueryChange(q.slice(0, 300)); setPage(1) }} placeholder="Search knowledge" />
      </div>
      {tab !== "personal" && tab !== "all" && <div className="knowledge-chips">
        {tab !== "agent" && <button aria-pressed={!id} onClick={() => select(tab)}>All {labels[tab].toLowerCase()}</button>}
        {(tab === "agent" ? bots : options.map(s => ({ id: s.scope_id, name: s.name }))).map(s =>
          <button key={s.id} aria-pressed={id === s.id} onClick={() => select(tab, s.id)}>{s.name}</button>)}
      </div>}
      {current && <p className="knowledge-info">{audience(current)} {botId && <button onClick={() => { setShared(!shared); setPage(1); setResult(undefined) }}>
        {shared ? "Hide shared knowledge" : "Show what this bot inherits"}
      </button>}</p>}
      {error ? <ErrorNotice>{error} <Button variant="link" onClick={refresh}>Check again</Button></ErrorNotice>
        : loading ? <p role="status" className="management-muted">Loading knowledge…</p>
        : data?.memories.length ? <Rows data={data} edit={edit} select={s => select(s.scope, s.scope === "agent" ? botId : s.scope_id)} />
        : <EmptyState icon={BookOpenText} title={query ? "No matching knowledge" : "Nothing saved here yet"}
          description={query ? "Try a shorter phrase or clear the search." : target ? "Ask your agent to remember something, or add it here." : "No available " + labels[tab].toLowerCase() + "."}>
          {query ? <Button variant="outline" onClick={() => { onQueryChange(""); setPage(1) }}>Clear search</Button>
            : target && <Button variant="outline" onClick={add}>Add knowledge</Button>}
        </EmptyState>}
      {data && (page > 1 || data.total > 50) && <div className="management-actions">
        <Button variant="outline" disabled={loading || page === 1} onClick={() => setPage(page - 1)}>Previous</Button>
        <span>Page {page}</span>
        <Button variant="outline" disabled={loading || page * 50 >= data.total} onClick={() => setPage(page + 1)}>Next</Button>
      </div>}
    </section>
    {draft && <Editor draft={draft} spaces={spaces} botId={botId} close={() => edit(undefined)}
      done={() => {
        if (!mounted.current) return
        edit(undefined); onQueryChange(""); setPage(1); refresh()
      }} />}
  </div>
}

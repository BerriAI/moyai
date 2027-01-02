import React from "react"
import { BookOpenText, Bot, Building2, Check, ChevronRight, Eye, Pencil, Plus, RefreshCw, Server, Trash2, UserRound, Users } from "lucide-react"
import type { KnowledgeEntry, KnowledgePage, KnowledgeResult, KnowledgeSkip, KnowledgeSkips, KnowledgeSpace } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { CopyValue, EmptyState, ErrorNotice, Field, ManagementDialog, PanelHeader, SearchField, errorMessage } from "./ManagementUI"
import { formatRelativeTime } from "./kanbanState"
import { ALWAYS_ON_MAX, addAlwaysOn, alwaysOnLine, isAlwaysOn, removeAlwaysOn, replaceAlwaysOn } from "./alwaysOn"
import "./knowledge.css"

const flag = "litellm_settings:\n  beta_memory_features_enabled: true"
const labels = { all: "All", personal: "Personal", team: "Teams", org: "Organizations", agent: "Bots" }
const icons = { personal: UserRound, team: Users, org: Building2, agent: Bot }
type Tab = keyof typeof labels
type Draft = { space: KnowledgeSpace; entry?: KnowledgeEntry }
/** A personal entry the editor changed: its old text, and its new text or null once it is deleted or shared. */
type PersonalChange = { from: string; to: string | null }
/** Works out the next preference from the latest saved one. `full` says a line had to stay out of it. */
type PreferenceChange = (preference: string) => { text: string; full?: boolean }
const fit = (text: string, fallback: string) => text.length > ALWAYS_ON_MAX ? { text: fallback, full: true } : { text }
const alwaysOnFull = "Your preferences are full, so this entry can’t be always on. Shorten them in Settings → Profile."

export interface KnowledgePanelProps {
  query?: string
  onQueryChange?: (query: string) => void
  isAdmin?: boolean
  onOpenGatewaySettings?: () => void
  scopedBot?: { id: string; name: string }
  /** The shared knowledge this person keeps out of their own sessions. */
  skips?: KnowledgeSkips
  onSkip?: (change: KnowledgeSkip) => Promise<void>
  /** The person's standing preference, which Moyai follows on every turn they send. */
  alwaysOn?: string | null
  /** Saves a new standing preference. Personal entries get an "Always on" checkbox when this is set. */
  onAlwaysOn?: (text: string | null) => Promise<void>
}

function Setup({ enabledVersion, isAdmin, onOpenGatewaySettings, retry, embedded }: {
  enabledVersion: boolean
  isAdmin: boolean
  onOpenGatewaySettings?: () => void
  retry: () => void
  embedded?: boolean
}) {
  const header = !embedded && (
    <PanelHeader title="Knowledge" description="Connect LiteLLM memory so your harnesses can remember things across conversations." />
  )
  if (!isAdmin) {
    return <div className="knowledge-setup">
      {header}
      <EmptyState icon={BookOpenText}
        title={enabledVersion ? "Knowledge isn’t enabled yet" : "Knowledge isn’t available yet"}
        description={enabledVersion
          ? "Ask a workspace admin to enable LiteLLM memory on the AI Gateway before saving knowledge here."
          : "Ask a workspace admin to upgrade the AI Gateway to a version that supports memory."}>
        <Button variant="outline" onClick={retry}><RefreshCw />Check again</Button>
      </EmptyState>
    </div>
  }
  return <div className="knowledge-setup">
    {header}
    <div className="knowledge-setup-status">
      <h2>{enabledVersion ? "Enable LiteLLM memory on the AI Gateway" : "Upgrade the AI Gateway to use Knowledge"}</h2>
      <p>{enabledVersion
        ? "LiteLLM supports memory content search, but beta memory features are not enabled on your connected gateway yet."
        : "Knowledge requires LiteLLM v1.116.0 or later with memory content search enabled."}</p>
      <div className="management-actions">
        {onOpenGatewaySettings && <Button onClick={onOpenGatewaySettings}><Server />Open AI Gateway settings</Button>}
        <Button variant={onOpenGatewaySettings ? "outline" : "default"} onClick={retry}><RefreshCw />Check again</Button>
      </div>
    </div>
    <details className="knowledge-setup-details">
      <summary><ChevronRight size={14} />Gateway setup details</summary>
      <ol>
        <li><span>{enabledVersion ? <Check size={16} /> : 1}</span><div>
          <h3>{enabledVersion ? "LiteLLM supports memory content search" : "Upgrade LiteLLM to v1.116.0 or later"}</h3>
          {!enabledVersion && <p>Install a gateway build with memory content search and apply the database migrations.</p>}
        </div></li>
        <li><span>2</span><div><h3>Enable beta memory features</h3>
          <p>Add this to the gateway’s <code>config.yaml</code> and restart the gateway workers.</p>
          <CopyValue label="Memory settings" value={flag} multiline />
          <p>PostgreSQL is enough to save and search knowledge. Sign in with your own gateway account.</p>
          <p>For bot knowledge, Moyai’s service account also needs permission to register bots on the gateway and manage users and keys.</p>
        </div></li>
        <li><span>3</span><div><h3>Add S3 Vectors <small>Optional</small></h3>
          <p>Recommended for large collections. For semantic search, you can also keep embeddings in PostgreSQL.</p>
          <details><summary><ChevronRight size={14} />Show configuration</summary>
            <p>Choose an embedding model on the gateway. Create a cosine index in an S3 vector bucket with the same dimensions as the model. Grant the gateway access and replace the example names below.</p>
            <CopyValue label="S3 Vectors settings" multiline value={flag + '\n  memory_embedding_model: memory-embeddings\n  memory_s3_vector_index: "example-memory-vectors:facts"'} />
            <p>Restart the gateway. Embeddings can incur charges. If you switch later, re-save older entries to include them in semantic search.</p>
          </details>
        </div></li>
      </ol>
    </details>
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

function viewAudience(tab: Tab, current?: KnowledgeSpace, scopedBot?: { id: string; name: string }) {
  if (scopedBot) return "Available to everyone who can use " + scopedBot.name + "."
  if (current) return audience(current)
  switch (tab) {
    case "all": return "Personal entries are private to you. Team, organization, and bot entries are shared with their members."
    case "personal": return "Only you can see this knowledge."
    case "team": return "Shared with members of each team."
    case "org": return "Shared with everyone in each organization."
    case "agent": return "Available to everyone who can use each bot."
  }
}

const same = (a: KnowledgeSpace, b: KnowledgeSpace) => a.scope === b.scope && a.scope_id === b.scope_id

function Editor({ draft, spaces, botId, close, done }: {
  draft: Draft; spaces: KnowledgeSpace[]; botId?: string; close: () => void; done: (change?: PersonalChange) => void
}) {
  const { entry } = draft
  const [space, setSpace] = React.useState(draft.space)
  const [value, setValue] = React.useState(entry?.value ?? "")
  const [confirm, setConfirm] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const writable = !entry || entry.can_edit
  // A saved entry can move to any space its editor can save in. A bot keeps its own knowledge.
  const movable = Boolean(entry?.can_edit && !botId && draft.space.scope !== "agent")
  const [choices, setChoices] = React.useState(entry ? [draft.space] : spaces)
  const [unlisted, setUnlisted] = React.useState(false)
  const [listing, list] = React.useReducer(n => n + 1, 0)
  React.useEffect(() => {
    if (!movable) return
    const controller = new AbortController()
    setUnlisted(false)
    // The open tab lists only its own spaces, so ask for all of them.
    api.knowledge(new URLSearchParams(), controller.signal).then(all => {
      if ("setup" in all) return
      const others = all.spaces.filter(s => s.scope !== "agent" && !same(s, draft.space))
      setChoices([draft.space, ...others])
    }).catch(() => { if (!controller.signal.aborted) setUnlisted(true) })
    return () => controller.abort()
  }, [movable, draft.space, listing])
  const moved = Boolean(entry) && !same(space, draft.space)
  async function save() {
    setBusy(true)
    setError("")
    const content = value.trim()
    try {
      if (entry) await api.saveKnowledge(confirm ? "DELETE" : "PUT", entry.memory_id,
        confirm ? undefined : moved ? { content, scope: space.scope, scope_id: space.scope_id } : { content }, botId)
      else await api.saveKnowledge("POST", undefined, { content, scope: space.scope, scope_id: space.scope_id }, botId)
      done(entry && draft.space.scope === "personal"
        ? { from: entry.value, to: confirm || space.scope !== "personal" ? null : content } : undefined)
    } catch (err) { setError(errorMessage(err)); setBusy(false) }
  }
  const promptLabel = space.scope === "agent" ? "What should this bot remember?" : "What should harnesses remember?"
  return <ManagementDialog open onOpenChange={open => { if (!open && !busy) close() }}
    title={confirm ? "Delete knowledge?" : !entry ? "Add knowledge" : writable ? "Edit knowledge" : "Saved knowledge"}
    description={confirm ? "This removes the entry from " + draft.space.name + " for everyone with access." : undefined}
    footer={<>
      {entry && writable && !confirm && <Button className="mr-auto" variant="ghost" disabled={busy} onClick={() => setConfirm(true)}><Trash2 />Delete</Button>}
      <Button variant="outline" disabled={busy} onClick={() => confirm ? setConfirm(false) : close()}>{writable ? "Cancel" : "Done"}</Button>
      {writable && <Button variant={confirm ? "destructive" : "default"} disabled={busy || (!confirm && !value.trim())} onClick={save}>
        {confirm ? "Delete" : entry ? "Save changes" : "Save"}
      </Button>}
    </>}>
    {!confirm && <>
      {entry && !movable ? <strong>{space.name}</strong> : <Field label={entry ? "Saved in" : "Save in"}>
        <select value={choices.findIndex(s => same(s, space))} onChange={e => setSpace(choices[Number(e.target.value)])} disabled={busy}>
          {choices.map((s, i) => <option key={i} value={i}>{s.name} · {labels[s.scope]}</option>)}
        </select>
      </Field>}
      <p className="management-muted">{audience(space)}</p>
      {moved && <p className="management-muted">Saving moves this entry out of {draft.space.name}.</p>}
      {unlisted && <p className="management-muted">Couldn’t load the other spaces this entry can move to. <Button variant="link" onClick={list}>Try again</Button></p>}
      {!writable && <p className="management-muted">Read-only — you can view this entry, but you don’t have permission to edit or delete it.</p>}
    </>}
    {writable && !confirm ? <Field label={promptLabel}>
      <textarea rows={5} value={value} maxLength={2000} disabled={busy} placeholder="E.g. I prefer a short summary before the details." onChange={e => setValue(e.target.value)} />
    </Field> : <p className="knowledge-quote">{entry?.value}</p>}
    {error && <ErrorNotice>{error}</ErrorNotice>}
  </ManagementDialog>
}

const isShared = (entry: KnowledgeEntry) => entry.scope === "team" || entry.scope === "org"

function Rows({ entries, spaces, edit, select, use, always, inherited = false }: {
  entries: KnowledgeEntry[]
  spaces: KnowledgeSpace[]
  edit: (draft: Draft) => void
  select?: (space: KnowledgeSpace) => void
  use?: { skips: KnowledgeSkips; busy: boolean; onSkip: (change: KnowledgeSkip) => void }
  always?: { preference: string; busy: boolean; onToggle: (value: string, on: boolean) => void }
  inherited?: boolean
}) {
  const choices = entries.some(isShared) ? use : undefined
  const standing = entries.some(entry => entry.scope === "personal") ? always : undefined
  return <div className={[choices && "knowledge-choices", standing && "knowledge-always"].filter(Boolean).join(" ") || undefined}>
    <div className="knowledge-row labels"><span>Saved knowledge</span><span>Saved in</span><span>Access</span><span>Updated</span>{choices && <span>In my sessions</span>}{standing && <span>Always on</span>}</div>
    {entries.map(entry => {
      const space = spaces.find(s => s.scope === entry.scope && s.scope_id === entry.scope_id)
      if (!space) return null
      const Icon = icons[space.scope]
      const open = () => edit({ entry, space })
      const updated = new Date(entry.updated_at)
      const source = <>
        <Icon size={16} />
        <span>{space.name}</span>
        {inherited && <span className="knowledge-badge inherited">Inherited</span>}
      </>
      return <div className="knowledge-row" key={entry.memory_id}>
        <button className="fact" onClick={open}><span>{entry.value}</span></button>
        {select
          ? <button className={"source " + space.scope} onClick={() => select(space)}>{source}</button>
          : <span className={"source " + space.scope}>{source}</span>}
        <span className={entry.can_edit ? "knowledge-badge editable" : "knowledge-badge readonly"}>
          {entry.can_edit ? "Editable" : "Read-only"}
        </span>
        <time title={updated.toLocaleString()}>{formatRelativeTime(updated)}</time>
        {choices && (isShared(entry) ? <label className="use">
          <input type="checkbox" aria-label={"Use in my sessions: " + entry.value}
            checked={!(entry.scope === "team" && choices.skips.team) && !choices.skips.entries.includes(entry.memory_id)}
            disabled={choices.busy || (entry.scope === "team" && choices.skips.team)}
            onChange={event => choices.onSkip({ entry: entry.memory_id, skip: !event.target.checked })} />
          <span aria-hidden="true">In my sessions</span>
        </label> : <span className="use" />)}
        {standing && (entry.scope === "personal" ? <label className="use">
          <input type="checkbox" aria-label={"Always on: " + entry.value}
            checked={isAlwaysOn(standing.preference, entry.value)} disabled={standing.busy}
            onChange={event => standing.onToggle(entry.value, event.target.checked)} />
          <span aria-hidden="true">Always on</span>
        </label> : <span className="use" />)}
        <Button variant="ghost" size="icon-sm" aria-label={entry.can_edit ? "Edit entry" : "View entry"} onClick={open}>
          {entry.can_edit ? <Pencil /> : <Eye />}
        </Button>
      </div>
    })}
  </div>
}

export function KnowledgePanel({
  query: controlledQuery,
  onQueryChange,
  isAdmin = false,
  onOpenGatewaySettings,
  scopedBot,
  skips = { team: false, entries: [] },
  onSkip,
  alwaysOn,
  onAlwaysOn,
}: KnowledgePanelProps) {
  const [tab, setTab] = React.useState<Tab>(scopedBot ? "agent" : "all")
  const [id, setId] = React.useState(scopedBot?.id ?? "")
  const [localQuery, setLocalQuery] = React.useState("")
  const [page, setPage] = React.useState(1)
  const [reload, refresh] = React.useReducer(n => n + 1, 0)
  const [result, setResult] = React.useState<KnowledgeResult>()
  const [bots, setBots] = React.useState<{ id: string; name: string }[]>([])
  const [error, setError] = React.useState("")
  const [loading, setLoading] = React.useState(true)
  const [draft, edit] = React.useState<Draft>()
  const [shared, setShared] = React.useState(false)
  const [skipping, setSkipping] = React.useState(false)
  const [skipError, setSkipError] = React.useState("")

  const query = controlledQuery !== undefined ? controlledQuery : localQuery
  const [pageQuery, setPageQuery] = React.useState(query)
  if (pageQuery !== query) {
    setPageQuery(query)
    setPage(1)
  }

  const setQuery = (next: string) => {
    const trimmed = next.slice(0, 300)
    if (onQueryChange) onQueryChange(trimmed)
    else setLocalQuery(trimmed)
  }

  const effectiveTab: Tab = scopedBot ? "agent" : tab
  const effectiveId = scopedBot ? scopedBot.id : id
  const botId = effectiveTab === "agent" ? effectiveId : undefined
  const mounted = React.useRef(true)
  React.useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])

  React.useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setLoading(true)
    setError("")
    async function load() {
      try {
        if (effectiveTab === "agent" && !botId) {
          const list = (await api.listBots()).bots.filter(b => b.enabled)
          if (!signal.aborted) { setBots(list); setId(list[0]?.id ?? "") }
          return
        }
        const params = new URLSearchParams({ query: query.trim(), page: String(page) })
        if (effectiveTab !== "all" && !shared) params.set("scope", effectiveTab)
        if (botId) params.set("botId", botId)
        else if (effectiveId) params.set("scope_id", effectiveId)
        const data = await api.knowledge(params, signal)
        if (!signal.aborted) setResult(data)
      } catch (err) {
        if (!signal.aborted) { setResult(undefined); setError(errorMessage(err)) }
      } finally { if (!signal.aborted) setLoading(false) }
    }
    const timer = window.setTimeout(load, query ? 250 : 0)
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [effectiveTab, effectiveId, query, page, shared, reload, botId])

  function select(next: Tab, destination = "") {
    if (scopedBot) return
    setTab(next); setId(destination); setQuery(""); setPage(1); setShared(false); setResult(undefined); setSkipError("")
  }

  async function skip(change: KnowledgeSkip) {
    setSkipping(true); setSkipError("")
    try { await onSkip?.(change) } catch (err) { setSkipError(errorMessage(err)) } finally { setSkipping(false) }
  }
  const use = onSkip && { skips, busy: skipping, onSkip: (change: KnowledgeSkip) => void skip(change) }

  const preference = alwaysOn ?? ""
  // Preference saves run one at a time, each from the text the last one left, so none undoes another.
  const known = React.useRef(preference)
  const queue = React.useRef<Promise<unknown>>(Promise.resolve())
  const [saves, setSaves] = React.useState(0)
  // Lines a failed save left in the preference after their entry was edited, deleted or shared.
  const [stale, setStale] = React.useState<string[]>([])
  if (!saves) known.current = preference
  /** Resolves to whether the preference now holds the change. */
  function change(next: PreferenceChange) {
    setSaves(n => n + 1); setSkipError("")
    const saved = queue.current.then(async () => {
      try {
        const { text, full } = next(known.current)
        if (text !== known.current) {
          await onAlwaysOn?.(text.trim() || null)
          known.current = text.trim()
        }
        if (full) setSkipError(alwaysOnFull)
        return true
      } catch (err) { setSkipError(errorMessage(err)); return false } finally { setSaves(n => n - 1) }
    })
    queue.current = saved
    return saved
  }
  const always = onAlwaysOn && !scopedBot ? {
    preference, busy: saves > 0,
    onToggle: (value: string, on: boolean) => void change(current =>
      on ? fit(addAlwaysOn(current, value), current) : { text: removeAlwaysOn(current, value) }).then(() => settle(value)),
  } : undefined
  // A line stops being stale once the person acts on that text again, so a retry never undoes a newer choice.
  const settle = (value: string | null, failed?: string) => setStale(lines => {
    const kept = lines.filter(line => !value || alwaysOnLine(line) !== alwaysOnLine(value))
    return failed === undefined || kept.includes(failed) ? kept : [...kept, failed]
  })
  // An always-on entry that was edited keeps its line; one that was deleted or shared loses it.
  // If that save fails the old line is still followed and may have no row left to turn it off, so it is kept for a retry.
  const follow = ({ from, to }: PersonalChange) => {
    if (always) void change(current => fit(replaceAlwaysOn(current, from, to), removeAlwaysOn(current, from)))
      .then(saved => settle(to, saved ? undefined : from))
  }
  // A retry only removes the old lines, so it can never bring back text from before a later edit.
  const dropStale = () => void change(current => ({ text: stale.reduce(removeAlwaysOn, current) }))
    .then(saved => { if (saved) setStale(lines => lines.filter(line => !stale.includes(line))) })

  const wrap = (content: React.ReactNode) => scopedBot
    ? <div className="knowledge knowledge-embedded">{content}</div>
    : <div className="management-panel"><div className="panel-content knowledge">{content}</div></div>

  if (result && "setup" in result) {
    return wrap(
      <Setup enabledVersion={result.setup === "enable"} isAdmin={isAdmin} onOpenGatewaySettings={onOpenGatewaySettings}
        embedded={Boolean(scopedBot)} retry={() => { setResult(undefined); refresh() }} />,
    )
  }

  const data = result
  const spaces = data?.spaces ?? []
  const options = spaces.filter(s => s.scope === effectiveTab)
  const current = botId || effectiveTab === "personal" ? options[0] : options.find(s => s.scope_id === effectiveId)
  const target = current ?? (effectiveTab === "all" ? spaces.find(s => s.scope === "personal") : options[0])
  const add = () => target && edit({ space: target })
  const botName = scopedBot?.name ?? current?.name ?? bots.find(b => b.id === botId)?.name ?? "this bot"
  const paginated = Boolean(data && (page > 1 || data.total > 50))
  const ownMemories = botId && shared ? (data?.memories.filter(m => m.scope === "agent") ?? []) : []
  const inheritedMemories = botId && shared ? (data?.memories.filter(m => m.scope !== "agent") ?? []) : []
  const rowSelect = scopedBot ? undefined : (s: KnowledgeSpace) => select(s.scope, s.scope === "agent" ? botId : s.scope_id)

  return wrap(<>
    {!scopedBot && <PanelHeader title="Knowledge" description="What your harnesses remember across conversations.">
      {target && <Button disabled={loading} onClick={add}><Plus />Add knowledge</Button>}
    </PanelHeader>}
    <section>
      {scopedBot ? <div className="knowledge-toolbar knowledge-toolbar-embedded">
        <SearchField value={query} onChange={q => { setQuery(q); setPage(1) }} placeholder="Search bot knowledge" />
        {target && <Button size="sm" disabled={loading} onClick={add}><Plus />Add knowledge</Button>}
      </div> : <div className="knowledge-toolbar">
        <nav aria-label="Knowledge categories">{(Object.keys(labels) as Tab[]).map(t =>
          <button key={t} aria-pressed={t === effectiveTab} onClick={() => select(t)}>{labels[t]}</button>)}</nav>
        <SearchField value={query} onChange={q => { setQuery(q); setPage(1) }} placeholder="Search knowledge" />
      </div>}
      {!scopedBot && effectiveTab !== "personal" && effectiveTab !== "all" && <div className="knowledge-chips">
        {effectiveTab !== "agent" && <button aria-pressed={!effectiveId} onClick={() => select(effectiveTab)}>All {labels[effectiveTab].toLowerCase()}</button>}
        {(effectiveTab === "agent" ? bots : options.map(s => ({ id: s.scope_id, name: s.name }))).map(s =>
          <button key={s.id} aria-pressed={effectiveId === s.id} onClick={() => select(effectiveTab, s.id)}>{s.name}</button>)}
      </div>}
      <p className="knowledge-info">
        {viewAudience(effectiveTab, current, scopedBot)}
        {effectiveTab === "all" && skips.team && " Your sessions skip team entries."}
        {always && (effectiveTab === "all" || effectiveTab === "personal") && " Always on adds a personal entry to your preferences, which Moyai follows on every turn you send."}
        {botId && <> <button onClick={() => { setShared(!shared); setPage(1); setResult(undefined) }}>
          {shared ? "Hide inherited knowledge" : "Show what this bot inherits"}
        </button></>}
      </p>
      {effectiveTab === "team" && use && <div className="knowledge-team-switch">
        <label className="management-check">
          <input type="checkbox" checked={!skips.team} disabled={skipping} onChange={event => use.onSkip({ team: !event.target.checked })} />
          Use team knowledge in my sessions
        </label>
        <p className="management-muted">{skips.team
          ? "Your sessions skip entries from all your teams. New knowledge saves as personal, or to the bot in bot chats. Your teammates’ sessions don’t change."
          : "Turn this off to skip entries from all your teams, or turn off single entries below. Your teammates’ sessions don’t change."}</p>
      </div>}
      {skipError && <ErrorNotice>{skipError}</ErrorNotice>}
      {stale.length > 0 && <ErrorNotice>Your preferences still have a line from an entry you changed or deleted. <Button variant="link" disabled={saves > 0} onClick={dropStale}>Try again</Button></ErrorNotice>}
      {error ? <ErrorNotice>{error} <Button variant="link" onClick={refresh}>Check again</Button></ErrorNotice>
        : loading ? <p role="status" className="management-muted">Loading knowledge…</p>
        : data?.memories.length ? (
          botId && shared ? <div className="knowledge-groups">
            <div className="knowledge-group">
              <h3>Saved for {botName} {!paginated && <span>{ownMemories.length}</span>}</h3>
              {ownMemories.length
                ? <Rows entries={ownMemories} spaces={spaces} edit={edit} select={rowSelect} />
                : <p className="management-muted">{paginated ? `No entries saved directly for ${botName} on this page.` : `No entries saved directly for ${botName}.`}</p>}
            </div>
            <div className="knowledge-group">
              <h3>Inherited from team and organization {!paginated && <span>{inheritedMemories.length}</span>}</h3>
              {inheritedMemories.length
                ? <Rows entries={inheritedMemories} spaces={spaces} edit={edit} select={rowSelect} use={use} inherited />
                : <p className="management-muted">{paginated ? "No inherited team or organization entries on this page." : "No inherited team or organization entries."}</p>}
            </div>
          </div>
          : <Rows entries={data.memories} spaces={spaces} edit={edit} select={rowSelect} use={use} always={always} />
        )
        : <EmptyState icon={BookOpenText} title={query ? "No matching knowledge" : "Nothing saved here yet"}
          description={query ? "Try a shorter phrase or clear the search." : target
            ? (scopedBot || effectiveTab === "agent" ? "Ask this bot to remember something, or add it here." : "Ask a harness to remember something, or add it here.")
            : "No available " + labels[effectiveTab].toLowerCase() + "."}>
          {query ? <Button variant="outline" onClick={() => setQuery("")}>Clear search</Button>
            : target && <Button variant="outline" onClick={add}>Add knowledge</Button>}
        </EmptyState>}
      {data && (page > 1 || data.total > 50) && <div className="management-actions">
        <Button variant="outline" disabled={loading || page === 1} onClick={() => setPage(page - 1)}>Previous</Button>
        <span>Page {page}</span>
        <Button variant="outline" disabled={loading || page * 50 >= data.total} onClick={() => setPage(page + 1)}>Next</Button>
      </div>}
    </section>
    {draft && <Editor draft={draft} spaces={spaces} botId={botId} close={() => edit(undefined)}
      done={change => {
        if (change) follow(change)
        if (!mounted.current) return
        edit(undefined); setQuery(""); setPage(1); refresh()
      }} />}
  </>)
}

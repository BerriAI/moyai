import React from "react"
import { ArrowRight, ArrowUpRight, LoaderCircle, Bot as BotIcon, MessageSquare, Plus, Search, Target } from "lucide-react"
import type { Blueprint, Bot, Session } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api, ApiError } from "../v2-api"
import { BotAvatar, BotAvatarPicker } from "./BotAvatar"
import { BotTools } from "./BotTools"
import { EmptyState, ErrorNotice, Field, ManagementDialog, PanelHeader, SearchField, errorMessage } from "./ManagementUI"
import { botTemplates, type BotDraft } from "./botTemplates"
import { botChat, botSessions } from "./SessionHistory"
import { BotOutcomeRows, NewOutcome, useOutcomes } from "./OutcomesPanel"
import "./bots.css"

const templates = [
  [botTemplates.engineer, "Build and test product changes."],
  [botTemplates.issues, "Watch chosen repositories for GitHub issues."],
  [botTemplates.reviewer, "Catch regressions in pull requests."],
  [botTemplates.ci, "Diagnose failing tests and builds."],
  [botTemplates.account, "Prepare for a customer call."],
] as const

// The Settings header already shows the bot's own avatar and name; another version shows its own.
export function BotDetails({ settings, showInstructions, identity }: {
  settings: Pick<Bot, "name" | "description" | "avatarIcon" | "avatarColor" | "systemPrompt">; showInstructions: boolean; identity?: boolean
}) {
  return <dl className="bot-details">
    {identity && <><dt>Avatar</dt><dd><BotAvatar bot={settings} /></dd><dt>Name</dt><dd>{settings.name}</dd></>}
    <dt>Description</dt><dd>{settings.description || "No description"}</dd>
    {showInstructions && <><dt>Instructions</dt><dd className="bot-instructions-preview">{settings.systemPrompt || "No instructions"}</dd></>}
  </dl>
}

export function BotEditor({ open, onClose, bot, owner = true, onSaved, toolsEnabled }: {
  open: boolean; onClose: () => void; bot?: Bot; owner?: boolean; onSaved: (bot: Bot) => void; toolsEnabled?: boolean
}) {
  const [draft, setDraft] = React.useState<BotDraft | null>(bot ?? null)
  // The version this draft replaces: the one it was opened on, or after
  // someone else saved first, the latest one, shown beside the draft.
  const [opened] = React.useState(bot)
  const [latest, setLatest] = React.useState<Bot>()
  const name = React.useRef<HTMLInputElement>(null)
  const [blueprintId, setBlueprintId] = React.useState(bot?.blueprintId ?? "portable-default")
  const [blueprints, setBlueprints] = React.useState<Blueprint[]>([])
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  React.useEffect(() => {
    void api.blueprints().then(res => { if (Array.isArray(res?.blueprints)) setBlueprints(res.blueprints) }).catch(() => {})
  }, [])
  const save = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!draft?.name.trim() || busy) return
    setBusy(true); setError("")
    try {
      const body = { name: draft.name.trim(), description: draft.description.trim(), systemPrompt: draft.systemPrompt, avatarIcon: draft.avatarIcon, avatarColor: draft.avatarColor, ...(owner && { blueprintId }) }
      const base = latest ?? opened
      const res = base ? await api.updateBot(base, body) : await api.createBot({ ...body, mcpAccess: draft.mcpAccess })
      onSaved(res.bot); onClose()
    } catch (e) {
      setError(errorMessage(e))
      if (bot && e instanceof ApiError && e.status === 409) {
        await api.listBots().then(({ bots }) => setLatest(bots.find(item => item.id === bot.id))).catch(() => {})
      }
    } finally { setBusy(false) }
  }
  return <ManagementDialog open={open} onOpenChange={value => { if (!value && !busy) onClose() }}
    title={bot ? "Edit bot" : draft ? "New bot" : "Choose a template"} wide={!draft}
    onOpenAutoFocus={event => { if (name.current) { event.preventDefault(); name.current.focus() } }}
    footer={draft ? <>
      {!bot && <Button variant="ghost" disabled={busy} onClick={() => setDraft(null)}>Templates</Button>}
      <Button type="submit" form="bot-editor" disabled={busy || !draft.name.trim()}>
        {busy ? "Saving…" : bot ? "Save changes" : "Create bot"}
      </Button>
    </> : <Button onClick={() => setDraft(botTemplates.custom)}><Plus aria-hidden />Start from scratch</Button>}>
    {!draft ? <div className="bot-template-grid">
      {templates.map(([template, summary]) => <article className="bot-template" key={template.name} aria-label={template.name}>
        <BotAvatar bot={template} />
        <h3>{template.name}</h3>
        <p>{summary}</p>
        <Button variant="outline" onClick={() => setDraft(template)}>Use template</Button>
      </article>)}
    </div> : <form id="bot-editor" className="management-form" onSubmit={save}>
      {error && <ErrorNotice>{error}</ErrorNotice>}
      {latest && <details className="management-details" open>
        <summary>Latest saved version</summary>
        <BotDetails identity settings={latest} showInstructions />
      </details>}
      <div className="bot-identity">
        <BotAvatar bot={draft} />
        <Field label="Name"><input ref={name} autoFocus required maxLength={80} value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })} /></Field>
      </div>
      <BotAvatarPicker bot={draft} onChange={appearance => setDraft({ ...draft, ...appearance })} />
      {toolsEnabled && <BotTools compact value={draft.mcpAccess ?? "all"} disabled={busy}
        onChange={mcpAccess => setDraft({ ...draft, mcpAccess })} />}
      <details className="management-details" open={bot ? true : undefined} onInvalid={event => { event.currentTarget.open = true }}>
        <summary>Instructions and settings</summary>
        <Field label="Description"><input maxLength={240} value={draft.description} onChange={e => setDraft({ ...draft, description: e.target.value })} /></Field>
        {owner && <Field label="Sandbox" hint="Execution environment, privilege level, and cleanup policy for this bot.">
          <select value={blueprintId} onChange={e => setBlueprintId(e.target.value)}>
            {blueprints.map(blueprint => <option key={blueprint.id} value={blueprint.id}>
              {blueprint.name}{blueprint.security && ` (${blueprint.security.runAsRoot ? "root" : blueprint.security.allowSudo ? "sudo" : "non-root"})`}
            </option>)}
            {!blueprints.some(blueprint => blueprint.id === blueprintId) && (
              <option value={blueprintId}>{blueprintId}</option>
            )}
          </select>
        </Field>}
        <Field label="Instructions"><textarea rows={4} value={draft.systemPrompt} onChange={e => setDraft({ ...draft, systemPrompt: e.target.value })} /></Field>
      </details>
    </form>}
  </ManagementDialog>
}

export function BotTaskDialog({ bot, sessionId, onClose, onStarted }: { bot: Bot; sessionId: string; onClose: () => void; onStarted: () => void }) {
  const [prompt, setPrompt] = React.useState("")
  const pending = React.useRef<{ prompt: string; key: string } | undefined>(undefined)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const start = async (event: React.FormEvent) => {
    event.preventDefault()
    const text = prompt.trim()
    if (!text || busy) return
    setBusy(true); setError("")
    try {
      if (pending.current?.prompt !== text) pending.current = { prompt: text, key: crypto.randomUUID() }
      await api.delegateBot(bot.id, text, pending.current.key, sessionId)
      onStarted()
      onClose()
    }
    catch (e) { setError(errorMessage(e)) } finally { setBusy(false) }
  }
  return <ManagementDialog open onOpenChange={value => { if (!value && !busy) onClose() }}
    title={`New task for ${bot.name}`} description="Runs in a separate session and reports back to chat."
    footer={<Button form="bot-task" type="submit" disabled={busy || !prompt.trim()}>{busy ? "Starting…" : "Start task"}<ArrowRight /></Button>}>
    <form id="bot-task" className="management-form" onSubmit={start}>
      {error && <ErrorNotice>{error}</ErrorNotice>}
      <Field label="Task"><textarea autoFocus required rows={5} value={prompt} onChange={e => setPrompt(e.target.value)}
        placeholder="What should the bot do?" /></Field>
      {bot.systemPrompt && <details className="management-details"><summary>Bot instructions</summary>
        <p className="bot-instructions-preview">{bot.systemPrompt}</p></details>}
    </form>
  </ManagementDialog>
}

function useBotChat(onOpenSession: (id: string) => void) {
  const [error, setError] = React.useState("")
  const [opening, setOpening] = React.useState<string>()
  const [retry, setRetry] = React.useState<Bot>()
  const open = async (bot: Bot) => {
    if (opening) return
    setOpening(bot.id)
    setError("")
    setRetry(undefined)
    try {
      const { session } = await api.openBotChat(bot.id)
      onOpenSession(session.id)
    } catch (err) {
      setError(errorMessage(err))
      setRetry(bot)
    }
    finally { setOpening(undefined) }
  }
  return { open, error, opening, retry }
}

export function BotsPanel({ accountId, sessions, search, onSearchChange, onOpenSession, onSelectOutcome, archived = false, onArchivedChange, toolsEnabled }: {
  sessions: Session[]
  accountId: string | undefined
  onSelectOutcome: (id: string) => void
  // Kept in the route so returning from an outcome restores the same list.
  archived?: boolean
  onArchivedChange: (archived: boolean, search?: string) => void
  toolsEnabled?: boolean
  // Why the bots rail icon landed here instead of in a bot chat.
  search: string
  onSearchChange: (search: string) => void
  onOpenSession: (id: string) => void
}) {
  const chat = useBotChat(onOpenSession)
  const [bots, setBots] = React.useState<Bot[]>([])
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState("")
  const [creating, setCreating] = React.useState(false)
  const setArchived = onArchivedChange
  const [restoring, setRestoring] = React.useState<string>()
  const [restoreError, setRestoreError] = React.useState("")
  const request = React.useRef(0)
  const outcomes = useOutcomes(accountId)
  const [outcomeFor, setOutcomeFor] = React.useState<string>()
  const outcomesOf = (botId: string) => outcomes.outcomes?.filter(outcome => outcome.botId === botId) ?? []
  const restore = async (bot: Bot) => {
    setRestoring(bot.id); setRestoreError("")
    try {
      const { bot: saved } = await api.updateBot(bot, { enabled: true })
      setBots(old => old.map(item => item.id === saved.id ? saved : item))
      window.dispatchEvent(new Event("moyai:bots-updated"))
    } catch (e) { setRestoreError(errorMessage(e)) } finally { setRestoring(undefined) }
  }
  const load = React.useCallback(async () => {
    const revision = ++request.current
    setLoading(true); setError("")
    try {
      if (!accountId) { setBots([]); return }
      const result = await api.listBots()
      if (revision === request.current) setBots(result.bots)
    } catch (e) { if (revision === request.current) setError(errorMessage(e)) }
    finally { if (revision === request.current) setLoading(false) }
  }, [accountId])
  React.useEffect(() => { void load() }, [load])
  const filtered = bots.filter(b => b.enabled !== archived && `${b.name} ${b.description}`.toLowerCase().includes(search.trim().toLowerCase()))
  const mine = filtered.filter(bot => bot.ownerId === accountId)
  const shared = filtered.filter(bot => bot.ownerId !== accountId)
  const rows = (items: Bot[]) => <div>{items.map(bot => {
    // An archived bot cannot start a chat. Its old one is off the session list, so it opens from here.
    const old = bot.enabled ? undefined : botChat(bot.id, sessions)
    return <div key={bot.id}>
    <article className="management-row bot-row">
      <BotAvatar bot={bot} />
      <div className="management-row-copy">
        <button disabled={bot.enabled ? Boolean(chat.opening) : !old}
          onClick={() => old ? onOpenSession(old.id) : void chat.open(bot)}>{bot.name}</button>
        <p>{bot.description ? `${bot.description} · ` : ""}<span className="settings-tag">{bot.blueprintId}</span>
          {bot.visibility === "public" && <> · Public, everyone can edit</>}</p>
      </div>
      <div className="management-actions">
        {bot.enabled && bot.ownerId === accountId && <Button variant="ghost" size="sm" onClick={() => setOutcomeFor(bot.id)}>
          <Target />Add outcome
        </Button>}
        {bot.enabled ? <Button variant="ghost" size="sm" disabled={Boolean(chat.opening)} onClick={() => void chat.open(bot)}>
          {chat.opening === bot.id ? <LoaderCircle className="spinning" /> : <MessageSquare />}Open
        </Button> : <>
          {old && <Button variant="ghost" size="sm" onClick={() => onOpenSession(old.id)}><MessageSquare />Open</Button>}
          <Button variant="outline" size="sm" disabled={Boolean(restoring)} onClick={() => void restore(bot)}>
            {restoring === bot.id ? "Restoring…" : "Restore bot"}
          </Button>
        </>}
      </div>
    </article>
    <BotOutcomeRows outcomes={outcomesOf(bot.id)} onSelect={onSelectOutcome} />
    </div>
  })}</div>
  // Outcomes whose bot was deleted, archived or failed to load still need a home on the Active view.
  const listed = new Set(bots.filter(bot => bot.enabled).map(bot => bot.id))
  const orphans = outcomes.outcomes?.filter(outcome => !listed.has(outcome.botId)) ?? []
  const otherOutcomes = !archived && !search.trim() && orphans.length > 0 && <section className="bot-catalog-section" aria-label="Other outcomes">
    <h2>{error ? "Outcomes" : "Other outcomes"}</h2><BotOutcomeRows showBot outcomes={orphans} onSelect={onSelectOutcome} />
  </section>
  return <div className="management-panel"><div className="panel-content">
    <PanelHeader title="All Bots" description="Bots you create are private by default."><Button onClick={() => setCreating(true)}><Plus />New bot</Button></PanelHeader>
    <div className="management-toolbar">
      <div className="management-filters" role="group" aria-label="Bot status">
        <button aria-pressed={!archived} onClick={() => setArchived(false)}>Active</button>
        <button aria-pressed={archived} onClick={() => setArchived(true)}>Archived</button>
      </div>
      <SearchField value={search} onChange={onSearchChange} placeholder="Search bots" />
    </div>
    {error && <ErrorNotice>{error}<Button variant="outline" onClick={() => void load()}>Retry</Button></ErrorNotice>}
    {restoreError && <ErrorNotice>{restoreError}</ErrorNotice>}
    {outcomes.error && <ErrorNotice>Couldn’t load outcomes: {outcomes.error}<Button variant="outline" onClick={() => void outcomes.reload()}>Retry</Button></ErrorNotice>}
    {chat.error && <ErrorNotice>{chat.error}{chat.retry && <Button variant="ghost" onClick={() => void chat.open(chat.retry!)}>Retry opening chat</Button>}</ErrorNotice>}
    {loading ? <p className="management-muted" role="status">Loading bots…</p>
      : error ? otherOutcomes
      : !filtered.length && search.trim() ? <EmptyState icon={Search} title="No bots match your search" description="Try a different name or description." />
      : <>
        <section className="bot-catalog-section" aria-label="Mine"><h2>Mine</h2>{mine.length ? rows(mine)
          : archived ? <EmptyState icon={BotIcon} title="No archived bots" description="Archived bots appear here." />
          : <EmptyState icon={BotIcon} title="No active bots of your own" description="Give a bot instructions for work you do often.">
            <Button onClick={() => setCreating(true)}>New bot</Button>
          </EmptyState>}</section>
        {!archived && shared.length > 0 && <section className="bot-catalog-section" aria-label="Shared with me"><h2>Shared with me</h2>{rows(shared)}</section>}
        {otherOutcomes}
      </>}
    <NewOutcome open={Boolean(outcomeFor)} botId={outcomeFor} onOpenChange={open => { if (!open) setOutcomeFor(undefined) }}
      onCreated={id => { setOutcomeFor(undefined); onSelectOutcome(id) }} />
    {creating && <BotEditor open toolsEnabled={toolsEnabled} onClose={() => setCreating(false)}
      onSaved={saved => {
        setBots(old => [saved, ...old.filter(b => b.id !== saved.id)])
        setArchived(false, "")
        void chat.open(saved)
        window.dispatchEvent(new Event("moyai:bots-updated"))
      }} />}
  </div></div>
}

export function HomeBots({ onViewAll, onOpenSession }: { onViewAll: () => void; onOpenSession: (id: string) => void }) {
  const chat = useBotChat(onOpenSession)
  const [bots, setBots] = React.useState<Bot[] | null>()
  React.useEffect(() => {
    let revision = 0
    const load = () => {
      const request = ++revision
      setBots(undefined)
      void api.listBots("mine").then(({ bots }) => {
        if (request === revision) setBots(bots.filter(b => b.enabled).slice(0, 6))
      }).catch(() => { if (request === revision) setBots(null) })
    }
    load()
    window.addEventListener("moyai:bots-updated", load)
    return () => {
      revision++
      window.removeEventListener("moyai:bots-updated", load)
    }
  }, [])
  if (bots === undefined) return null
  return <section className="home-bots" aria-label="Your bots">
    <div className="home-bots-heading">
      <h2>Your bots</h2>
      <button onClick={onViewAll}>All Bots<ArrowRight size={15} /></button>
    </div>
    {bots === null && <p className="management-muted">Couldn’t load bots. You can still start a session.</p>}
    {bots?.length === 0 && <p className="management-muted">Save instructions for work you do often.</p>}
    {bots?.map(bot => <button key={bot.id} className="home-bot" disabled={Boolean(chat.opening)}
      onClick={() => void chat.open(bot)}>
      <BotAvatar bot={bot} />
      <span><strong>{bot.name}</strong>{bot.description && <small>{bot.description}</small>}</span>
      {chat.opening === bot.id ? <LoaderCircle size={15} className="spinning" /> : <ArrowUpRight size={15} />}
    </button>)}
    {chat.error && <ErrorNotice>{chat.error}</ErrorNotice>}
  </section>
}

export function BotSidebar({ current, sessions, accountId, onOpenSession, onManage, collapse, toolsEnabled }: {
  collapse?: React.ReactNode
  toolsEnabled?: boolean
  accountId?: string
  current: Session; sessions: Session[]; onOpenSession: (id: string) => void; onManage: () => void
}) {
  const [bots, setBots] = React.useState<Bot[]>([])
  const [creating, setCreating] = React.useState(false)
  const [error, setError] = React.useState("")
  const chat = useBotChat(onOpenSession)
  React.useEffect(() => {
    let active = true
    void api.listBots().then(({ bots }) => {
      if (active) setBots(bots.filter(bot => bot.enabled))
    }).catch(e => { if (active) setError(errorMessage(e)) })
    return () => { active = false }
  }, [current.botId])
  const tasks = botSessions(current, sessions)
  const mine = bots.filter(bot => !accountId || bot.ownerId === accountId)
  const shared = bots.filter(bot => accountId && bot.ownerId !== accountId)
  const row = (bot: Bot) => <button key={bot.id} className="sidebar-link" disabled={Boolean(chat.opening)}
    aria-current={current.isBotChat && current.botId === bot.id ? "page" : undefined}
    onClick={() => void chat.open(bot)}>
    <BotAvatar bot={bot} /><span className="session-title">{bot.name}</span>
  </button>
  return <>
    <header>
      <h2>All Bots</h2>
      <Button variant="ghost" size="icon" aria-label="New bot" title="New bot" onClick={() => setCreating(true)}><Plus size={17} /></Button>
      {collapse}
    </header>
    {(error || chat.error) && <ErrorNotice>{error || chat.error}</ErrorNotice>}
    <div className="bot-sidebar-list">
      {mine.map(row)}
      {shared.length > 0 && <>
        <h3>Shared with me</h3>
        {shared.map(row)}
      </>}
      {tasks.length > 0 && <>
        <h3>Sessions</h3>
        {tasks.map(task => <button key={task.id} className="sidebar-link" onClick={() => onOpenSession(task.id)}
          aria-current={task.id === current.id ? "page" : undefined}>
          <span className="session-title">{task.title}</span>
        </button>)}
      </>}
    </div>
    <button className="sidebar-link" onClick={onManage}>All Bots</button>
    {creating && <BotEditor open toolsEnabled={toolsEnabled} onClose={() => setCreating(false)} onSaved={saved => {
      setBots(old => [saved, ...old])
      window.dispatchEvent(new Event("moyai:bots-updated"))
      void chat.open(saved)
    }} />}
  </>
}

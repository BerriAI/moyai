import React from "react"
import { ArrowRight, ArrowUpRight, LoaderCircle, Bot as BotIcon, MessageSquare, Pencil, Plus, Search, Slack, Trash2 } from "lucide-react"
import type { Bot, Mention, SandboxPlugin, Session } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { BotAvatar, BotAvatarPicker } from "./BotAvatar"
import { EmptyState, ErrorNotice, Field, ManagementDialog, PanelHeader, SearchField, errorMessage } from "./ManagementUI"
import "./bots.css"

type BotDraft = Pick<Bot, "name" | "description" | "systemPrompt" | "avatarIcon" | "avatarColor">
const TEMPLATES: Array<BotDraft & { id: string }> = [
  { id: "custom", name: "", description: "", avatarIcon: "moyai", avatarColor: "original", systemPrompt: "" },
  { id: "engineer", name: "Product Engineer", description: "Build and test a change.", avatarIcon: "fox", avatarColor: "original", systemPrompt: "You are a product engineer. Understand the requested outcome and inspect the relevant code before making changes. Preserve existing patterns, make focused changes, and verify the result with appropriate tests. Summarize what changed and any remaining decisions." },
  { id: "reviewer", name: "Code Reviewer", description: "Review a pull request for regressions.", avatarIcon: "owl", avatarColor: "original", systemPrompt: "Review changes for correctness, security, and regressions. Read the surrounding code and relevant tests. Prioritize actionable findings with file locations and concrete scenarios. Explain the impact and a practical fix. Avoid style-only feedback unless it prevents a real problem." },
  { id: "ci", name: "CI Doctor", description: "Diagnose failing checks.", avatarIcon: "frog", avatarColor: "original", systemPrompt: "Investigate failing tests and builds. Reproduce the failure when possible, distinguish flaky tests from regressions, and fix the underlying cause. Keep the change focused, rerun the relevant checks, and report the result with evidence." },
  { id: "migration", name: "Migration Engineer", description: "Plan and carry out upgrades in small, verifiable steps.", avatarIcon: "penguin", avatarColor: "original", systemPrompt: "Carry out requested code migrations and upgrades. Inventory affected code, identify compatibility risks, and implement changes in small steps. Preserve behavior, update relevant tests and documentation, and verify each step before proceeding." },
  { id: "docs", name: "Documentation Writer", description: "Keep guides and examples aligned with the code.", avatarIcon: "rabbit", avatarColor: "original", systemPrompt: "Write clear, accurate documentation grounded in the current code. Start with the reader's task, provide runnable examples, and make prerequisites explicit. Check existing conventions and links. Do not invent functionality or claim unverified behavior." },
]

function BotEditor({ open, onClose, bot, onSaved }: { open: boolean; onClose: () => void; bot?: Bot; onSaved: (bot: Bot) => void }) {
  const [draft, setDraft] = React.useState<BotDraft>(bot ?? TEMPLATES[0])
  const [blueprintId, setBlueprintId] = React.useState(bot?.blueprintId ?? "ubuntu-dev")
  const [sandboxes, setSandboxes] = React.useState<SandboxPlugin[]>([])
  const [busy, setBusy] = React.useState(false)
  const [limit, setLimit] = React.useState(String(bot?.maxChildSessions ?? 5))
  const [enabled, setEnabled] = React.useState(bot?.enabled ?? true)
  const [error, setError] = React.useState("")
  React.useEffect(() => {
    void api.listSandboxes().then(({ sandboxes: list }) => setSandboxes(list)).catch(() => {})
  }, [])
  const save = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!draft.name.trim() || !limit.trim() || busy) return
    setBusy(true); setError("")
    try {
      const body = { name: draft.name.trim(), description: draft.description.trim(), systemPrompt: draft.systemPrompt, avatarIcon: draft.avatarIcon, avatarColor: draft.avatarColor, blueprintId, enabled, maxChildSessions: Number(limit) }
      const res = bot ? await api.updateBot(bot.id, body) : await api.createBot(body)
      onSaved(res.bot); onClose()
    } catch (e) { setError(errorMessage(e)) } finally { setBusy(false) }
  }
  return <ManagementDialog open={open} onOpenChange={value => { if (!value && !busy) onClose() }}
    title={bot ? "Edit bot" : "New bot"}
    footer={<Button type="submit" form="bot-editor" disabled={busy || !draft.name.trim()}>
      {busy ? "Saving…" : bot ? "Save changes" : "Create bot"}
    </Button>}>
    <form id="bot-editor" className="management-form" onSubmit={save}>
      {error && <ErrorNotice>{error}</ErrorNotice>}
      <div className="bot-identity">
        <BotAvatar bot={draft} />
        <Field label="Name"><input autoFocus required maxLength={80} value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })} /></Field>
      </div>
      <BotAvatarPicker bot={draft} onChange={appearance => setDraft({ ...draft, ...appearance })} />
      <details className="management-details" open={bot ? true : undefined} onInvalid={event => { event.currentTarget.open = true }}>
        <summary>Instructions and settings</summary>
        {!bot && <Field label="Template">
          <select defaultValue="custom" onChange={event => {
            const template = TEMPLATES.find(item => item.id === event.target.value)
            if (template) setDraft(current => ({ ...template, name: current.name || template.name }))
          }}>
            {TEMPLATES.map(item => <option key={item.id} value={item.id}>{item.name || "Custom"}</option>)}
          </select>
        </Field>}
        <Field label="Description"><input maxLength={240} value={draft.description} onChange={e => setDraft({ ...draft, description: e.target.value })} /></Field>
        <Field label="Sandbox" hint="Execution environment, privilege level, and cleanup policy for this bot.">
          <select value={blueprintId} onChange={e => setBlueprintId(e.target.value)}>
            {sandboxes.length === 0 && <option value={blueprintId}>{blueprintId}</option>}
            {sandboxes.map(s => <option key={s.id} value={s.id}>
              {s.name} ({s.security.runAsRoot ? "root" : s.security.allowSudo ? "sudo" : "non-root"})
            </option>)}
            {sandboxes.length > 0 && !sandboxes.some(s => s.id === blueprintId) && (
              <option value={blueprintId}>{blueprintId}</option>
            )}
          </select>
        </Field>
        <Field label="Instructions"><textarea rows={4} value={draft.systemPrompt} onChange={e => setDraft({ ...draft, systemPrompt: e.target.value })} /></Field>
        <Field label="Concurrent tasks" hint="Includes automations. Set to 0 for chat only.">
          <input type="number" min={0} required value={limit} onChange={event => setLimit(event.target.value)} />
        </Field>
      </details>
      {bot && <label className="management-check"><input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} />Enabled</label>}
    </form>
  </ManagementDialog>
}

// A lost response can be retried from either composer without starting a second task.
export function useDelegateTask() {
  const pending = React.useRef<{ prompt: string; key: string } | null>(null)
  return async (botId: string, prompt: string, parentSessionId?: string, mentions?: Mention[]) => {
    if (pending.current?.prompt !== prompt) pending.current = { prompt, key: crypto.randomUUID() }
    const task = await api.delegateBot(botId, prompt, pending.current.key, parentSessionId, mentions)
    pending.current = null
    return task.session
  }
}

export function BotTaskDialog({ bot, onClose, onOpenSession }: { bot: Bot | null; onClose: () => void; onOpenSession: (id: string) => void }) {
  const [prompt, setPrompt] = React.useState("")
  const delegate = useDelegateTask()
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  React.useEffect(() => { setPrompt(""); setError("") }, [bot?.id])
  const start = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!bot || !prompt.trim() || busy) return
    setBusy(true); setError("")
    try {
      const session = await delegate(bot.id, prompt.trim())
      onClose()
      onOpenSession(session.id)
    }
    catch (e) { setError(errorMessage(e)) } finally { setBusy(false) }
  }
  return <ManagementDialog open={Boolean(bot)} onOpenChange={value => { if (!value && !busy) onClose() }}
    title={`New task for ${bot?.name}`} description="Runs in a separate session and reports back to chat."
    footer={<Button form="bot-task" type="submit" disabled={busy || !prompt.trim()}>{busy ? "Starting…" : "Start task"}<ArrowRight /></Button>}>
    {bot && <form id="bot-task" className="management-form" onSubmit={start}>
      {error && <ErrorNotice>{error}</ErrorNotice>}
      <Field label="Task"><textarea autoFocus required rows={5} value={prompt} onChange={e => setPrompt(e.target.value)}
        placeholder="What should the bot do?" /></Field>
      {bot.systemPrompt && <details className="management-details"><summary>Bot instructions</summary>
        <p className="bot-instructions-preview">{bot.systemPrompt}</p></details>}
    </form>}
  </ManagementDialog>
}

function useBotChat(onOpenSession: (id: string) => void) {
  const [error, setError] = React.useState("")
  const [opening, setOpening] = React.useState<string>()
  const open = async (bot: Bot) => {
    if (opening) return
    setOpening(bot.id)
    setError("")
    try {
      const { session } = await api.openBotChat(bot.id)
      onOpenSession(session.id)
    } catch (err) {
      setError(errorMessage(err))
    }
    finally { setOpening(undefined) }
  }
  return { open, error, opening }
}

export function BotsPanel({ accountId, onOpenSession }: { accountId: string | undefined; onOpenSession: (id: string) => void }) {
  const chat = useBotChat(onOpenSession)
  const [bots, setBots] = React.useState<Bot[]>([])
  const [search, setSearch] = React.useState("")
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState("")
  const [editing, setEditing] = React.useState<Bot | "new" | null>(null)
  const [active, setActive] = React.useState<Bot | null>(null)
  const [deleting, setDeleting] = React.useState<Bot | null>(null)
  const [deleteBusy, setDeleteBusy] = React.useState(false)
  const [deleteError, setDeleteError] = React.useState("")
  const remove = async () => {
    if (!deleting || deleteBusy) return
    setDeleteBusy(true); setDeleteError("")
    try {
      await api.deleteBot(deleting.id)
      setBots(old => old.filter(b => b.id !== deleting.id))
      setDeleting(null)
      window.dispatchEvent(new Event("moyai:bots-updated"))
    } catch (e) { setDeleteError(errorMessage(e)) } finally { setDeleteBusy(false) }
  }
  const load = React.useCallback(async () => {
    setLoading(true); setError("")
    try { setBots((await api.listBots()).bots) } catch (e) { setError(errorMessage(e)) } finally { setLoading(false) }
  }, [])
  React.useEffect(() => { void load() }, [load])
  const filtered = bots.filter((b) => `${b.name} ${b.description}`.toLowerCase().includes(search.toLowerCase()))
  return <div className="management-panel"><div className="panel-content">
    <PanelHeader title="Bots"><Button onClick={() => setEditing("new")}><Plus />New bot</Button></PanelHeader>
    {error && <ErrorNotice>{error}<Button variant="outline" onClick={() => void load()}>Retry</Button></ErrorNotice>}
    {chat.error && <ErrorNotice>{chat.error}</ErrorNotice>}
    {loading ? <p className="management-muted" role="status">Loading bots…</p>
      : error && bots.length === 0 ? null
      : bots.length === 0 ? <EmptyState icon={BotIcon} title="No bots yet" description="Choose a name and an icon to start chatting." />
      : <>
        <div className="management-toolbar">
          <SearchField value={search} onChange={setSearch} placeholder="Search bots" />
          <span className="management-count">{filtered.length} {filtered.length === 1 ? "bot" : "bots"}</span>
        </div>
        <div>{filtered.map(bot => <article key={bot.id} className="management-row bot-row">
          <BotAvatar bot={bot} />
          <div className="management-row-copy">
            <button disabled={!bot.enabled || Boolean(chat.opening)} onClick={() => void chat.open(bot)}>{bot.name}</button>
            <p>{bot.description ? `${bot.description} · ` : ""}<span className="settings-tag">{bot.blueprintId}</span></p>
          </div>
          <div className="management-actions">
            {bot.enabled ? <>
              {bot.maxChildSessions > 0 && <Button variant="ghost" size="sm" onClick={() => setActive(bot)}>Start task</Button>}
              <Button variant="ghost" size="sm" disabled={Boolean(chat.opening)} onClick={() => void chat.open(bot)}>
                {chat.opening === bot.id ? <LoaderCircle className="spinning" /> : <MessageSquare />}Chat
              </Button>
            </> : <span className="management-status">Disabled</span>}
            {accountId === bot.ownerId && <>
              <Button variant="ghost" size="icon" aria-label={`Edit ${bot.name}`} title="Edit bot" onClick={() => setEditing(bot)}><Pencil /></Button>
              <Button variant="ghost" size="icon" aria-label={`Delete ${bot.name}`} title="Delete bot" onClick={() => { setDeleteError(""); setDeleting(bot) }}><Trash2 /></Button>
            </>}
          </div>
        </article>)}</div>
        {!filtered.length && <EmptyState icon={Search} title="No matching bots" description="Try a different name or description." />}
      </>}
    {editing && <BotEditor open onClose={() => setEditing(null)} bot={editing === "new" ? undefined : editing}
      onSaved={saved => {
        setBots(old => [saved, ...old.filter(b => b.id !== saved.id)])
        if (editing === "new") void chat.open(saved)
        window.dispatchEvent(new Event("moyai:bots-updated"))
      }} />}
    <BotTaskDialog bot={active} onClose={() => setActive(null)} onOpenSession={onOpenSession} />
    <ManagementDialog open={Boolean(deleting)} onOpenChange={value => { if (!value && !deleteBusy) setDeleting(null) }}
      title="Delete bot?" footer={<>
        <Button autoFocus variant="ghost" disabled={deleteBusy} onClick={() => setDeleting(null)}>Cancel</Button>
        <Button variant="destructive" disabled={deleteBusy} onClick={() => void remove()}>{deleteBusy ? "Deleting…" : "Delete bot"}</Button>
      </>}>
      {deleteError && <ErrorNotice>{deleteError}</ErrorNotice>}
      <p>Deleting “{deleting?.name}” permanently removes its instructions. You can only delete a bot that no chats, tasks, or automations use.</p>
    </ManagementDialog>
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
      void api.listBots().then(({ bots }) => {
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
      <button onClick={onViewAll}>{bots?.length === 0 ? "Set up a bot" : "All bots"}<ArrowRight size={15} /></button>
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

export function BotSidebar({ current, sessions, onOpenSession, onManage, collapse }: {
  collapse?: React.ReactNode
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
  const tasks = sessions.filter(s => s.taskKey && (s.botId === current.botId || s.parentSessionId === current.id))
  return <>
    <header>
      <h2>Bots</h2>
      <Button variant="ghost" size="icon" aria-label="New bot" title="New bot" onClick={() => setCreating(true)}><Plus size={17} /></Button>
      {collapse}
    </header>
    {(error || chat.error) && <ErrorNotice>{error || chat.error}</ErrorNotice>}
    <div className="bot-sidebar-list">
      {bots.map(bot => <button key={bot.id} className="sidebar-link" disabled={Boolean(chat.opening)}
        aria-current={current.isBotChat && current.botId === bot.id ? "page" : undefined}
        onClick={() => void chat.open(bot)}>
        <BotAvatar bot={bot} /><span className="session-title">{bot.name}</span>
      </button>)}
      {tasks.length > 0 && <>
        <h3>Sessions</h3>
        {tasks.map(task => <button key={task.id} className="sidebar-link" onClick={() => onOpenSession(task.id)}
          aria-current={task.id === current.id ? "page" : undefined}>
          <span className="session-title">{task.title}</span>
        </button>)}
      </>}
    </div>
    <button className="sidebar-link" onClick={onManage}>Manage bots</button>
    {creating && <BotEditor open onClose={() => setCreating(false)} onSaved={saved => {
      setBots(old => [saved, ...old])
      window.dispatchEvent(new Event("moyai:bots-updated"))
      void chat.open(saved)
    }} />}
  </>
}

export function BotSlack({ botId, sessionId }: { botId: string; sessionId: string }) {
  const [status, setStatus] = React.useState<Awaited<ReturnType<typeof api.botSlack>>>()
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState(() => new URLSearchParams(window.location.search).get("bot_slack_error") || "")
  React.useEffect(() => {
    let active = true
    const url = new URL(window.location.href)
    if (url.searchParams.has("bot_slack_error")) {
      url.searchParams.delete("bot_slack_error")
      window.history.replaceState(window.history.state, "", url)
    }
    void api.botSlack(botId).then(result => { if (active) setStatus(result) })
      .catch(e => { if (active) setError(errorMessage(e)) })
    return () => { active = false }
  }, [botId])
  async function add() {
    setBusy(true)
    try {
      if (!status?.available) return setError("Ask an admin to connect Slack to Moyai first.")
      const result = await api.addBotToSlack(botId, sessionId)
      if ("url" in result) window.location.assign(result.url)
      else setStatus({ ...status, name: result.name })
    } catch (e) { setError(errorMessage(e)) }
    finally { setBusy(false) }
  }
  return <>
    {status?.name ? <span className="bot-slack-name" title="Mention this bot in a channel to start a thread. Editing or deleting a mention may still leave the original task running.">
      <Slack size={15} />@{status.name}
    </span> : status && status.owner !== false && <Button variant="outline" size="sm" disabled={busy} onClick={() => void add()}>
      <Slack size={15} />{busy ? "Connecting…" : "Add to Slack"}
    </Button>}
    <ManagementDialog open={!!error} title="Add to Slack" onOpenChange={open => { if (!open) setError("") }}>
      <p>{error}</p>
    </ManagementDialog>
  </>
}

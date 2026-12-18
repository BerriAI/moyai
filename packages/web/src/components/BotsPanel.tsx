import React from "react"
import { useLocation, useNavigate } from "react-router"
import { ArrowRight, ArrowUpRight, LoaderCircle, Bot as BotIcon, MessageSquare, Plus, Search, Slack } from "lucide-react"
import type { Bot, SandboxPlugin, Session } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { BotAvatar, BotAvatarPicker, downloadBotAvatar } from "./BotAvatar"
import { BotTools } from "./BotTools"
import { EmptyState, ErrorNotice, Field, ManagementDialog, PanelHeader, SearchField, errorMessage } from "./ManagementUI"
import { botTemplates, type BotDraft } from "./botTemplates"
import "./bots.css"

const templates = [
  [botTemplates.engineer, "Build and test product changes."],
  [botTemplates.reviewer, "Catch regressions in pull requests."],
  [botTemplates.ci, "Diagnose failing tests and builds."],
  [botTemplates.account, "Prepare for a customer call."],
] as const

export function BotEditor({ open, onClose, bot, onSaved, toolsEnabled }: {
  open: boolean; onClose: () => void; bot?: Bot; onSaved: (bot: Bot) => void; toolsEnabled?: boolean
}) {
  const [draft, setDraft] = React.useState<BotDraft | null>(bot ?? null)
  const [blueprintId, setBlueprintId] = React.useState(bot?.blueprintId ?? "ubuntu-dev")
  const [sandboxes, setSandboxes] = React.useState<SandboxPlugin[]>([])
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  React.useEffect(() => {
    void api.listSandboxes().then(res => { if (Array.isArray(res?.sandboxes)) setSandboxes(res.sandboxes) }).catch(() => {})
  }, [])
  const save = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!draft?.name.trim() || busy) return
    setBusy(true); setError("")
    try {
      const body = { name: draft.name.trim(), description: draft.description.trim(), systemPrompt: draft.systemPrompt, avatarIcon: draft.avatarIcon, avatarColor: draft.avatarColor, blueprintId }
      const res = bot ? await api.updateBot(bot, body) : await api.createBot({ ...body, mcpAccess: draft.mcpAccess })
      onSaved(res.bot); onClose()
    } catch (e) { setError(errorMessage(e)) } finally { setBusy(false) }
  }
  return <ManagementDialog open={open} onOpenChange={value => { if (!value && !busy) onClose() }}
    title={bot ? "Edit bot" : draft ? "New bot" : "Choose a template"} wide={!draft}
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
      <div className="bot-identity">
        <BotAvatar bot={draft} />
        <Field label="Name"><input autoFocus required maxLength={80} value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })} /></Field>
      </div>
      <BotAvatarPicker bot={draft} onChange={appearance => setDraft({ ...draft, ...appearance })} />
      {toolsEnabled && <BotTools compact value={draft.mcpAccess ?? "all"} disabled={busy}
        onChange={mcpAccess => setDraft({ ...draft, mcpAccess })} />}
      <details className="management-details" open={bot ? true : undefined} onInvalid={event => { event.currentTarget.open = true }}>
        <summary>Instructions and settings</summary>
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

export function BotsPanel({ accountId, search, onSearchChange, onOpenSession, toolsEnabled }: {
  accountId: string | undefined
  toolsEnabled?: boolean
  search: string
  onSearchChange: (search: string) => void
  onOpenSession: (id: string) => void
}) {
  const chat = useBotChat(onOpenSession)
  const [bots, setBots] = React.useState<Bot[]>([])
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState("")
  const [creating, setCreating] = React.useState(false)
  const [archived, setArchived] = React.useState(false)
  const [restoring, setRestoring] = React.useState<string>()
  const [restoreError, setRestoreError] = React.useState("")
  const request = React.useRef(0)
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
  const rows = (items: Bot[]) => <div>{items.map(bot => <article key={bot.id} className="management-row bot-row">
    <BotAvatar bot={bot} />
    <div className="management-row-copy">
      <button disabled={!bot.enabled || Boolean(chat.opening)} onClick={() => void chat.open(bot)}>{bot.name}</button>
      <p>{bot.description ? `${bot.description} · ` : ""}<span className="settings-tag">{bot.blueprintId}</span></p>
    </div>
    <div className="management-actions">
      {bot.enabled ? <Button variant="ghost" size="sm" disabled={Boolean(chat.opening)} onClick={() => void chat.open(bot)}>
        {chat.opening === bot.id ? <LoaderCircle className="spinning" /> : <MessageSquare />}Open
      </Button> : <Button variant="outline" size="sm" disabled={Boolean(restoring)} onClick={() => void restore(bot)}>
        {restoring === bot.id ? "Restoring…" : "Restore bot"}
      </Button>}
    </div>
  </article>)}</div>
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
    {chat.error && <ErrorNotice>{chat.error}{chat.retry && <Button variant="ghost" onClick={() => void chat.open(chat.retry!)}>Retry opening chat</Button>}</ErrorNotice>}
    {loading ? <p className="management-muted" role="status">Loading bots…</p>
      : error ? null
      : !filtered.length && search.trim() ? <EmptyState icon={Search} title="No bots match your search" description="Try a different name or description." />
      : <>
        <section className="bot-catalog-section" aria-label="Mine"><h2>Mine</h2>{mine.length ? rows(mine)
          : archived ? <EmptyState icon={BotIcon} title="No archived bots" description="Archived bots appear here." />
          : <EmptyState icon={BotIcon} title="No active bots of your own" description="Give a bot instructions for work you do often.">
            <Button onClick={() => setCreating(true)}>New bot</Button>
          </EmptyState>}</section>
        {!archived && shared.length > 0 && <section className="bot-catalog-section" aria-label="Shared with me"><h2>Shared with me</h2>{rows(shared)}</section>}
      </>}
    {creating && <BotEditor open toolsEnabled={toolsEnabled} onClose={() => setCreating(false)}
      onSaved={saved => {
        setBots(old => [saved, ...old.filter(b => b.id !== saved.id)])
        setArchived(false); onSearchChange("")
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

export function BotSidebar({ current, sessions, onOpenSession, onManage, collapse, toolsEnabled }: {
  collapse?: React.ReactNode
  toolsEnabled?: boolean
  current: Session; sessions: Session[]; onOpenSession: (id: string) => void; onManage: () => void
}) {
  const [bots, setBots] = React.useState<Bot[]>([])
  const [creating, setCreating] = React.useState(false)
  const [error, setError] = React.useState("")
  const chat = useBotChat(onOpenSession)
  React.useEffect(() => {
    let active = true
    void api.listBots("mine").then(({ bots }) => {
      if (active) setBots(bots.filter(bot => bot.enabled))
    }).catch(e => { if (active) setError(errorMessage(e)) })
    return () => { active = false }
  }, [current.botId])
  const tasks = sessions.filter(s => s.taskKey && (s.botId === current.botId || s.parentSessionId === current.id))
  return <>
    <header>
      <h2>All Bots</h2>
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
    <button className="sidebar-link" onClick={onManage}>All Bots</button>
    {creating && <BotEditor open toolsEnabled={toolsEnabled} onClose={() => setCreating(false)} onSaved={saved => {
      setBots(old => [saved, ...old])
      window.dispatchEvent(new Event("moyai:bots-updated"))
      void chat.open(saved)
    }} />}
  </>
}

export function BotSlack({ bot, sessionId, owner }: { bot: Bot; sessionId: string; owner: boolean }) {
  const botId = bot.id
  const routerLocation = useLocation()
  const routerNavigate = useNavigate()
  const [status, setStatus] = React.useState<Awaited<ReturnType<typeof api.botSlack>>>()
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState(() => new URLSearchParams(routerLocation.search).get("bot_slack_error") || "")
  const [avatarError, setAvatarError] = React.useState(false)
  const [retry, setRetry] = React.useState(0)
  React.useEffect(() => {
    let active = true
    const params = new URLSearchParams(routerLocation.search)
    if (params.has("bot_slack_error") || params.has("bot_slack")) {
      params.delete("bot_slack_error")
      params.delete("bot_slack")
      const next = params.toString()
      routerNavigate(
        { pathname: routerLocation.pathname, search: next ? `?${next}` : "", hash: routerLocation.hash },
        { replace: true },
      )
    }
    void api.botSlack(botId).then(result => { if (active) setStatus(result) })
      .catch(e => { if (active) setError(errorMessage(e)) })
    return () => { active = false }
  }, [botId, retry, routerLocation.hash, routerLocation.pathname, routerLocation.search, routerNavigate])
  React.useEffect(() => {
    // Authorization happens in another tab; pick up the result when the user comes back.
    if (!status?.available || (status.name && !status.reauthorize && !status.migrating)) return
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const refresh = () => void api.botSlack(botId, true).then(result => { if (active) setStatus(result) }).catch(() => {
      if (active && status.migrating) timer = setTimeout(refresh, 1000)
    })
    if (status.migrating) timer = setTimeout(refresh, 1000)
    else window.addEventListener("focus", refresh)
    return () => { active = false; clearTimeout(timer); window.removeEventListener("focus", refresh) }
  }, [botId, status])
  async function add() {
    setBusy(true)
    setError("")
    try {
      if (!status?.available) return setError("Ask an admin to connect Slack to Commit first.")
      const result = await api.addBotToSlack(botId, sessionId)
      if ("url" in result) {
        const popup = window.open(result.url, "_blank")
        if (popup) popup.opener = null
        else window.location.assign(result.url)
      }
      else setStatus({ ...status, ...result, reauthorize: false, migrating: false })
    } catch (e) { setError(errorMessage(e)) }
    finally { setBusy(false) }
  }
  return <div className="bot-general">
    {status?.migrating && <p className="management-muted" role="status">Updating Slack app…</p>}
    {error && <ErrorNotice>Couldn’t connect Slack. {error} <Button variant="ghost" size="sm" onClick={() => { setError(""); setRetry(value => value + 1) }}>Try again</Button></ErrorNotice>}
    {!status && !error ? <p className="management-muted" role="status">Checking Slack connection…</p>
      : status && (status.name ? <><strong className="bot-slack-name"><Slack size={16} /> Connected as @{status.name}</strong>
        <p>Invite @{status.name} to a channel, then mention it with your request. Replies stay in that Slack thread.</p>
        {owner && status.reauthorize && <Button variant="outline" disabled={busy || status.migrating} onClick={() => void add()}>
          <Slack />{busy ? "Connecting…" : "Reauthorize in Slack"}
        </Button>}
        {owner && status.appId && <div data-bot-color={bot.avatarColor}>
          <p>Slack requires you to upload the app icon. Download this bot’s avatar and upload it under Display Information in <a
            href={`https://api.slack.com/apps/${encodeURIComponent(status.appId)}/general`}
            target="_blank" rel="noreferrer">Slack app settings</a>.</p>
          <Button variant="outline" onClick={event => {
            setAvatarError(false)
            const tint = getComputedStyle(event.currentTarget).getPropertyValue("--tint").trim()
            void downloadBotAvatar(bot, tint).catch(() => setAvatarError(true))
          }}>Download avatar</Button>
          {avatarError && <ErrorNotice>Couldn’t download this bot’s avatar. Try again.</ErrorNotice>}
        </div>}</>
        : <><strong>Not connected</strong>
          {!status.available ? <p>Ask a Moyai admin to connect Slack.</p>
            : owner && status.owner !== false ? <div><Button variant="outline" disabled={busy || status.migrating} onClick={() => void add()}>
              <Slack />{busy ? "Connecting…" : status.reauthorize ? "Reauthorize in Slack" : "Connect Slack"}</Button></div>
              : <p>Only the owner can connect this bot to Slack.</p>}</>)}
  </div>
}

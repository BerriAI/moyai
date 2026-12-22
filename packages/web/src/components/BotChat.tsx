import React from "react"
import { useLocation } from "react-router"
import { CalendarClock, CheckCircle2, ClipboardList, Pencil, Plus, Settings, Slack, Wrench } from "lucide-react"
import type { Bot, BotActivity, Session } from "@moyai/shared"
import { Button } from "@/components/ui/button"
import { api, ApiError } from "../v2-api"
import { BotAvatar } from "./BotAvatar"
import { BotSchedules } from "./BotSchedules"
import { BotTools } from "./BotTools"
import { BotEditor, BotTaskDialog, useBotWrite } from "./BotsPanel"
import { BotSlack } from "./BotSlack"
import { EmptyState, ErrorNotice, Field, ManagementDialog, Select, errorMessage } from "./ManagementUI"
import { filterBotWork, workStatus, type WorkFilter } from "./botWorkState"

type BotView = "work" | "needs-you" | "settings"
const workPageSize = 30
const settingsTabs = ["General", "Tools", "Slack", "Triggers"] as const
const settingsIcons = { General: Settings, Tools: Wrench, Slack, Triggers: CalendarClock }
const visibilityLabels = { private: "Private", team: "My team", organization: "Everyone in this workspace" } as const
function returningFromSlack(search: string) {
  const query = new URLSearchParams(search)
  return query.has("bot_slack") || query.has("bot_slack_error")
}

export function useBotChatView(botId: string | undefined, revision: string, toolsEnabled: boolean) {
  const { search } = useLocation()
  const [bot, setBot] = React.useState<Bot>()
  const [canShareWithTeam, setCanShareWithTeam] = React.useState(false)
  const [activity, setActivity] = React.useState<BotActivity>()
  const [error, setError] = React.useState("")
  const [botError, setBotError] = React.useState("")
  const [loadingMore, setLoadingMore] = React.useState(false)
  const [view, setView] = React.useState<BotView | null>(null)
  const interacted = React.useRef(false)
  const request = React.useRef(0)
  const botRequest = React.useRef(0)
  const workPages = React.useRef(1)
  const previousWorkCount = React.useRef<number>(undefined)
  const loadedWorkCount = React.useRef(0)
  React.useEffect(() => {
    if (!botId || !returningFromSlack(search)) return
    interacted.current = true
    setView("settings")
  }, [botId, search])
  const refresh = React.useCallback(async (loadMore = false) => {
    if (!botId) return
    if (loadMore) workPages.current++
    const id = ++request.current
    if (loadMore) setLoadingMore(true)
    try {
      const requested = workPages.current
      const [data, ...pages] = await Promise.all(Array.from({ length: requested }, (_, page) =>
        api.botActivity(botId, page * workPageSize, workPageSize)))
      if (request.current !== id) return
      const growth = previousWorkCount.current === undefined ? 0 : Math.max(0, data.workCount - previousWorkCount.current)
      const preserve = loadedWorkCount.current + growth
      const needed = Math.ceil(Math.min(data.workCount, preserve) / workPageSize)
      if (needed > requested) {
        pages.push(...await Promise.all(Array.from({ length: needed - requested }, (_, page) =>
          api.botActivity(botId, (requested + page) * workPageSize, workPageSize))))
        if (request.current !== id) return
      }
      const work = [...new Map([data, ...pages].flatMap(page => page.work).map(row => [row.id, row])).values()]
        .slice(0, Math.max(requested * workPageSize, preserve))
      previousWorkCount.current = data.workCount
      loadedWorkCount.current = work.length
      setActivity({ ...data, work })
      if (data.workCount && !interacted.current) {
        interacted.current = true
        setView(current => current ?? "work")
      }
      setError("")
    } catch (cause) { if (request.current === id) setError(errorMessage(cause)) }
    finally { if (request.current === id) setLoadingMore(false) }
  }, [botId])
  const loadBot = React.useCallback(async () => {
    if (!botId) return
    const id = ++botRequest.current
    try {
      const result = await api.listBots()
      if (botRequest.current !== id) return
      const found = result.bots.find(item => item.id === botId)
      if (!found) throw new Error("Bot not found.")
      setBot(found)
      setCanShareWithTeam(result.canShareWithTeam === true)
      setBotError("")
    } catch (cause) {
      if (botRequest.current === id) {
        setBot(undefined)
        setBotError(errorMessage(cause))
      }
    }
  }, [botId])
  const select = (next: BotView | null) => {
    interacted.current = true
    if (next === "settings") {
      setBot(undefined)
      setBotError("")
      void loadBot()
    }
    setView(next)
  }
  React.useEffect(() => {
    void loadBot()
    return () => { botRequest.current++ }
  }, [loadBot])
  React.useEffect(() => {
    if (!botId) return
    void refresh()
    const timer = window.setInterval(() => { void refresh() }, 10000)
    return () => { window.clearInterval(timer); request.current++ }
  }, [botId, revision, refresh])
  return { bot, setBot, canShareWithTeam, toolsEnabled, activity, view, select, refresh, loadBot, error, botError, loadingMore }
}

type BotChatView = ReturnType<typeof useBotChatView>

export function BotChatControls({ model, panelObscured, onSelect }: {
  model: BotChatView; panelObscured: boolean; onSelect: (view: BotView | null) => void
}) {
  const view = panelObscured ? null : model.view
  return <div className="bot-chat-controls">
    <Button variant={view === "work" ? "secondary" : "ghost"} size="sm" aria-expanded={view === "work"}
      onClick={() => onSelect(view === "work" ? null : "work")}><ClipboardList />Work{model.activity && <span className="bot-count">{model.activity.workCount}</span>}</Button>
    <Button variant={view === "needs-you" ? "secondary" : "ghost"} size="sm" aria-expanded={view === "needs-you"}
      onClick={() => onSelect(view === "needs-you" ? null : "needs-you")}><CheckCircle2 />Needs you{model.activity && <span className="bot-count">{model.activity.pendingApprovals.length}</span>}</Button>
    <Button variant="ghost" size="sm" onClick={() => onSelect("settings")}><Settings />Settings</Button>
  </div>
}

export function BotChatSurface({ model, session, sessions, onOpenSession, onReview }: {
  model: BotChatView; session: Session; sessions: Session[]; onOpenSession: (id: string) => void
  onReview: (sessionId: string, approvalId: string) => void
}) {
  const { activity, bot, error, view, select, refresh } = model
  const [filter, setFilter] = React.useState<WorkFilter>("all")
  const [task, setTask] = React.useState(false)
  if (!view) return null
  if (view === "settings") return <BotSettings model={model} session={session} sessions={sessions} onOpenSession={onOpenSession} />
  const work = filterBotWork(activity?.work ?? [], filter)
  const needsYou = view === "needs-you"
  const title = needsYou ? "Needs you" : "Work"
  return <aside className="bot-work-panel" aria-label={title}>
    <div className="bot-work-heading"><h2>{title}</h2>
      {!needsYou && bot?.enabled && bot.ownerId === session.userId && bot.maxChildSessions > 0 && <Button size="sm" onClick={() => setTask(true)}><Plus />New task</Button>}
    </div>
    {(error || model.botError) && <ErrorNotice>{error ? `${needsYou ? "Couldn’t load approvals" : "Couldn’t load work"}. ${error}` : model.botError}
      <Button variant="ghost" size="sm" onClick={() => { void refresh(); void model.loadBot() }}>Retry</Button>
    </ErrorNotice>}
    {!activity && !error ? <p className="management-muted loading-hint" role="status">{needsYou ? "Loading approvals…" : "Loading work…"}</p> : activity && (needsYou
      ? activity.pendingApprovals.length ? <ul className="bot-work-list">{activity.pendingApprovals.map(approval => <li key={approval.id}>
        <div><strong>{approval.summary}</strong><small>{approval.sessionTitle}</small></div>
        <Button variant="outline" size="sm" onClick={() => { select(null); onReview(approval.sessionId, approval.id) }}>Review approval</Button>
      </li>)}</ul> : <EmptyState icon={CheckCircle2} title="Nothing needs your approval" description="Requests from this bot and its work appear here." />
      : <>
        <div className="management-filters" role="group" aria-label="Filter work">
          {(["all", "working", "done"] as const).map(value => <button key={value} aria-pressed={filter === value}
            onClick={() => setFilter(value)}>{value === "all" ? "All" : value === "working" ? "Working" : "Done"}</button>)}
        </div>
        {work.length ? <ul className="bot-work-list">{work.map(item => <li key={item.id}>
          <div><strong>{item.title.replace(/^\[Auto\] /, "")}</strong><small>{item.automationId && "Automation · "}{workStatus[item.status]}</small></div>
          <Button variant="outline" size="sm" onClick={() => onOpenSession(item.id)}>Open</Button>
        </li>)}</ul> : <EmptyState icon={ClipboardList} title={activity.workCount ? "No work matches this filter" : "No work yet"}
          description={activity.workCount ? "Try another filter or load more work." : bot?.ownerId === session.userId ? "Message the bot or start a task." : "Message the bot to get started."} />}
        {activity.work.length < activity.workCount && <Button variant="outline" disabled={model.loadingMore} onClick={() => void refresh(true)}>Load more</Button>}
      </>)}
    {task && bot && <BotTaskDialog bot={bot} sessionId={session.id} onClose={() => setTask(false)} onStarted={() => { void refresh() }} />}
  </aside>
}

function BotSettings({ model, session, sessions, onOpenSession }: {
  model: BotChatView; session: Session; sessions: Session[]; onOpenSession: (id: string) => void
}) {
  const { search } = useLocation()
  const [tab, setTab] = React.useState<typeof settingsTabs[number]>(() => returningFromSlack(search) ? "Slack" : "General")
  const [edit, setEdit] = React.useState(false)
  const [toolDraft, setToolDraft] = React.useState<Bot["mcpAccess"]>()
  const [confirm, setConfirm] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const { bot, setBot, select } = model
  const writeBot = useBotWrite()
  const owner = bot?.ownerId === session.userId
  const activeTab = owner ? tab : "General"
  const visibility = bot?.visibility ?? "private"
  function saved(next: Bot) {
    setBot(next)
    writeBot(next)
  }
  async function update(settings: Partial<Bot>) {
    if (!bot || busy) return
    setBusy(true); setError("")
    try {
      saved((await api.updateBot(bot, settings)).bot)
      if (settings.mcpAccess !== undefined) setToolDraft(undefined)
      setConfirm(false)
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409 && settings.mcpAccess !== undefined) {
        await model.loadBot()
        setError("This bot changed. Review your selection and save again.")
      } else setError(errorMessage(cause))
    } finally { setBusy(false) }
  }
  return <>
    <ManagementDialog open wide title={bot?.name ?? session.title} icon={bot && <BotAvatar bot={bot} />}
      titleAction={owner && <Button variant="ghost" size="icon" aria-label="Edit bot" title="Edit bot" onClick={() => setEdit(true)}><Pencil size={16} /></Button>}
      onOpenChange={open => { if (!open) select(null) }} footer={<>
        <Button variant="outline" onClick={() => select(null)}>Back to bot</Button>
        {activeTab === "Tools" && <Button disabled={busy || toolDraft === undefined}
          onClick={() => void update({ mcpAccess: toolDraft })}>{busy ? "Saving…" : "Save tools"}</Button>}
      </>}>
      {owner && <div className="management-filters bot-settings-tabs" role="group" aria-label="Bot settings">
        {settingsTabs.filter(label => label !== "Tools" || model.toolsEnabled).map(label => {
          const Icon = settingsIcons[label]
          return <button key={label} aria-pressed={tab === label} onClick={() => setTab(label)}><Icon size={16} />{label}</button>
        })}
      </div>}
      {!bot ? model.botError ? <ErrorNotice>{model.botError}<Button variant="ghost" onClick={() => void model.loadBot()}>Retry</Button></ErrorNotice>
        : <p className="management-muted loading-hint" role="status">Loading settings…</p>
        : activeTab === "General" ? <div className="bot-general">
          <dl><dt>Description</dt><dd>{bot.description || "No description"}</dd>
            {owner && <><dt>Instructions</dt><dd className="bot-instructions-preview">{bot.systemPrompt || "No instructions"}</dd></>}</dl>
          {owner ? <>
            <div className="management-form"><Field label="Visibility">
              <Select value={visibility} disabled={busy} onChange={event => {
                const value = event.target.value as keyof typeof visibilityLabels
                void update({ visibility: value })
              }}>
                <option value="private">{visibilityLabels.private}</option>
                {model.canShareWithTeam && <option value="team">{visibilityLabels.team}</option>}
                {!model.canShareWithTeam && visibility === "team" && <option value="team" hidden>{visibilityLabels.team}</option>}
                <option value="organization">{visibilityLabels.organization}</option>
              </Select>
            </Field></div>
            <p className="management-muted">Sharing lets others open their own chats. Your chats and work stay private.</p>
            {error && !confirm && <ErrorNotice>{error}</ErrorNotice>}
            <div className="bot-empty-actions"><Button onClick={() => setEdit(true)}>Edit general settings</Button>
              {bot.enabled && <Button variant="outline" onClick={() => setConfirm(true)}>Archive bot</Button>}</div></>
            : <p className="management-muted">Only the owner can edit this bot.</p>}
          {!bot.enabled && <p className="management-muted">This bot is archived. Restore it from All Bots.</p>}
        </div> : activeTab === "Tools" ? <div className="bot-general">
          <BotTools value={toolDraft ?? bot.mcpAccess ?? "all"} onChange={setToolDraft} disabled={busy} />
          {error && <ErrorNotice>{error}</ErrorNotice>}
        </div> : activeTab === "Slack" ? <BotSlack key={bot.id} bot={bot} sessionId={session.id} />
        : <BotSchedules scopedBot={bot} sessions={sessions} onOpenSession={id => { select(null); onOpenSession(id) }} />}
    </ManagementDialog>
    {edit && bot && <BotEditor open bot={bot} onClose={() => setEdit(false)} onSaved={saved} />}
    {confirm && <ManagementDialog open title="Archive bot?" onOpenChange={open => { if (!open && !busy) setConfirm(false) }}
      footer={<><Button variant="ghost" disabled={busy} onClick={() => setConfirm(false)}>Cancel</Button>
        <Button variant="destructive" disabled={busy} onClick={() => void update({ enabled: false })}>{busy ? "Archiving…" : "Archive bot"}</Button></>}>
      <p>This stops new work. Existing sessions and the Slack app stay in place.</p>{error && <ErrorNotice>{error}</ErrorNotice>}
    </ManagementDialog>}
  </>
}

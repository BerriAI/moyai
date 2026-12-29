import React from "react"
import type { Automation, HarnessEntry, LiveSessionWake, Session } from "@moyai/shared"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  ArrowLeft, CalendarClock, Check, ChevronRight, CircleAlert, CircleCheck, CircleMinus, Loader2, MoreHorizontal, Pause, Pencil, Play, Plus, Trash2,
} from "lucide-react"
import { DropdownMenu } from "radix-ui"
import { Button } from "@/components/ui/button"
import type { AutomationRoute } from "../appRoute"
import { api, type ModelItem, type SessionDefaults } from "../v2-api"
import { AutomationEditor, WebhookCredentials, type WebhookCredential } from "./AutomationEditor"
import { automationAgent, automationScheduleLabel, lastRun, relativeTime, runState, runStateLabel, scheduleZone, type RunState } from "./automationState"
import { BotAvatar } from "./BotAvatar"
import { EmptyState, ErrorNotice, errorMessage, ManagementDialog, PanelHeader, SearchField } from "./ManagementUI"
import { MuteAction, MutedBell } from "./Notifications"
import "./bots.css"
import "./automations.css"

type AutomationList = Awaited<ReturnType<typeof api.listAutomations>>
const automationsKey = ["automations"]
const runsShown = 10
const icons: Record<RunState, typeof CircleCheck> = {
  running: Loader2, approval: CircleAlert, finished: CircleCheck, failed: CircleAlert, sign_in: CircleAlert, skipped: CircleMinus, ended: CircleMinus,
}

function RunIcon({ state }: { state: RunState }) {
  const Icon = icons[state]
  return <Icon size={14} className={state === "running" ? "spinning" : undefined} aria-hidden />
}

/** One line. A normal finish needs only its time, so anything else stands out while scanning. */
function LastRun({ auto, sessions }: { auto: Automation; sessions: Session[] }) {
  const run = lastRun(auto, sessions)
  if (!run) return <>Never run</>
  return <span className="run-state" data-state={run.state}><RunIcon state={run.state} />
    <span className={run.state === "finished" ? "sr-only" : "run-word"}>{runStateLabel[run.state]}</span>
    <span className="run-time">{relativeTime(run.at)}</span></span>
}

const fullSchedule = (auto: Automation) => [automationScheduleLabel(auto), scheduleZone(auto)].filter(Boolean).join(" ")

const timerSchedule = (wake: LiveSessionWake) => fullSchedule({ triggerType: "cron", webhookProvider: null, cronExpression: wake.cron ?? null, timezone: wake.timezone ?? "UTC" } as Automation)
const firstLine = (text: string) => {
  const line = text.trim().split("\n")[0]
  return line.length > 80 ? `${line.slice(0, 79).trimEnd()}…` : line
}

/** Every automation the signed-in person owns, whether Moyai or one of their bots runs it. */
export function AutomationsPage({ route, navigate, sessions, harnesses, models, defaults, ownerName, onOpenSession, onRunStarted }: {
  route: AutomationRoute
  navigate: (route: AutomationRoute, options?: { replace?: boolean }) => void
  sessions: Session[]
  harnesses: HarnessEntry[]
  models: ModelItem[]
  defaults?: SessionDefaults
  ownerName?: string
  onOpenSession: (id: string) => void
  onRunStarted: () => void
}) {
  const queryClient = useQueryClient()
  // Runs start on their own, so the open page checks for them.
  const automations = useQuery({ queryKey: automationsKey, queryFn: ({ signal }) => api.listAutomations(signal), refetchInterval: 30_000 })
  const botList = useQuery({ queryKey: ["automation-bots"], queryFn: () => api.listBots("mine") })
  const bots = botList.data?.bots ?? (botList.isError ? [] : undefined)
  const [editor, setEditor] = React.useState<{ item?: Automation }>()
  const [removing, setRemoving] = React.useState<Automation>()
  const [credentials, setCredentials] = React.useState<WebhookCredential>()
  const [notice, setNotice] = React.useState("")
  React.useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(""), 3500)
    return () => clearTimeout(timer)
  }, [notice])

  const items = automations.data?.automations ?? []
  // Recurring timers a chat set for itself. They run in that chat, so opening one goes there.
  const timers = (automations.data?.sessionWakes ?? []).filter((wake): wake is LiveSessionWake & { dueAt: string } => !!wake.cron && !!wake.dueAt)
  const timerBot = (wake: LiveSessionWake) => bots?.find(bot => bot.id === sessions.find(session => session.id === wake.sessionId)?.botId)
  const nextRuns = automations.data?.nextRuns ?? {}
  const selected = route.automationId ? items.find(item => item.id === route.automationId) : undefined
  const selectedTimer = route.automationId ? timers.find(wake => wake.id === route.automationId) : undefined
  const openList = (options?: { replace?: boolean }) => navigate({ ...route, automationId: null }, options)
  // Pausing a bot’s schedule holds back its recurring runs. Events still start the rest.
  const botPaused = (item: Automation) => item.triggerType === "cron" && bots?.find(bot => bot.id === item.botId)?.schedulePaused === true
  const timerNext = (wake: LiveSessionWake & { dueAt: string }) => timerBot(wake)?.schedulePaused ? "Paused" : relativeTime(wake.dueAt)
  const nextLabel = (item: Automation) => !item.enabled ? "Paused" : botPaused(item) ? "Bot’s schedule is paused" : nextRuns[item.id] ? relativeTime(nextRuns[item.id]!) : ""

  const nextOf = (item: Automation) => nextLabel(item) || (item.triggerType === "webhook" ? "When triggered" : automations.isFetching ? "Updating…" : automations.isError ? "Unavailable" : "Not scheduled")

  // Show the write at once, then refetch. The refetch also replaces a list request that started before the write.
  // Only the server works out the next run, so the old one goes until it answers.
  function applyWrite(id: string, change: (list: Automation[]) => Automation[]) {
    queryClient.setQueryData<AutomationList>(automationsKey, list => ({
      ...list, automations: change(list?.automations ?? []), nextRuns: { ...list?.nextRuns, [id]: null },
    }))
    void queryClient.invalidateQueries({ queryKey: automationsKey })
  }
  const action = useMutation({
    mutationFn: async ({ item, kind }: { item: Automation; kind: "run" | "toggle" }) => {
      if (kind === "run") {
        const { sessionId } = await api.runAutomation(item.id)
        // The server does not say which limit held it back.
        if (!sessionId) throw new Error("Not started. A previous run is still active or the bot is at its task limit. Try again when one finishes.")
        onRunStarted()
        setNotice(`${item.name} is running.`)
        return
      }
      const { automation } = await api.updateAutomation(item.id, { enabled: !item.enabled })
      applyWrite(item.id, list => list.map(value => value.id === item.id ? { ...automation, webhookToken: null } : value))
      setNotice(`${item.name} ${automation.enabled ? "resumed" : "paused"}.`)
    },
    onMutate: () => setNotice(""),
    // A failed start is recorded on the automation, so read it back either way.
    onSettled: () => queryClient.invalidateQueries({ queryKey: automationsKey }),
  })
  const removal = useMutation({
    mutationFn: (item: Automation) => api.deleteAutomation(item.id),
    onSuccess: (_removed, item) => {
      setRemoving(undefined)
      openList({ replace: true })
      applyWrite(item.id, list => list.filter(value => value.id !== item.id))
      setNotice(`${item.name} removed.`)
    },
  })
  const [removingTimer, setRemovingTimer] = React.useState<LiveSessionWake>()
  const timerRemoval = useMutation({
    mutationFn: (wake: LiveSessionWake) => api.cancelSessionWake(wake.id),
    onSuccess: (_removed, wake) => {
      setRemovingTimer(undefined)
      openList({ replace: true })
      queryClient.setQueryData<AutomationList>(automationsKey, list => list && { ...list, sessionWakes: list.sessionWakes?.filter(value => value.id !== wake.id) })
      void queryClient.invalidateQueries({ queryKey: automationsKey })
      setNotice("Schedule removed.")
    },
  })
  const { reset } = action
  React.useEffect(() => reset(), [route.automationId, reset])

  const term = route.q.trim().toLowerCase()
  const rows = term ? items.filter(item => [item.name, item.prompt, automationAgent(item, bots).name].some(text => text.toLowerCase().includes(term))) : items
  const timerName = (wake: LiveSessionWake) => timerBot(wake)?.name ?? wake.sessionTitle
  const timerRows = term ? timers.filter(wake => [timerName(wake), wake.prompt].some(text => text.toLowerCase().includes(term))) : timers
  const create = <Button onClick={() => setEditor({})}><Plus />New automation</Button>
  const loadError = automations.error && <ErrorNotice>{errorMessage(automations.error)}
    <Button variant="ghost" onClick={() => void automations.refetch()}>Retry</Button></ErrorNotice>

  return <div className="management-panel automations-page">
    {route.automationId ? <div className="panel-content automation-detail">
      <Button className="automation-back" variant="ghost" size="sm" onClick={() => openList()}><ArrowLeft />Automations</Button>
      {loadError}
      {selected ? <Detail key={selected.id} item={selected} agent={automationAgent(selected, bots).name} avatar={<BotAvatar bot={automationAgent(selected, bots)} />}
        harness={harnesses.find(harness => harness.id === selected.harnessId)?.name ?? selected.harnessId}
        ownerName={ownerName} next={nextOf(selected)} sessions={sessions} onOpenSession={onOpenSession}
        error={action.error ? errorMessage(action.error) : ""}
        actions={<div className="management-actions">
          <Button size="sm" variant="outline" disabled={action.isPending} onClick={() => action.mutate({ item: selected, kind: "run" })}>
            {action.isPending && action.variables.kind === "run" ? <Loader2 className="spinning" /> : <Play />}Run now</Button>
          <Button size="sm" variant="ghost" disabled={action.isPending} onClick={() => action.mutate({ item: selected, kind: "toggle" })}>
            {selected.enabled ? <Pause /> : <Play />}{selected.enabled ? "Pause" : "Resume"}</Button>
          <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild><Button size="icon-sm" variant="ghost" aria-label="More actions"><MoreHorizontal /></Button></DropdownMenu.Trigger>
            <DropdownMenu.Portal><DropdownMenu.Content className="menu" align="end" sideOffset={4}>
              <DropdownMenu.Item onSelect={() => setEditor({ item: selected })}><Pencil size={16} />Edit</DropdownMenu.Item>
              <MuteAction kind="automation" id={selected.id} size={16} />
              <DropdownMenu.Item data-danger onSelect={() => { removal.reset(); setRemoving(selected) }}><Trash2 size={16} />Remove</DropdownMenu.Item>
            </DropdownMenu.Content></DropdownMenu.Portal>
          </DropdownMenu.Root>
        </div>} />
        : selectedTimer ? <>
          <PanelHeader title={firstLine(selectedTimer.prompt)}><div className="management-actions">
            <Button size="sm" variant="outline" onClick={() => onOpenSession(selectedTimer.sessionId)}>Open chat</Button>
            <Button size="sm" variant="ghost" onClick={() => { timerRemoval.reset(); setRemovingTimer(selectedTimer) }}><Trash2 />Remove</Button></div></PanelHeader>
          <dl className="automation-facts">
            <div><dt>Schedule</dt><dd>{timerSchedule(selectedTimer)}</dd></div>
            <div><dt>Next run</dt><dd>{timerNext(selectedTimer)}</dd></div>
            <div><dt>Runs in</dt><dd><BotAvatar bot={timerBot(selectedTimer) ?? automationAgent({ botId: null } as Automation, bots)} />{timerName(selectedTimer)}’s chat</dd></div>
          </dl>
          <section className="automation-block"><h2>Prompt</h2><div className="automation-prompt">{selectedTimer.prompt}</div></section>
        </>
        : automations.isPending ? <p className="management-muted loading-hint" role="status">Loading automation…</p>
        : !automations.error && <EmptyState icon={CalendarClock} title="Automation not found" description="It may have been removed." />}
    </div> : <div className="panel-content">
      <PanelHeader title="Automations">
        {items.length + timers.length > 0 && <SearchField placeholder="Search automations" value={route.q} onChange={q => navigate({ ...route, q }, { replace: true })} />}
        {create}
      </PanelHeader>
      {loadError}
      {automations.isPending ? <p className="management-muted loading-hint" role="status">Loading automations…</p>
        : !items.length && !timers.length ? !automations.error && <EmptyState icon={CalendarClock} title="No automations yet"
          description="Give Moyai or a bot a prompt and a time, and it runs without you." />
        : !rows.length && !timerRows.length ? <p className="management-muted" role="status">No matching automations.</p>
        : <div>
          <div className="automation-columns automation-list-head" aria-hidden><span>Automation</span><span>Schedule</span><span>Last run</span></div>
          <ul className="automation-list" aria-label="Automations">{rows.map(item => {
            const agent = automationAgent(item, bots)
            const next = nextLabel(item)
            return <li key={item.id}><button className="automation-columns" data-paused={!item.enabled || undefined} onClick={() => navigate({ ...route, automationId: item.id })}>
              <span className="automation-title"><BotAvatar bot={agent} /><span><b>{item.name}<MutedBell kind="automation" id={item.id} /></b><small>{agent.name}</small></span></span>
              <span className="automation-when">{fullSchedule(item)}{next && <small>{item.enabled && !botPaused(item) ? `Next ${next.replace(/^To/, "to")}` : next}</small>}</span>
              <span className="automation-last"><LastRun auto={item} sessions={sessions} /></span>
            </button></li>
          })}{timerRows.map(wake => <li key={wake.id}><button className="automation-columns" onClick={() => navigate({ ...route, automationId: wake.id })}>
              <span className="automation-title"><BotAvatar bot={timerBot(wake) ?? automationAgent({ botId: null } as Automation, bots)} /><span><b>{firstLine(wake.prompt)}</b><small>{timerName(wake)}</small></span></span>
              <span className="automation-when">{timerSchedule(wake)}<small>{timerBot(wake)?.schedulePaused ? "Paused" : `Next ${timerNext(wake).replace(/^To/, "to")}`}</small></span>
              <span className="automation-last">Runs in chat</span>
            </button></li>)}</ul>
        </div>}
    </div>}
    {editor && <AutomationEditor bots={bots} harnesses={harnesses} models={models} defaults={defaults} editing={editor.item} onClose={() => setEditor(undefined)} onSaved={(saved, credential) => {
      if (credential) setCredentials(credential)
      applyWrite(saved.id, list => list.some(item => item.id === saved.id) ? list.map(item => item.id === saved.id ? saved : item) : [saved, ...list])
      setNotice(`${saved.name} ${editor.item ? "updated" : "created"}.`)
      setEditor(undefined)
      if (!editor.item) navigate({ ...route, automationId: saved.id })
    }} />}
    {credentials && <WebhookCredentials {...credentials} onClose={() => setCredentials(undefined)} />}
    {removing && <ManagementDialog open title="Remove automation?" onOpenChange={open => { if (!open && !removal.isPending) setRemoving(undefined) }}
      footer={<><Button variant="ghost" disabled={removal.isPending} onClick={() => setRemoving(undefined)}>Cancel</Button>
        <Button variant="destructive" disabled={removal.isPending} onClick={() => removal.mutate(removing)}>{removal.isPending ? "Removing…" : "Remove automation"}</Button></>}>
      <p>“{removing.name}” will stop running. Past runs stay in your sessions.</p>
      {removal.error && <ErrorNotice>{errorMessage(removal.error)}</ErrorNotice>}
    </ManagementDialog>}
    {removingTimer && <ManagementDialog open title="Remove schedule?" onOpenChange={open => { if (!open && !timerRemoval.isPending) setRemovingTimer(undefined) }}
      footer={<><Button variant="ghost" disabled={timerRemoval.isPending} onClick={() => setRemovingTimer(undefined)}>Cancel</Button>
        <Button variant="destructive" disabled={timerRemoval.isPending} onClick={() => timerRemoval.mutate(removingTimer)}>{timerRemoval.isPending ? "Removing…" : "Remove schedule"}</Button></>}>
      <p>{timerName(removingTimer)} will stop doing this on its own. The chat stays.</p>
      {timerRemoval.error && <ErrorNotice>{errorMessage(timerRemoval.error)}</ErrorNotice>}
    </ManagementDialog>}
    {notice && <div className="action-toast" role="status"><Check size={16} />{notice}</div>}
  </div>
}

function Detail({ item, agent, avatar, harness, ownerName, next, sessions, actions, error, onOpenSession }: {
  item: Automation; agent: string; avatar: React.ReactNode; harness: string; ownerName?: string; next: string; sessions: Session[]
  actions: React.ReactNode; error: string; onOpenSession: (id: string) => void
}) {
  const [all, setAll] = React.useState(false)
  const runs = sessions.filter(session => session.automationId === item.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  const outcomes = useQuery({
    queryKey: ["automation-runs", item.id], enabled: runs.length > 0,
    queryFn: ({ signal }) => api.automationRuns(item.id, signal), refetchInterval: 30_000,
  })
  const statuses = outcomes.data?.statuses
  // Read the outcomes again as soon as a run starts or ends. A failed read keeps the ones already shown.
  const version = runs.map(session => `${session.id}:${session.status}`).join()
  const readVersion = React.useRef(version)
  const { refetch } = outcomes
  React.useEffect(() => {
    if (readVersion.current === version) return
    readVersion.current = version
    if (version) void refetch()
  }, [version, refetch])
  const problem = error || item.lastStartError || (item.lastRunStatus === "failed" || item.lastRunStatus === "auth_required" ? item.lastRunError : "")
  return <>
    <PanelHeader title={<>{item.name}<MutedBell kind="automation" id={item.id} size={18} /></>}>{actions}</PanelHeader>
    {problem && <ErrorNotice>{problem}</ErrorNotice>}
    <dl className="automation-facts">
      <div><dt>Schedule</dt><dd>{fullSchedule(item)}</dd></div>
      <div><dt>Next run</dt><dd>{next}</dd></div>
      {ownerName && <div><dt>Created by</dt><dd>{ownerName}</dd></div>}
      <div><dt>Runs with</dt><dd>{avatar}{agent}</dd></div>
      {!item.botId && <div><dt>Harness</dt><dd>{harness}</dd></div>}
      {!item.botId && <div><dt>Model</dt><dd>{item.modelId ?? "Workspace default"}</dd></div>}
    </dl>
    <section className="automation-block"><h2>Prompt</h2><div className="automation-prompt">{item.prompt}</div></section>
    {item.conditionScript && <section className="automation-block"><h2>Only runs when this passes</h2><pre className="automation-prompt">{item.conditionScript}</pre></section>}
    <section className="automation-block"><h2>Runs{runs.length > 0 && <span>{runs.length}</span>}</h2>
      {!runs.length ? <p className="management-muted">No runs yet.</p> : <ul className="automation-runs">{(all ? runs : runs.slice(0, runsShown)).map(session => {
        const state = runState(session, statuses?.[session.id], item)
        return <li key={session.id}><button onClick={() => onOpenSession(session.id)}>
          <span className="run-state" data-state={state}><RunIcon state={state} /><span className="run-word">{runStateLabel[state]}</span></span>
          <span className="automation-run-title">{session.title}</span><time dateTime={session.createdAt}>{relativeTime(session.createdAt)}</time><ChevronRight size={14} aria-hidden />
        </button></li>
      })}</ul>}
      {runs.length > runsShown && <Button variant="ghost" size="sm" onClick={() => setAll(value => !value)}>{all ? "Show fewer" : `Show all ${runs.length}`}</Button>}
    </section>
  </>
}

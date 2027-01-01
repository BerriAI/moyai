import React from "react"
import { managesAutomation, type Automation, type BotReach, type HarnessEntry, type LiveSessionWake, type Session, type SharingGroups } from "@moyai/shared"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  ArrowLeft, CalendarClock, Check, ChevronRight, CircleAlert, CircleCheck, CircleMinus, Loader2, MoreHorizontal, Pause, Pencil, Play, Plus, Trash2, UserRoundCheck, Users,
} from "lucide-react"
import { DropdownMenu } from "radix-ui"
import { MenuTrigger } from "./MenuTrigger"
import { PageBehind } from "./PageBehind"
import { Button } from "@/components/ui/button"
import type { AutomationRoute } from "../appRoute"
import { api, type ModelItem, type SessionDefaults } from "../v2-api"
import { AutomationEditor, WebhookCredentials, type WebhookCredential } from "./AutomationEditor"
import { automationAgent, automationScheduleLabel, lastRun, localZone, relativeTime, runState, runStateLabel, scheduleZone, type RunState } from "./automationState"
import { BotAvatar } from "./BotAvatar"
import { BotReachNote } from "./BotReachNote"
import { EmptyState, ErrorNotice, errorMessage, ManagementDialog, PanelHeader, SearchField } from "./ManagementUI"
import { MuteAction, MutedBell } from "./Notifications"
import { organizationName, sameAudience, ShareAudience, teamNames, useSharingGroups, type Audience } from "./ShareAudience"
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
function LastRun({ auto, sessions, zone }: { auto: Automation; sessions: Session[]; zone?: string }) {
  const run = lastRun(auto, sessions)
  if (!run) return <>Never run</>
  return <span className="run-state" data-state={run.state}><RunIcon state={run.state} />
    <span className={run.state === "finished" ? "sr-only" : "run-word"}>{runStateLabel[run.state]}</span>
    <span className="run-time">{relativeTime(run.at, undefined, zone)}</span></span>
}

const fullSchedule = (auto: Automation, zone?: string) => [automationScheduleLabel(auto), scheduleZone(auto, zone)].filter(Boolean).join(" ")

const timerSchedule = (wake: LiveSessionWake, zone?: string) => fullSchedule({ triggerType: "cron", webhookProvider: null, cronExpression: wake.cron ?? null, timezone: wake.timezone ?? "UTC" } as Automation, zone)
const firstLine = (text: string) => {
  const line = text.trim().split("\n")[0]
  return line.length > 80 ? `${line.slice(0, 79).trimEnd()}…` : line
}

/** Every automation the signed-in person owns or is shared with, whether Moyai or a bot runs it. */
export function AutomationsPage({ route, navigate, sessions, harnesses, models, defaults, accountId, ownerName, onOpenSession, onRunStarted }: {
  route: AutomationRoute
  navigate: (route: AutomationRoute, options?: { replace?: boolean }) => void
  sessions: Session[]
  harnesses: HarnessEntry[]
  models: ModelItem[]
  defaults?: SessionDefaults
  accountId?: string
  ownerName?: string
  onOpenSession: (id: string) => void
  onRunStarted: () => void
}) {
  const queryClient = useQueryClient()
  // Read once for the page: every row shows times in it.
  const zone = localZone()
  const when = (date: string) => relativeTime(date, undefined, zone)
  const groups = useSharingGroups().data
  // Runs start on their own, so the open page checks for them.
  const automations = useQuery({ queryKey: automationsKey, queryFn: ({ signal }) => api.listAutomations(signal), refetchInterval: 30_000 })
  const botList = useQuery({ queryKey: ["automation-bots"], queryFn: () => api.listBots("mine") })
  const bots = botList.data?.bots ?? (botList.isError ? [] : undefined)
  const [editor, setEditor] = React.useState<{ item?: Automation }>()
  const [removing, setRemoving] = React.useState<Automation>()
  const [sharing, setSharing] = React.useState<Automation>()
  const [takingOver, setTakingOver] = React.useState<Automation>()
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
  const mine = (item: Automation) => !accountId || item.ownerId === accountId
  const manages = (item: Automation) => !accountId || managesAutomation(item, accountId)
  /** Whose access runs use, when that is someone else. */
  const actingName = (item: Automation) => mine(item) ? undefined : automations.data?.people?.[item.ownerId] ?? "someone else"
  const reachOf = (item: Automation) => item.botId ? automations.data?.botReach?.[item.botId] : undefined
  /** Who last changed what it does, when that is not the person it runs as. */
  const editorName = (item: Automation) => !item.editedBy ? undefined : item.editedBy === accountId ? "You" : automations.data?.people?.[item.editedBy] ?? "Someone else"
  // Only the signed-in person's own bots are listed here.
  const agentOf = (item: Automation) => {
    const agent = automationAgent(item, bots)
    return item.botId && !mine(item) ? { ...agent, name: `${actingName(item)}’s bot` } : agent
  }
  const selected = route.automationId ? items.find(item => item.id === route.automationId) : undefined
  const selectedTimer = route.automationId ? timers.find(wake => wake.id === route.automationId) : undefined
  const openList = (options?: { replace?: boolean }) => navigate({ ...route, automationId: null }, options)
  // Pausing a bot’s schedule holds back its recurring runs. Events still start the rest.
  const botPaused = (item: Automation) => item.triggerType === "cron" && bots?.find(bot => bot.id === item.botId)?.schedulePaused === true
  const timerNext = (wake: LiveSessionWake & { dueAt: string }) => timerBot(wake)?.schedulePaused ? "Paused" : when(wake.dueAt)
  const nextLabel = (item: Automation) => !item.enabled ? "Paused" : botPaused(item) ? "Bot’s schedule is paused" : nextRuns[item.id] ? when(nextRuns[item.id]!) : ""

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
        const { ok } = await api.runAutomation(item.id)
        // The server does not say which limit held it back.
        if (!ok) throw new Error("Not started. A previous run is still active or the bot is at its task limit. Try again when one finishes.")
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
  const takeOver = useMutation({
    mutationFn: (item: Automation) => api.updateAutomation(item.id, { takeOver: true, expectedUpdatedAt: item.updatedAt }),
    onSuccess: ({ automation, webhookUrl }) => {
      setTakingOver(undefined)
      if (automation.webhookToken && webhookUrl) setCredentials({ name: automation.name, url: webhookUrl, token: automation.webhookToken })
      applyWrite(automation.id, list => list.map(value => value.id === automation.id ? { ...automation, webhookToken: null } : value))
      setNotice(`${automation.name} now uses your access.`)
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
  const rows = term ? items.filter(item => [item.name, item.prompt, agentOf(item).name].some(text => text.toLowerCase().includes(term))) : items
  const timerName = (wake: LiveSessionWake) => timerBot(wake)?.name ?? wake.sessionTitle
  const timerRows = term ? timers.filter(wake => [timerName(wake), wake.prompt].some(text => text.toLowerCase().includes(term))) : timers
  const create = <Button onClick={() => setEditor({})}><Plus />New automation</Button>
  const loadError = automations.error && <ErrorNotice>{errorMessage(automations.error)}
    <Button variant="ghost" onClick={() => void automations.refetch()}>Retry</Button></ErrorNotice>

  return <div className="management-panel automations-page">
    {route.automationId ? <div className="panel-content automation-detail">
      <Button className="automation-back" variant="ghost" size="sm" onClick={() => openList()}><ArrowLeft />Automations</Button>
      {loadError}
      {selected ? <Detail key={selected.id} item={selected} agent={agentOf(selected).name} avatar={<BotAvatar bot={agentOf(selected)} />}
        groups={groups} actingName={actingName(selected)} editorName={editorName(selected)}
        harness={harnesses.find(harness => harness.id === selected.harnessId)?.name ?? selected.harnessId}
        ownerName={ownerName} next={nextOf(selected)} zone={zone} sessions={sessions} onOpenSession={onOpenSession}
        error={action.error ? errorMessage(action.error) : ""}
        actions={<div className="management-actions">
          <Button size="sm" variant="outline" disabled={action.isPending} onClick={() => action.mutate({ item: selected, kind: "run" })}>
            {action.isPending && action.variables.kind === "run" ? <Loader2 className="spinning" /> : <Play />}Run now</Button>
          <Button size="sm" variant="ghost" disabled={action.isPending} onClick={() => action.mutate({ item: selected, kind: "toggle" })}>
            {selected.enabled ? <Pause /> : <Play />}{selected.enabled ? "Pause" : "Resume"}</Button>
          <DropdownMenu.Root>
            <MenuTrigger asChild><Button size="icon-sm" variant="ghost" aria-label="More actions"><MoreHorizontal /></Button></MenuTrigger>
            <DropdownMenu.Portal><DropdownMenu.Content className="menu" align="end" sideOffset={4}>
              <DropdownMenu.Item onSelect={() => setEditor({ item: selected })}><Pencil size={16} />Edit</DropdownMenu.Item>
              {manages(selected) && <DropdownMenu.Item onSelect={() => setSharing(selected)}><Users size={16} />Share</DropdownMenu.Item>}
              {!mine(selected) && !selected.botId && <DropdownMenu.Item onSelect={() => { takeOver.reset(); setTakingOver(selected) }}><UserRoundCheck size={16} />Run with my access</DropdownMenu.Item>}
              <MuteAction kind="automation" id={selected.id} size={16} />
              {manages(selected) && <DropdownMenu.Item data-danger onSelect={() => { removal.reset(); setRemoving(selected) }}><Trash2 size={16} />Remove</DropdownMenu.Item>}
              <PageBehind scrim />
            </DropdownMenu.Content></DropdownMenu.Portal>
          </DropdownMenu.Root>
        </div>} />
        : selectedTimer ? <>
          <PanelHeader title={firstLine(selectedTimer.prompt)}><div className="management-actions">
            <Button size="sm" variant="outline" onClick={() => onOpenSession(selectedTimer.sessionId)}>Open chat</Button>
            <Button size="sm" variant="ghost" onClick={() => { timerRemoval.reset(); setRemovingTimer(selectedTimer) }}><Trash2 />Remove</Button></div></PanelHeader>
          <dl className="automation-facts">
            <div><dt>Schedule</dt><dd>{timerSchedule(selectedTimer, zone)}</dd></div>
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
            const agent = agentOf(item)
            const next = nextLabel(item)
            return <li key={item.id}><button className="automation-columns" data-paused={!item.enabled || undefined} onClick={() => navigate({ ...route, automationId: item.id })}>
              <span className="automation-title"><BotAvatar bot={agent} /><span><b>{item.name}<MutedBell kind="automation" id={item.id} /></b><small>{agent.name}{item.visibility !== "private" && ` · Shared with ${sharedWith(item, groups)}`}</small></span></span>
              <span className="automation-when">{fullSchedule(item, zone)}{next && <small>{item.enabled && !botPaused(item) ? `Next ${next.replace(/^To/, "to")}` : next}</small>}</span>
              <span className="automation-last"><LastRun auto={item} sessions={sessions} zone={zone} /></span>
            </button></li>
          })}{timerRows.map(wake => <li key={wake.id}><button className="automation-columns" onClick={() => navigate({ ...route, automationId: wake.id })}>
              <span className="automation-title"><BotAvatar bot={timerBot(wake) ?? automationAgent({ botId: null } as Automation, bots)} /><span><b>{firstLine(wake.prompt)}</b><small>{timerName(wake)}</small></span></span>
              <span className="automation-when">{timerSchedule(wake, zone)}<small>{timerBot(wake)?.schedulePaused ? "Paused" : `Next ${timerNext(wake).replace(/^To/, "to")}`}</small></span>
              <span className="automation-last">Runs in chat</span>
            </button></li>)}</ul>
        </div>}
    </div>}
    {editor && <AutomationEditor bots={bots} harnesses={harnesses} models={models} defaults={defaults} editing={editor.item} actingName={editor.item && actingName(editor.item)} editorName={editor.item && editorName(editor.item)} reach={editor.item && reachOf(editor.item)} onClose={() => setEditor(undefined)} onSaved={(saved, credential) => {
      if (credential) setCredentials(credential)
      applyWrite(saved.id, list => list.some(item => item.id === saved.id) ? list.map(item => item.id === saved.id ? saved : item) : [saved, ...list])
      setNotice(`${saved.name} ${editor.item ? "updated" : "created"}.`)
      setEditor(undefined)
      if (!editor.item) navigate({ ...route, automationId: saved.id })
    }} />}
    {credentials && <WebhookCredentials {...credentials} onClose={() => setCredentials(undefined)} />}
    {sharing && <ShareDialog item={sharing} mine={mine(sharing)} reach={reachOf(sharing)} owner={actingName(sharing)} onClose={() => setSharing(undefined)} onSaved={saved => {
      setSharing(undefined)
      applyWrite(saved.id, list => list.map(item => item.id === saved.id ? saved : item))
      setNotice(saved.visibility === "private" ? `${saved.name} is no longer shared.` : `${saved.name} is shared.`)
    }} />}
    {takingOver && <ManagementDialog open title="Run with your access?" onOpenChange={open => { if (!open && !takeOver.isPending) setTakingOver(undefined) }}
      footer={<><Button variant="ghost" disabled={takeOver.isPending} onClick={() => setTakingOver(undefined)}>Cancel</Button>
        <Button disabled={takeOver.isPending} onClick={() => takeOver.mutate(takingOver)}>{takeOver.isPending ? "Saving…" : "Use my access"}</Button></>}>
      <p>Read the prompt and any condition script first. Later runs of “{takingOver.name}” will use your connectors, secrets, GitHub and Slack instead of {actingName(takingOver)}’s. A run in progress loses its access.
        {takingOver.webhookProvider === "webhook" && " Its webhook token is replaced, so senders need the new one."}</p>
      {takeOver.error && <ErrorNotice>{errorMessage(takeOver.error)}</ErrorNotice>}
    </ManagementDialog>}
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

const audienceHelp: Record<Audience["kind"], string> = {
  me: "Nobody else can see or change it",
  people: "People you add can see, edit, pause and run it",
  teams: "People in these teams can see, edit, pause and run it",
  organization: "Anyone in this organization can see, edit, pause and run it",
  "my-team": "Your team can see, edit, pause and run it",
  everyone: "Everyone can see, edit, pause and run it",
}

function audienceOf(item: Automation): Audience {
  return item.visibility === "team" ? { kind: "teams", teamIds: item.teamIds }
    : item.visibility === "organization" && item.organizationId ? { kind: "organization", id: item.organizationId } : { kind: "me" }
}

function sharedWith(item: Automation, groups?: SharingGroups) {
  const audience = audienceOf(item)
  return audience.kind === "teams" ? teamNames(audience.teamIds, groups) : audience.kind === "organization" ? organizationName(audience.id, groups) : "Not shared"
}

function ShareDialog({ item, mine, reach, owner, onClose, onSaved }: {
  item: Automation; mine: boolean; reach?: BotReach; owner?: string; onClose: () => void; onSaved: (saved: Automation) => void
}) {
  const [audience, setAudience] = React.useState(() => audienceOf(item))
  const save = useMutation({
    mutationFn: () => api.updateAutomation(item.id, audience.kind === "teams" ? { visibility: "team", teamIds: [...audience.teamIds] }
      : audience.kind === "organization" ? { visibility: "organization", organizationId: audience.id } : { visibility: "private" }),
    onSuccess: ({ automation }) => onSaved({ ...automation, webhookToken: null }),
  })
  // The person who shared it keeps control when they stop sharing, until they leave its groups or the person it runs as ends that here.
  const sharerStays = mine && item.visibility === "private" && !!item.sharedBy && item.sharedBy !== item.ownerId && audience.kind === "me"
  const unready = !sharerStays && sameAudience(audience, audienceOf(item)) || (audience.kind === "teams" && !audience.teamIds.length)
  return <ManagementDialog open title={`Share ${item.name}`} onOpenChange={open => { if (!open && !save.isPending) onClose() }}
    footer={<><Button variant="ghost" disabled={save.isPending} onClick={onClose}>Cancel</Button>
      <Button disabled={save.isPending || unready} onClick={() => save.mutate()}>{save.isPending ? "Saving…" : "Save"}</Button></>}>
    <ShareAudience value={audience} disabled={save.isPending} onChange={setAudience} meLabel={mine && !sharerStays ? undefined : "Not shared"}
      help={sharerStays ? { ...audienceHelp, me: "The person who shared it can still see and change it while they’re in a team or organization it was shared with. Save to make it only yours" } : mine ? audienceHelp : { ...audienceHelp, me: "Only you and the person it runs as can see or change it" }} />
    {audience.kind !== "me" && (item.botId ? <BotReachNote reach={reach} owner={owner} /> : <p className="management-muted share-explainer">{`Runs use ${mine ? "your" : "the same person’s"} access until someone else changes the prompt or setup. After that, they use that person’s access.`}</p>)}
    {save.error && <ErrorNotice>{errorMessage(save.error)}</ErrorNotice>}
  </ManagementDialog>
}

function Detail({ item, groups, actingName, editorName, agent, avatar, harness, ownerName, next, zone, sessions, actions, error, onOpenSession }: {
  item: Automation; groups?: SharingGroups; actingName?: string; editorName?: string; agent: string; avatar: React.ReactNode; harness: string; ownerName?: string; next: string; zone?: string; sessions: Session[]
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
      <div><dt>Schedule</dt><dd>{fullSchedule(item, zone)}</dd></div>
      <div><dt>Next run</dt><dd>{next}</dd></div>
      {item.visibility === "private" && !actingName ? ownerName && <div><dt>Created by</dt><dd>{ownerName}</dd></div> : <>
        <div><dt>Shared with</dt><dd>{item.visibility === "private" ? "Nobody" : sharedWith(item, groups)}</dd></div>
        <div><dt>Runs use</dt><dd>{actingName ? `${actingName}’s access` : "Your access"}</dd></div>
      </>}
      {editorName && <div><dt>Last changed by</dt><dd>{editorName}</dd></div>}
      <div><dt>Runs with</dt><dd>{avatar}{agent}</dd></div>
      {!item.botId && <div><dt>Harness</dt><dd>{harness}</dd></div>}
      {!item.botId && <div><dt>Model</dt><dd>{item.modelId ?? "Workspace default"}</dd></div>}
    </dl>
    <section className="automation-block"><h2>Prompt</h2><div className="automation-prompt">{item.prompt}</div></section>
    {item.conditionScript && <section className="automation-block"><h2>Only runs when this passes</h2><pre className="automation-prompt">{item.conditionScript}</pre></section>}
    <section className="automation-block"><h2>Runs{runs.length > 0 && <span>{runs.length}</span>}</h2>
      {!runs.length ? <p className="management-muted">{actingName ? `Runs are in ${actingName}’s sessions.` : "No runs yet."}</p> : <ul className="automation-runs">{(all ? runs : runs.slice(0, runsShown)).map(session => {
        const state = runState(session, statuses?.[session.id], item)
        return <li key={session.id}><button onClick={() => onOpenSession(session.id)}>
          <span className="run-state" data-state={state}><RunIcon state={state} /><span className="run-word">{runStateLabel[state]}</span></span>
          <span className="automation-run-title">{session.title}</span><time dateTime={session.createdAt}>{relativeTime(session.createdAt, undefined, zone)}</time><ChevronRight size={14} aria-hidden />
        </button></li>
      })}</ul>}
      {runs.length > runsShown && <Button variant="ghost" size="sm" onClick={() => setAll(value => !value)}>{all ? "Show fewer" : `Show all ${runs.length}`}</Button>}
    </section>
  </>
}

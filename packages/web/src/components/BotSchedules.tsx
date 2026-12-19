import React from "react"
import type { Automation, Bot, Session } from "@moyai/shared"
import { CalendarClock, Check, Loader2, Pause, Pencil, Play, Plus, Search, Slack, Webhook } from "lucide-react"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { EmptyState, ErrorNotice, Field, ManagementDialog, PanelHeader, SearchField, errorMessage } from "./ManagementUI"
import { SearchSelect } from "./SearchSelect"
import type { AutomationFilter } from "../appRoute"
import "./automations.css"

type AutomationList = Awaited<ReturnType<typeof api.listAutomations>>
const automationsKey = ["automations"] as const

type Trigger = "schedule" | "slack" | "webhook"
type Frequency = "daily" | "weekdays" | "weekly" | "custom"
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]
const STARTERS = [
  { name: "Daily project update", frequency: "weekdays" as Frequency, prompt: "Review recent work in the project. Summarize completed changes, open pull requests, blockers, and the most useful next steps. Include links to the source material." },
  { name: "Weekly code health", frequency: "weekly" as Frequency, prompt: "Review the project for outdated dependencies, flaky tests, and small maintenance opportunities. Prioritize a short list of actionable findings and explain the evidence for each." },
  { name: "CI check-in", frequency: "daily" as Frequency, prompt: "Review the latest CI results for the project. Investigate any failures, identify likely causes, and report concrete next steps with links to failing checks." },
]

function timeLabel(hour: string, minute: string) {
  const h = Number(hour)
  return `${h % 12 || 12}:${minute.padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`
}
export function automationScheduleLabel(auto: Automation) {
  if (auto.triggerType === "webhook") return auto.webhookProvider === "slack" ? "When mentioned in Slack" : "When a webhook arrives"
  const parts = auto.cronExpression?.trim().split(/\s+/) ?? []
  const [minute, hour, day, month, weekday] = parts
  if (parts.length === 5 && /^\d+$/.test(minute) && /^\d+$/.test(hour) && day === "*" && month === "*") {
    const time = timeLabel(hour, minute)
    if (weekday === "*") return `Every day at ${time}`
    if (weekday === "1-5") return `Weekdays at ${time}`
    if (/^[0-7]$/.test(weekday)) return `Every ${DAYS[Number(weekday) % 7]} at ${time}`
  }
  return `Custom schedule · ${auto.cronExpression ?? "Not set"}`
}
function dateLabel(date: string) {
  const value = new Date(date)
  return Number.isNaN(value.getTime()) ? "Unavailable" : value.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" })
}
function initialSchedule(auto?: Automation) {
  const parts = auto?.cronExpression?.trim().split(/\s+/) ?? []
  const [minute, hour, day, month, weekday] = parts
  if (parts.length === 5 && /^\d+$/.test(minute) && /^\d+$/.test(hour) && day === "*" && month === "*") {
    const frequency: Frequency = weekday === "*" ? "daily" : weekday === "1-5" ? "weekdays" : /^[0-7]$/.test(weekday) ? "weekly" : "custom"
    return { frequency, time: `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`, day: String(Number(weekday) % 7 || 0) }
  }
  return { frequency: auto ? "custom" as Frequency : "weekdays" as Frequency, time: "09:00", day: "1" }
}

const accountBrief = { name: "Weekly account brief", frequency: "weekly" as const, prompt: "Prepare a brief for my upcoming customer conversations. Summarize recent updates, open questions, commitments, and next steps. Link to the sources and call out missing context." }

export function BotSchedules({
  search: routeSearch, filter: routeFilter, onSearchChange, onFilterChange, onClearFilters, onOpenSession, initialTrigger, onInitialTriggerConsumed, onNavigateIntegrations, scopedBot, sessions = [],
}: {
  search?: string
  filter?: AutomationFilter
  onSearchChange?: (search: string) => void
  onFilterChange?: (filter: AutomationFilter) => void
  onClearFilters?: () => void
  onOpenSession: (id: string) => void
  initialTrigger?: "slack" | "webhook"
  onInitialTriggerConsumed?: () => void
  onNavigateIntegrations?: () => void
  scopedBot?: Bot
  sessions?: Session[]
}) {
  const [localSearch, setLocalSearch] = React.useState("")
  const [localFilter, setLocalFilter] = React.useState<AutomationFilter>("all")
  const search = routeSearch ?? localSearch
  const filter = routeFilter ?? localFilter
  const setSearch = onSearchChange ?? setLocalSearch
  const setFilter = onFilterChange ?? setLocalFilter
  const clearFilters = onClearFilters ?? (() => { setLocalSearch(""); setLocalFilter("all") })
  const queryClient = useQueryClient()
  const automations = useQuery({ queryKey: automationsKey, queryFn: () => api.listAutomations() })
  const [bots, setBots] = React.useState<Bot[]>([])
  const [notice, setNotice] = React.useState("")
  const [open, setOpen] = React.useState(false)
  const [editing, setEditing] = React.useState<Automation | undefined>()
  const [name, setName] = React.useState("")
  const [prompt, setPrompt] = React.useState("")
  const [botId, setBotId] = React.useState("")
  const [trigger, setTrigger] = React.useState<Trigger>("schedule")
  const [frequency, setFrequency] = React.useState<Frequency>("weekdays")
  const [time, setTime] = React.useState("09:00")
  const [day, setDay] = React.useState("1")
  const [cron, setCron] = React.useState("0 9 * * 1-5")
  const [formError, setFormError] = React.useState("")
  const [removing, setRemoving] = React.useState<Automation>()
  const [history, setHistory] = React.useState<Automation>()
  const [botsError, setBotsError] = React.useState("")
  const errorRef = React.useRef<HTMLDivElement>(null)
  const formId = React.useId()

  React.useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(""), 3500)
    return () => clearTimeout(timer)
  }, [notice])

  const load = React.useCallback(
    () => queryClient.invalidateQueries({ queryKey: automationsKey }), [queryClient])
  const loading = !automations.data
  const items = React.useMemo(
    () => (automations.data?.automations ?? []).filter(item => !scopedBot || item.botId === scopedBot.id && item.triggerType === "cron"),
    [automations.data, scopedBot?.id],
  )
  const setItems = React.useCallback((mutate: (previous: Automation[]) => Automation[]) =>
    queryClient.setQueryData<AutomationList>(automationsKey, previous =>
      previous && { ...previous, automations: mutate(previous.automations) }), [queryClient])
  const timezone = automations.data?.schedulerTimezone ?? ""
  const nextRuns = automations.data?.nextRuns ?? {}

  const toggleMutation = useMutation({
    mutationFn: (item: Automation) => api.updateAutomation(item.id, { enabled: !item.enabled }),
    onMutate: () => setNotice(""),
    onSuccess: ({ automation }, item) => {
      setItems(previous => previous.map(value => value.id === item.id ? automation : value))
      setNotice(`${item.name} ${automation.enabled ? "resumed" : "paused"}.`)
      void load()
    },
  })
  const runMutation = useMutation({
    mutationFn: async (item: Automation) => {
      const { sessionId } = await api.runAutomation(item.id)
      if (!sessionId) throw new Error("Task limit reached. Try again when a session finishes.")
      return sessionId
    },
    onMutate: () => setNotice(""),
    onSuccess: id => onOpenSession(id),
  })
  const busy = toggleMutation.isPending ? { id: toggleMutation.variables.id, action: "toggle" as const }
    : runMutation.isPending ? { id: runMutation.variables.id, action: "run" as const } : undefined
  const actionError = toggleMutation.error ?? runMutation.error ?? automations.error
  const error = actionError ? errorMessage(actionError) : ""
  const saveMutation = useMutation({
    mutationFn: (body: Partial<Automation>) =>
      editing ? api.updateAutomation(editing.id, body) : api.createAutomation(body),
    onSuccess: result => {
      setItems(previous => editing ? previous.map(item => item.id === result.automation.id ? result.automation : item) : [result.automation, ...previous])
      setOpen(false)
      setNotice(`${result.automation.name} ${editing ? "updated" : "created"}.`)
      clearFilters()
      void load()
    },
  })
  const saving = saveMutation.isPending
  const resetSave = saveMutation.reset
  const formIssue = formError || (saveMutation.error ? errorMessage(saveMutation.error) : "")
  const removeMutation = useMutation({
    mutationFn: (item: Automation) => api.deleteAutomation(item.id),
    onSuccess: (_result, item) => {
      setItems(previous => previous.filter(value => value.id !== item.id))
      setRemoving(undefined)
    },
  })
  const removeBusy = removeMutation.isPending
  const removeError = removeMutation.error ? errorMessage(removeMutation.error) : ""
  React.useEffect(() => {
    if (!scopedBot) void api.listBots("mine").then(({ bots }) => setBots(bots)).catch(() => setBotsError("Bots could not be loaded. You can still use the default harness."))
  }, [scopedBot?.id])
  React.useEffect(() => { if (formIssue) errorRef.current?.scrollIntoView({ block: "nearest" }) }, [formIssue])

  const openEditor = React.useCallback((auto?: Automation, preset?: "slack" | "webhook") => {
    resetSave()
    const schedule = initialSchedule(auto)
    setEditing(auto)
    setName(auto?.name ?? "")
    setPrompt(auto?.prompt ?? "")
    setBotId(auto?.botId ?? "")
    setTrigger(preset ?? (auto?.triggerType === "webhook" ? auto.webhookProvider === "slack" ? "slack" : "webhook" : "schedule"))
    setFrequency(schedule.frequency)
    setTime(schedule.time)
    setDay(schedule.day)
    setCron(auto?.cronExpression ?? "0 9 * * 1-5")
    setFormError("")
    setNotice("")
    setOpen(true)
  }, [resetSave])
  React.useEffect(() => {
    if (initialTrigger) { openEditor(undefined, initialTrigger); onInitialTriggerConsumed?.() }
  }, [initialTrigger, onInitialTriggerConsumed, openEditor])

  const scheduleExpression = React.useMemo(() => {
    if (frequency === "custom") return cron.trim()
    const [hour, minute] = time.split(":").map(Number)
    return `${minute} ${hour} * * ${frequency === "weekdays" ? "1-5" : frequency === "weekly" ? day : "*"}`
  }, [frequency, cron, time, day])
  const schedulePreview = trigger === "schedule" && (frequency === "custom" ? !cron.trim() : !time)
    ? frequency === "custom" ? "Enter a cron expression" : "Choose a time for this schedule"
    : automationScheduleLabel({ triggerType: trigger === "schedule" ? "cron" : "webhook", webhookProvider: trigger === "schedule" ? null : trigger, cronExpression: scheduleExpression } as Automation)
  const scheduleTimezone = editing?.triggerType === "cron" ? editing.timezone : Intl.DateTimeFormat().resolvedOptions().timeZone
  const shown = items.filter((item) => (filter === "all" || item.enabled === (filter === "active")) && `${item.name} ${item.prompt}`.toLowerCase().includes(search.toLowerCase().trim()))
  const activeCount = items.filter((item) => item.enabled).length

  function save(event: React.FormEvent) {
    event.preventDefault()
    if (saving) return
    if (!name.trim() || !prompt.trim()) { setFormError("Add a name and instructions for this automation."); return }
    if (trigger === "schedule" && (frequency !== "custom" && !/^\d{2}:\d{2}$/.test(time) || frequency === "custom" && !cron.trim())) {
      setFormError("Choose a time or enter a custom cron expression."); return
    }
    setFormError("")
    saveMutation.mutate({
      name: name.trim(), prompt: prompt.trim(), botId: scopedBot?.id ?? (botId || null),
      triggerType: trigger === "schedule" ? "cron" : "webhook",
      cronExpression: trigger === "schedule" ? scheduleExpression : null,
      timezone: trigger === "schedule" ? scheduleTimezone : undefined,
      webhookProvider: trigger === "schedule" ? null : trigger,
      enabled: editing?.enabled ?? true,
    })
  }

  const botOptions = bots.filter(bot => bot.enabled || bot.id === botId).map(bot => ({
    value: bot.id, label: bot.enabled ? bot.name : `${bot.name} (unavailable)`, disabled: !bot.enabled,
  }))
  if (botId && !botOptions.some(bot => bot.value === botId)) {
    botOptions.push({ value: botId, label: "Unavailable bot", disabled: true })
  }

  return <div className={scopedBot ? "bot-scoped-automations" : "management-panel"}>
    <div className="panel-content">
      {scopedBot ? <div className="bot-work-heading"><h2>Schedules</h2><Button size="sm" disabled={!scopedBot.enabled} onClick={() => openEditor()}><Plus />New schedule</Button></div>
        : <PanelHeader title="Automations"><Button onClick={() => openEditor()}><Plus />New automation</Button></PanelHeader>}
      {error && <ErrorNotice>{error}<Button variant="ghost" onClick={() => { toggleMutation.reset(); runMutation.reset(); void load() }}>Refresh</Button></ErrorNotice>}
      {notice && <div className="action-toast" role="status"><Check size={16} />{notice}</div>}
      {items.length > 0 && <div className="management-toolbar">
        <SearchField value={search} onChange={setSearch} placeholder="Search automations" />
        <div className="management-filters" role="group" aria-label="Filter automations">
          {(["all", "active", "paused"] as const).map(value =>
            <button key={value} aria-pressed={filter === value} onClick={() => setFilter(value)}>
              {value === "all" ? "All" : value === "active" ? "Active" : "Paused"}
              <span>{value === "all" ? items.length : value === "active" ? activeCount : items.length - activeCount}</span>
            </button>)}
        </div>
      </div>}
      {loading ? <p className="management-muted loading-hint" role="status">{scopedBot ? "Loading schedules…" : "Loading automations…"}</p>
        : !items.length && !error ? <EmptyState icon={CalendarClock} title={scopedBot ? "No schedules yet" : "No automations yet"}
          description={scopedBot ? "Set this bot to run automatically." : "Run a task on a schedule, Slack mention, or webhook."} />
        : !shown.length && !error ? <EmptyState icon={Search} title="No matching automations" description="Try another name or filter.">
            <Button variant="outline" onClick={clearFilters}>Clear filters</Button>
          </EmptyState>
        : <div>{shown.map(item => {
          const Icon = item.triggerType === "cron" ? CalendarClock : item.webhookProvider === "slack" ? Slack : Webhook
          const bot = bots.find(bot => bot.id === item.botId)
          const action = busy?.id === item.id ? busy.action : undefined
          const toggleLabel = item.enabled ? "Pause" : "Resume"
          return <article className="management-row automation-row" key={item.id}>
            <Icon size={20} aria-hidden />
            <div className="management-row-copy">
              <button onClick={() => openEditor(item)}>{item.name}</button>
              {!item.enabled && <span className="management-status">Paused</span>}
              <p>{[automationScheduleLabel(item), item.triggerType === "cron" && (item.timezone ?? timezone), bot?.name].filter(Boolean).join(" · ")}</p>
              <details>
                <summary>{item.enabled && nextRuns[item.id] ? `Next ${dateLabel(nextRuns[item.id]!)}`
                  : item.lastRunAt ? `Last run ${dateLabel(item.lastRunAt)}` : "No runs yet"}</summary>
                {item.enabled && nextRuns[item.id] && item.lastRunAt && <small>Last run {dateLabel(item.lastRunAt)}</small>}
                <p>{item.prompt}</p>
              </details>
            </div>
            <div className="management-actions">
              <Button variant="ghost" size="sm" disabled={Boolean(busy) || scopedBot?.enabled === false} onClick={() => runMutation.mutate(item)}>
                {action === "run" ? <Loader2 className="spinning" /> : <Play />}Run now
              </Button>
              <Button size="icon" variant="ghost" disabled={Boolean(busy)} title={toggleLabel}
                aria-label={`${toggleLabel} ${item.name}`} onClick={() => toggleMutation.mutate(item)}>
                {action === "toggle" ? <Loader2 className="spinning" /> : item.enabled ? <Pause /> : <Play />}
              </Button>
              <Button size="icon" variant="ghost" title="Edit automation" aria-label={`Edit ${item.name}`}
                onClick={() => openEditor(item)}><Pencil /></Button>
              {scopedBot && <><Button variant="ghost" size="sm" onClick={() => setHistory(item)}>View runs</Button>
                <Button variant="ghost" size="sm" onClick={() => { removeMutation.reset(); setRemoving(item) }}>Remove</Button></>}
            </div>
          </article>
        })}</div>}
    </div>
    <ManagementDialog open={open} onOpenChange={value => { if (!saving) setOpen(value) }}
      title={scopedBot ? editing ? "Edit schedule" : "New schedule" : editing ? "Edit automation" : "New automation"}
      footer={<>
        <Button type="button" variant="ghost" disabled={saving} onClick={() => setOpen(false)}>Cancel</Button>
        <Button type="submit" form={formId} disabled={saving}>
          {saving ? "Saving…" : editing ? "Save changes" : scopedBot ? "Create schedule" : "Create automation"}
        </Button>
      </>}>
      <form id={formId} className="management-form" onSubmit={save}>
        {scopedBot && !editing && !name && !prompt && <div className="automation-starters">
          <Button variant="outline" type="button" onClick={() => {
            setName(accountBrief.name); setPrompt(accountBrief.prompt); setFrequency(accountBrief.frequency)
          }}>{accountBrief.name}</Button>
        </div>}
        {!scopedBot && !editing && !name && !prompt && trigger === "schedule" && <details className="management-details">
          <summary>Use a template</summary>
          <div className="automation-starters">{STARTERS.map(starter =>
            <Button variant="ghost" type="button" key={starter.name} onClick={() => {
              setName(starter.name); setPrompt(starter.prompt); setFrequency(starter.frequency)
            }}>{starter.name}</Button>)}</div>
        </details>}
        <Field label="Name"><input required maxLength={160} autoComplete="off" placeholder="Daily project update"
          value={name} onChange={event => setName(event.target.value)} /></Field>
        {!scopedBot && <Field label="Trigger">
          <SearchSelect<Trigger> label="Trigger" value={trigger} onChange={setTrigger} options={[
            { value: "schedule", label: "Schedule" }, { value: "slack", label: "Slack mention" },
            { value: "webhook", label: "Webhook" },
          ]} />
        </Field>}
        {trigger === "schedule" ? <div className="automation-schedule">
          <div>
            <Field label="Repeat">
              <SearchSelect<Frequency> label="Repeat" value={frequency} onChange={setFrequency} options={[
                { value: "daily", label: "Every day" }, { value: "weekdays", label: "Weekdays" },
                { value: "weekly", label: "Weekly" }, { value: "custom", label: "Custom cron" },
              ]} />
            </Field>
            {frequency === "weekly" && <Field label="Day">
              <SearchSelect label="Day" value={day} onChange={setDay}
                options={DAYS.map((label, index) => ({ value: String(index), label }))} />
            </Field>}
            {frequency === "custom"
              ? <Field label="Cron expression"><input required placeholder="0 9 * * 1-5" value={cron} onChange={e => setCron(e.target.value)} /></Field>
              : <Field label="Time"><input type="time" required value={time} onChange={e => setTime(e.target.value)} /></Field>}
          </div>
          <small role="status">{schedulePreview} · {scheduleTimezone ?? (timezone || "Server time")}</small>
        </div> : <div className="automation-trigger-help">
          Each {trigger === "slack" ? "mention" : "event"} runs all active {trigger === "slack" ? "Slack" : "webhook"} automations.
          {onNavigateIntegrations && <button type="button" onClick={() => { setOpen(false); onNavigateIntegrations() }}>
            View setup
          </button>}
        </div>}
        <Field label={scopedBot ? "What should run?" : "Instructions"}><textarea required rows={4} placeholder="What should run?"
          value={prompt} onChange={event => setPrompt(event.target.value)} /></Field>
        {!scopedBot && <Field label="Run with">
          <SearchSelect label="Run with" value={botId} onChange={setBotId}
            options={[{ value: "", label: "Default harness" }, ...botOptions]} />
        </Field>}
        {botsError && <small role="status">{botsError}</small>}
        {formIssue && <div ref={errorRef}><ErrorNotice>{formIssue}</ErrorNotice></div>}
        {editing && !editing.enabled && <small>Saving keeps this automation paused.</small>}
      </form>
    </ManagementDialog>
    {history && <ManagementDialog open title={`Runs for ${history.name}`} onOpenChange={open => { if (!open) setHistory(undefined) }}>
      {sessions.some(session => session.automationId === history.id) ? <ul className="bot-work-list">
        {sessions.filter(session => session.automationId === history.id).map(session => <li key={session.id}>
          <span>{dateLabel(session.createdAt)}</span><Button variant="outline" size="sm" onClick={() => onOpenSession(session.id)}>Open session</Button>
        </li>)}</ul> : <p className="management-muted">No runs yet.</p>}
    </ManagementDialog>}
    {removing && <ManagementDialog open title="Remove schedule?" onOpenChange={open => { if (!open && !removeBusy) setRemoving(undefined) }}
      footer={<><Button variant="ghost" disabled={removeBusy} onClick={() => setRemoving(undefined)}>Cancel</Button>
        <Button variant="destructive" disabled={removeBusy} onClick={() => removing && removeMutation.mutate(removing)}>{removeBusy ? "Removing…" : "Remove schedule"}</Button></>}>
      <p>Existing runs will stay in your session history.</p>{removeError && <ErrorNotice>{removeError}</ErrorNotice>}
    </ManagementDialog>}
  </div>
}

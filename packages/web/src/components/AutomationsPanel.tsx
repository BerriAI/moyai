import React from "react"
import type { Automation, Bot } from "@moyai/shared"
import { CalendarClock, Check, Loader2, Pause, Pencil, Play, Plus, Search, Slack, Webhook } from "lucide-react"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { EmptyState, ErrorNotice, Field, ManagementDialog, PanelHeader, SearchField, errorMessage } from "./ManagementUI"
import { SearchSelect } from "./SearchSelect"
import "./automations.css"

type Trigger = "schedule" | "slack" | "webhook"
type Frequency = "daily" | "weekdays" | "weekly" | "custom"
type Filter = "all" | "active" | "paused"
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

export function AutomationsPanel({ onOpenSession, initialTrigger, onInitialTriggerConsumed, onNavigateIntegrations }: {
  onOpenSession: (id: string) => void
  initialTrigger?: "slack" | "webhook"
  onInitialTriggerConsumed?: () => void
  onNavigateIntegrations?: () => void
}) {
  const [items, setItems] = React.useState<Automation[]>([])
  const [bots, setBots] = React.useState<Bot[]>([])
  const [timezone, setTimezone] = React.useState("")
  const [nextRuns, setNextRuns] = React.useState<Record<string, string | null>>({})
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState("")
  const [notice, setNotice] = React.useState("")
  const [search, setSearch] = React.useState("")
  const [filter, setFilter] = React.useState<Filter>("all")
  const [busy, setBusy] = React.useState<{ id: string; action: "run" | "toggle" }>()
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
  const [saving, setSaving] = React.useState(false)
  const [formError, setFormError] = React.useState("")
  const [botsError, setBotsError] = React.useState("")
  const errorRef = React.useRef<HTMLDivElement>(null)
  const formId = React.useId()

  React.useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(""), 3500)
    return () => clearTimeout(timer)
  }, [notice])

  const load = React.useCallback(async () => {
    try {
      const result = await api.listAutomations()
      setItems(result.automations)
      setTimezone(result.schedulerTimezone ?? "")
      setNextRuns(result.nextRuns ?? {})
      setError("")
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setLoading(false) }
  }, [])
  React.useEffect(() => { void load() }, [load])
  // Automations can also be created conversationally from any session, so keep
  // this view live instead of a snapshot from mount time.
  React.useEffect(() => {
    const refresh = () => { if (!document.hidden) void load() }
    const timer = setInterval(refresh, 30000)
    window.addEventListener("focus", refresh)
    document.addEventListener("visibilitychange", refresh)
    return () => {
      clearInterval(timer)
      window.removeEventListener("focus", refresh)
      document.removeEventListener("visibilitychange", refresh)
    }
  }, [load])
  React.useEffect(() => {
    void api.listBots().then(({ bots }) => setBots(bots)).catch(() => setBotsError("Bots could not be loaded. You can still use the default agent."))
  }, [])
  React.useEffect(() => { if (formError) errorRef.current?.scrollIntoView({ block: "nearest" }) }, [formError])

  const openEditor = React.useCallback((auto?: Automation, preset?: "slack" | "webhook") => {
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
  }, [])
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
  const shown = items.filter((item) => (filter === "all" || item.enabled === (filter === "active")) && `${item.name} ${item.prompt}`.toLowerCase().includes(search.toLowerCase().trim()))
  const activeCount = items.filter((item) => item.enabled).length

  async function save(event: React.FormEvent) {
    event.preventDefault()
    if (saving) return
    if (!name.trim() || !prompt.trim()) { setFormError("Add a name and instructions for this automation."); return }
    if (trigger === "schedule" && (frequency !== "custom" && !/^\d{2}:\d{2}$/.test(time) || frequency === "custom" && !cron.trim())) {
      setFormError("Choose a time or enter a custom cron expression."); return
    }
    setSaving(true)
    setFormError("")
    const body = {
      name: name.trim(), prompt: prompt.trim(), botId: botId || null,
      triggerType: trigger === "schedule" ? "cron" as const : "webhook" as const,
      cronExpression: trigger === "schedule" ? scheduleExpression : null,
      webhookProvider: trigger === "schedule" ? null : trigger,
      enabled: editing?.enabled ?? true,
    }
    try {
      const result = editing ? await api.updateAutomation(editing.id, body) : await api.createAutomation(body)
      setItems((previous) => editing ? previous.map((item) => item.id === result.automation.id ? result.automation : item) : [result.automation, ...previous])
      setOpen(false)
      setNotice(`${result.automation.name} ${editing ? "updated" : "created"}.`)
      setSearch("")
      setFilter("all")
      void load()
    } catch (cause) { setFormError(errorMessage(cause)) }
    finally { setSaving(false) }
  }
  async function toggle(item: Automation) {
    setBusy({ id: item.id, action: "toggle" })
    setError("")
    setNotice("")
    try {
      const { automation } = await api.updateAutomation(item.id, { enabled: !item.enabled })
      setItems((previous) => previous.map((value) => value.id === item.id ? automation : value))
      setNotice(`${item.name} ${automation.enabled ? "resumed" : "paused"}.`)
      void load()
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setBusy(undefined) }
  }
  async function run(item: Automation) {
    setBusy({ id: item.id, action: "run" })
    setError("")
    setNotice("")
    try {
      const result = await api.runAutomation(item.id)
      if (result.sessionId) onOpenSession(result.sessionId)
      else setError("Task limit reached. Try again when a session finishes.")
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setBusy(undefined) }
  }

  const botOptions = bots.filter(bot => bot.enabled || bot.id === botId).map(bot => ({
    value: bot.id, label: bot.enabled ? bot.name : `${bot.name} (unavailable)`, disabled: !bot.enabled,
  }))
  if (botId && !botOptions.some(bot => bot.value === botId)) {
    botOptions.push({ value: botId, label: "Unavailable bot", disabled: true })
  }

  return <div className="management-panel">
    <div className="panel-content">
      <PanelHeader title="Automations">
        <Button onClick={() => openEditor()}><Plus />New automation</Button>
      </PanelHeader>
      {error && <ErrorNotice>{error}<Button variant="ghost" onClick={() => void load()}>Refresh</Button></ErrorNotice>}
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
      {loading ? <p className="management-muted" role="status">Loading automations…</p>
        : !items.length && !error ? <EmptyState icon={CalendarClock} title="No automations yet"
          description="Run a task on a schedule, Slack mention, or webhook. Ask Moyai in any session to set one up — it appears here live." />
        : !shown.length && !error ? <EmptyState icon={Search} title="No matching automations" description="Try another name or filter.">
            <Button variant="outline" onClick={() => { setSearch(""); setFilter("all") }}>Clear filters</Button>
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
              <p>{[automationScheduleLabel(item), item.triggerType === "cron" && timezone, bot?.name].filter(Boolean).join(" · ")}</p>
              <details>
                <summary>{item.enabled && nextRuns[item.id] ? `Next ${dateLabel(nextRuns[item.id]!)}`
                  : item.lastRunAt ? `Last run ${dateLabel(item.lastRunAt)}` : "No runs yet"}</summary>
                {item.enabled && nextRuns[item.id] && item.lastRunAt && <small>Last run {dateLabel(item.lastRunAt)}</small>}
                <p>{item.prompt}</p>
              </details>
            </div>
            <div className="management-actions">
              <Button variant="ghost" size="sm" disabled={Boolean(busy)} onClick={() => void run(item)}>
                {action === "run" ? <Loader2 className="spinning" /> : <Play />}Run now
              </Button>
              <Button size="icon" variant="ghost" disabled={Boolean(busy)} title={toggleLabel}
                aria-label={`${toggleLabel} ${item.name}`} onClick={() => void toggle(item)}>
                {action === "toggle" ? <Loader2 className="spinning" /> : item.enabled ? <Pause /> : <Play />}
              </Button>
              <Button size="icon" variant="ghost" title="Edit automation" aria-label={`Edit ${item.name}`}
                onClick={() => openEditor(item)}><Pencil /></Button>
            </div>
          </article>
        })}</div>}
    </div>
    <ManagementDialog open={open} onOpenChange={value => { if (!saving) setOpen(value) }}
      title={editing ? "Edit automation" : "New automation"}
      footer={<>
        <Button type="button" variant="ghost" disabled={saving} onClick={() => setOpen(false)}>Cancel</Button>
        <Button type="submit" form={formId} disabled={saving}>
          {saving ? "Saving…" : editing ? "Save changes" : "Create automation"}
        </Button>
      </>}>
      <form id={formId} className="management-form" onSubmit={save}>
        {!editing && !name && !prompt && trigger === "schedule" && <details className="management-details">
          <summary>Use a template</summary>
          <div className="automation-starters">{STARTERS.map(starter =>
            <Button variant="ghost" type="button" key={starter.name} onClick={() => {
              setName(starter.name); setPrompt(starter.prompt); setFrequency(starter.frequency)
            }}>{starter.name}</Button>)}</div>
        </details>}
        <Field label="Name"><input required maxLength={160} autoComplete="off" placeholder="Daily project update"
          value={name} onChange={event => setName(event.target.value)} /></Field>
        <Field label="Trigger">
          <SearchSelect<Trigger> label="Trigger" value={trigger} onChange={setTrigger} options={[
            { value: "schedule", label: "Schedule" }, { value: "slack", label: "Slack mention" },
            { value: "webhook", label: "Webhook" },
          ]} />
        </Field>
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
          <small role="status">{schedulePreview} · {timezone || "Server time"}</small>
        </div> : <div className="automation-trigger-help">
          Each {trigger === "slack" ? "mention" : "event"} runs all active {trigger === "slack" ? "Slack" : "webhook"} automations.
          {onNavigateIntegrations && <button type="button" onClick={() => { setOpen(false); onNavigateIntegrations() }}>
            View setup
          </button>}
        </div>}
        <Field label="Instructions"><textarea required rows={4} placeholder="What should run?"
          value={prompt} onChange={event => setPrompt(event.target.value)} /></Field>
        <Field label="Run with">
          <SearchSelect label="Run with" value={botId} onChange={setBotId}
            options={[{ value: "", label: "Default agent" }, ...botOptions]} />
        </Field>
        {botsError && <small role="status">{botsError}</small>}
        {formError && <div ref={errorRef}><ErrorNotice>{formError}</ErrorNotice></div>}
        {editing && !editing.enabled && <small>Saving keeps this automation paused.</small>}
      </form>
    </ManagementDialog>
  </div>
}

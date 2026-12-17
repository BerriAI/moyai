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
const EXAMPLES = [
  { label: "Daily project update", text: "Every weekday at 9am, review recent work in the project. Summarize completed changes, open pull requests, blockers, and the most useful next steps. Include links to the source material." },
  { label: "Weekly code health", text: "Every Monday at 9am, review the project for outdated dependencies, flaky tests, and small maintenance opportunities. Prioritize a short list of actionable findings and explain the evidence for each." },
  { label: "Answer Slack mentions", text: "When mentioned in Slack, read the thread, investigate the request, and reply with findings and links." },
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

// Client-side stand-in for server-side natural-language parsing of the description.
export function parseDescription(text: string) {
  const lower = text.toLowerCase()
  const trigger: Trigger = /\bslack\b/.test(lower) ? "slack" : /\bwebhooks?\b/.test(lower) ? "webhook" : "schedule"
  const weekly = lower.match(/\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday)s?\b/)
  const frequency: Frequency = /\bweekdays?\b/.test(lower) ? "weekdays"
    : /\b(every day|daily|each day|every (morning|evening|night))\b/.test(lower) ? "daily"
    : weekly ? "weekly" : "weekdays"
  const day = String(Math.max(DAYS.findIndex((name) => name.toLowerCase() === weekly?.[1]), 0))
  const clock = lower.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/) ?? lower.match(/\bat\s+(\d{1,2})(?::(\d{2}))?\b/)
  let hour = clock ? Number(clock[1]) : 9
  if (clock?.[3] === "pm" && hour < 12) hour += 12
  else if (clock?.[3] === "am" && hour === 12) hour = 0
  const time = hour > 23 ? "09:00" : `${String(hour).padStart(2, "0")}:${clock?.[2] ?? "00"}`
  const clauses = text.split(/[,.\n]/).map((clause) => clause.trim()).filter(Boolean)
  const core = clauses.find((clause) => !/^(every|each|daily|weekly|weekdays?|when(ever)?|on|at|after)\b/i.test(clause)) ?? clauses[0] ?? ""
  const words = core.split(/\s+/).slice(0, 7).join(" ")
  return { trigger, frequency, day, time, name: words && (words[0].toUpperCase() + words.slice(1)).slice(0, 160) }
}

function TriggerIcon({ trigger, size }: { trigger: Trigger; size?: number }) {
  const Icon = trigger === "schedule" ? CalendarClock : trigger === "slack" ? Slack : Webhook
  return <Icon size={size} aria-hidden />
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
  const [tuned, setTuned] = React.useState(false)
  const [triggerLocked, setTriggerLocked] = React.useState(false)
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
    setTuned(Boolean(auto))
    setTriggerLocked(Boolean(preset))
    setFormError("")
    setNotice("")
    setOpen(true)
  }, [])
  const describe = React.useCallback((text: string) => {
    setPrompt(text)
    if (tuned) return
    const parsed = parseDescription(text)
    setName(parsed.name)
    if (!triggerLocked) setTrigger(parsed.trigger)
    setFrequency(parsed.frequency)
    setTime(parsed.time)
    setDay(parsed.day)
  }, [tuned, triggerLocked])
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
    if (!prompt.trim() || !name.trim()) { setFormError(!prompt.trim() ? "Describe what this automation should do." : "Add a name under Adjust details."); return }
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
          description="Describe a task in plain words. Moyai runs it on a schedule, Slack mention, or webhook.">
            <Button variant="outline" onClick={() => openEditor()}><Plus />New automation</Button>
          </EmptyState>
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
      description={editing ? undefined : "Say what should run and when. Moyai fills in the rest."}
      footer={<>
        <Button type="button" variant="ghost" disabled={saving} onClick={() => setOpen(false)}>Cancel</Button>
        <Button type="submit" form={formId} disabled={saving}>
          {saving ? "Saving…" : editing ? "Save changes" : "Create automation"}
        </Button>
      </>}>
      <form id={formId} className="management-form" onSubmit={save}>
        <Field label={editing ? "Instructions" : "What should run, and when?"}>
          <textarea required rows={4} className="automation-describe" autoFocus={!editing}
            placeholder="Every weekday at 9am, summarize open pull requests, blockers, and next steps"
            value={prompt} onChange={event => describe(event.target.value)} />
        </Field>
        {!editing && !prompt && <div className="automation-examples" aria-label="Examples">
          {EXAMPLES.map(example => <button type="button" key={example.label}
            onClick={() => describe(example.text)}>{example.label}</button>)}
        </div>}
        {Boolean(prompt.trim()) && <p className="automation-preview" role="status">
          <TriggerIcon trigger={trigger} size={15} />
          {[schedulePreview, trigger === "schedule" ? timezone || "Server time" : "",
            bots.find(bot => bot.id === botId)?.name ?? "Default agent"].filter(Boolean).join(" · ")}
        </p>}
        <details className="management-details" open={editing ? true : undefined}
          onInvalid={event => { event.currentTarget.open = true }}>
          <summary>Adjust details</summary>
          <div className="management-form">
            <Field label="Name"><input required maxLength={160} autoComplete="off" placeholder="Daily project update"
              value={name} onChange={event => { setTuned(true); setName(event.target.value) }} /></Field>
            <Field label="Trigger">
              <SearchSelect<Trigger> label="Trigger" value={trigger} onChange={value => { setTuned(true); setTrigger(value) }} options={[
                { value: "schedule", label: "Schedule" }, { value: "slack", label: "Slack mention" },
                { value: "webhook", label: "Webhook" },
              ]} />
            </Field>
            {trigger === "schedule" ? <div className="automation-schedule">
              <div>
                <Field label="Repeat">
                  <SearchSelect<Frequency> label="Repeat" value={frequency} onChange={value => { setTuned(true); setFrequency(value) }} options={[
                    { value: "daily", label: "Every day" }, { value: "weekdays", label: "Weekdays" },
                    { value: "weekly", label: "Weekly" }, { value: "custom", label: "Custom cron" },
                  ]} />
                </Field>
                {frequency === "weekly" && <Field label="Day">
                  <SearchSelect label="Day" value={day} onChange={value => { setTuned(true); setDay(value) }}
                    options={DAYS.map((label, index) => ({ value: String(index), label }))} />
                </Field>}
                {frequency === "custom"
                  ? <Field label="Cron expression"><input required placeholder="0 9 * * 1-5" value={cron} onChange={e => { setTuned(true); setCron(e.target.value) }} /></Field>
                  : <Field label="Time"><input type="time" required value={time} onChange={e => { setTuned(true); setTime(e.target.value) }} /></Field>}
              </div>
            </div> : <div className="automation-trigger-help">
              Each {trigger === "slack" ? "mention" : "event"} runs all active {trigger === "slack" ? "Slack" : "webhook"} automations.
              {onNavigateIntegrations && <button type="button" onClick={() => { setOpen(false); onNavigateIntegrations() }}>
                View setup
              </button>}
            </div>}
            <Field label="Run with">
              <SearchSelect label="Run with" value={botId} onChange={setBotId}
                options={[{ value: "", label: "Default agent" }, ...botOptions]} />
            </Field>
          </div>
        </details>
        {botsError && <small role="status">{botsError}</small>}
        {formError && <div ref={errorRef}><ErrorNotice>{formError}</ErrorNotice></div>}
        {editing && !editing.enabled && <small>Saving keeps this automation paused.</small>}
      </form>
    </ManagementDialog>
  </div>
}

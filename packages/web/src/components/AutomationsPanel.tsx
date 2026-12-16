import React from "react"
import type { Automation, Bot } from "@moyai/shared"
import { CalendarClock, Check, Clock3, Loader2, Pause, Pencil, Play, Plus, Search, Slack, Webhook, Zap } from "lucide-react"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { ManagementDialog } from "./ManagementUI"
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

function errorMessage(error: unknown) { return error instanceof Error ? error.message : "Something went wrong. Please try again." }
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
  const [busyId, setBusyId] = React.useState("")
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
  const nameId = React.useId(), promptId = React.useId(), triggerId = React.useId(), botIdField = React.useId()
  const frequencyId = React.useId(), timeId = React.useId(), dayId = React.useId(), cronId = React.useId()
  const formId = React.useId()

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
    setBusyId(item.id)
    setError("")
    setNotice("")
    try {
      const { automation } = await api.updateAutomation(item.id, { enabled: !item.enabled })
      setItems((previous) => previous.map((value) => value.id === item.id ? automation : value))
      setNotice(`${item.name} ${automation.enabled ? "resumed" : "paused"}.`)
      void load()
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setBusyId("") }
  }
  async function run(item: Automation) {
    setBusyId(item.id)
    setError("")
    setNotice("")
    try {
      const result = await api.runAutomation(item.id)
      if (result.sessionId) onOpenSession(result.sessionId)
      else setNotice("This automation is already starting its maximum number of sessions. Try again shortly.")
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setBusyId("") }
  }

  return (
    <div className="management-panel automation-panel">
      <div className="panel-content">
        <header className="automation-header">
          <div><span className="automation-eyebrow">WORK ON REPEAT</span><h1>Automations</h1><p>Give recurring work a schedule, or start it when an event arrives.</p></div>
          <Button onClick={() => openEditor()}><Plus aria-hidden="true" /> New automation</Button>
        </header>
        {error && <div className="automation-error" role="alert">{error}<Button variant="ghost" onClick={() => void load()}>Refresh list</Button></div>}
        {notice && <div className="automation-notice" role="status"><Check size={15} aria-hidden="true" />{notice}</div>}
        <div className="automation-toolbar">
          <div className="automation-filters" role="group" aria-label="Filter automations">
            {(["all", "active", "paused"] as Filter[]).map((value) => <button key={value} aria-pressed={filter === value} onClick={() => setFilter(value)}>{value === "all" ? "All" : value === "active" ? "Active" : "Paused"}<span>{value === "all" ? items.length : value === "active" ? activeCount : items.length - activeCount}</span></button>)}
          </div>
          <label className="automation-search"><Search size={15} aria-hidden="true" /><input type="search" aria-label="Search automations" placeholder="Search automations" value={search} onChange={(event) => setSearch(event.target.value)} /></label>
        </div>
        {loading ? <div className="automation-empty" role="status"><Loader2 className="automation-spinner" />Loading automations…</div> : items.length === 0 && !error ? (
          <div className="automation-empty"><span className="automation-empty-icon"><CalendarClock size={25} /></span><h2>Make room for the work that matters</h2><p>Schedule a project update, check CI each morning, or respond to a Slack mention. Moyai starts a fresh session for every run.</p><Button onClick={() => openEditor()}><Plus aria-hidden="true" /> Create your first automation</Button></div>
        ) : shown.length === 0 && !error ? <div className="automation-empty"><Search size={24} /><h2>No matching automations</h2><p>Try a different search or filter.</p><Button variant="outline" onClick={() => { setSearch(""); setFilter("all") }}>Clear filters</Button></div> : (
          <div className="automation-list">
            {shown.map((item) => {
              const Icon = item.triggerType === "cron" ? CalendarClock : item.webhookProvider === "slack" ? Slack : Webhook
              const selectedBot = bots.find((bot) => bot.id === item.botId)
              return <article className="automation-record" key={item.id}>
                <span className="automation-record-icon"><Icon size={19} aria-hidden="true" /></span>
                <div className="automation-record-copy">
                  <div className="automation-record-heading"><button className="automation-record-title" onClick={() => openEditor(item)}>{item.name}</button><span className={`automation-status${item.enabled ? " is-active" : ""}`}><span />{item.enabled ? "Active" : "Paused"}</span></div>
                  <p className="automation-record-prompt">{item.prompt}</p>
                  <div className="automation-record-meta"><span><Clock3 size={12} aria-hidden="true" />{automationScheduleLabel(item)}{item.triggerType === "cron" && timezone ? ` · ${timezone}` : ""}</span>{selectedBot && <span>Runs with {selectedBot.name}</span>}</div>
                  <div className="automation-record-history">{item.enabled && nextRuns[item.id] ? <span>Next {dateLabel(nextRuns[item.id]!)}</span> : null}<span>{item.lastRunAt ? `Last run ${dateLabel(item.lastRunAt)}` : "No runs yet"}</span></div>
                </div>
                <div className="automation-record-actions"><Button variant="outline" disabled={Boolean(busyId)} onClick={() => void run(item)}>{busyId === item.id ? <Loader2 className="automation-spinner" /> : <Play aria-hidden="true" />} Run now</Button><Button size="icon" variant="ghost" disabled={Boolean(busyId)} title={item.enabled ? "Pause automation" : "Resume automation"} aria-label={`${item.enabled ? "Pause" : "Resume"} ${item.name}`} onClick={() => void toggle(item)}>{item.enabled ? <Pause /> : <Play />}</Button><Button size="icon" variant="ghost" title="Edit automation" aria-label={`Edit ${item.name}`} onClick={() => openEditor(item)}><Pencil /></Button></div>
              </article>
            })}
          </div>
        )}
      </div>
      <ManagementDialog open={open} onOpenChange={(value) => { if (!saving) setOpen(value) }} title={editing ? "Edit automation" : "Create an automation"} description="Choose a trigger and tell Moyai what a successful run should deliver." footer={<><Button type="button" variant="outline" disabled={saving} onClick={() => setOpen(false)}>Cancel</Button><Button type="submit" form={formId} disabled={saving}>{saving && <Loader2 className="automation-spinner" />}{saving ? "Saving…" : editing ? "Save changes" : "Create automation"}</Button></>}>
        <form id={formId} className="automation-editor" onSubmit={save}>
          {!editing && <div className="automation-starters"><span>Start with an idea</span><div>{STARTERS.map((starter) => <button type="button" key={starter.name} onClick={() => { setName(starter.name); setPrompt(starter.prompt); setFrequency(starter.frequency); setTrigger("schedule") }}><Zap size={12} aria-hidden="true" />{starter.name}</button>)}</div></div>}
          <div className="automation-field"><label htmlFor={nameId}>Name</label><input id={nameId} required maxLength={160} autoComplete="off" placeholder="e.g. Daily project update" value={name} onChange={(event) => setName(event.target.value)} /></div>
          <section className="automation-step"><div className="automation-step-heading"><span>1</span><h3>When should it run?</h3></div>
            <div className="automation-field"><label htmlFor={triggerId}>Trigger</label><select id={triggerId} value={trigger} onChange={(event) => setTrigger(event.target.value as Trigger)}><option value="schedule">On a schedule</option><option value="slack">When mentioned in Slack</option><option value="webhook">When a webhook arrives</option></select></div>
            {trigger === "schedule" ? <>
              <div className="automation-schedule-fields"><div className="automation-field"><label htmlFor={frequencyId}>Repeat</label><select id={frequencyId} value={frequency} onChange={(event) => setFrequency(event.target.value as Frequency)}><option value="daily">Every day</option><option value="weekdays">Weekdays</option><option value="weekly">Every week</option><option value="custom">Custom schedule</option></select></div>
                {frequency === "weekly" && <div className="automation-field"><label htmlFor={dayId}>Day</label><select id={dayId} value={day} onChange={(event) => setDay(event.target.value)}>{DAYS.map((label, index) => <option key={label} value={index}>{label}</option>)}</select></div>}
                {frequency !== "custom" && <div className="automation-field"><label htmlFor={timeId}>Time</label><input id={timeId} type="time" required value={time} onChange={(event) => setTime(event.target.value)} /></div>}
              </div>
              {frequency === "custom" && <div className="automation-field"><label htmlFor={cronId}>Cron expression</label><input id={cronId} className="automation-cron" required placeholder="0 9 * * 1-5" value={cron} onChange={(event) => setCron(event.target.value)} aria-describedby={`${cronId}-hint`} /><small id={`${cronId}-hint`}>Minute · hour · day of month · month · day of week. For example, 0 9 * * 1-5 runs on weekdays at 9 AM.</small></div>}
              <div className="automation-schedule-summary"><CalendarClock size={15} aria-hidden="true" /><span>{schedulePreview}<small>Timezone: {timezone || "server time"}. Schedules follow the server’s timezone.</small></span></div>
            </> : <div className="automation-trigger-help"><p>{trigger === "slack" ? "Starts a new session when the Slack app receives a mention. Each mention runs all active Slack automations." : "Starts a new session for each new event sent to the webhook endpoint. Each event runs all active webhook automations."}</p><p>The event is included with your instructions as context.</p>{onNavigateIntegrations && <button type="button" onClick={() => { setOpen(false); onNavigateIntegrations() }}>View {trigger === "slack" ? "Slack" : "webhook"} setup in Integrations →</button>}</div>}
          </section>
          <section className="automation-step"><div className="automation-step-heading"><span>2</span><h3>What should Moyai do?</h3></div><div className="automation-field"><label htmlFor={promptId}>Instructions for each run</label><textarea id={promptId} required rows={4} placeholder="Describe the task, the project or sources to use, and the result you want." value={prompt} onChange={(event) => setPrompt(event.target.value)} /></div>
            <details className="automation-advanced"><summary>Agent settings <span>Optional</span></summary><div className="automation-field"><label htmlFor={botIdField}>Run with</label><select id={botIdField} value={botId} onChange={(event) => setBotId(event.target.value)}><option value="">Default agent</option>{bots.filter((bot) => bot.enabled || bot.id === botId).map((bot) => <option key={bot.id} value={bot.id} disabled={!bot.enabled}>{bot.name}{!bot.enabled ? " (unavailable)" : ""}</option>)}{botId && !bots.some((bot) => bot.id === botId) && <option value={botId}>Unavailable bot — choose another</option>}</select><small>A bot adds its instructions, model, and environment to every run.</small>{botsError && <small role="status">{botsError}</small>}</div></details>
          </section>
          {formError && <div ref={errorRef} className="automation-error" role="alert">{formError}</div>}
          {editing && !editing.enabled && <p className="automation-form-note">This automation is paused. Saving keeps it paused until you resume it.</p>}
        </form>
      </ManagementDialog>
    </div>
  )
}

import React from "react"
import type { Automation, Bot, Session } from "@moyai/shared"
import { CalendarClock, Check, Loader2, Pause, Pencil, Play, Plus, Webhook } from "lucide-react"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { CopyValue, EmptyState, ErrorNotice, Field, ManagementDialog, errorMessage } from "./ManagementUI"
import { SearchSelect } from "./SearchSelect"
import "./automations.css"

type Trigger = "schedule" | "webhook"
type Frequency = "daily" | "weekdays" | "weekly" | "custom"
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]

function timeLabel(hour: string, minute: string) {
  const h = Number(hour)
  return `${h % 12 || 12}:${minute.padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`
}
export function automationScheduleLabel(auto: Pick<Automation, "triggerType" | "webhookProvider" | "cronExpression">) {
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
  return { frequency: auto?.cronExpression ? "custom" as Frequency : "weekdays" as Frequency, time: "09:00", day: "1" }
}
// Bots own scheduled runs and dedicated-webhook one-shot tasks.
function belongsToBot(item: Automation, botId: string) {
  return item.botId === botId && (item.triggerType === "cron" || item.webhookProvider === "webhook")
}

const accountBrief = { name: "Weekly account brief", frequency: "weekly" as const, prompt: "Prepare a brief for my upcoming customer conversations. Summarize recent updates, open questions, commitments, and next steps. Link to the sources and call out missing context." }

export function BotSchedules({ scopedBot, sessions = [], onOpenSession }: {
  scopedBot: Bot
  sessions?: Session[]
  onOpenSession: (id: string) => void
}) {
  const [items, setItems] = React.useState<Automation[]>([])
  const [timezone, setTimezone] = React.useState("")
  const [nextRuns, setNextRuns] = React.useState<Record<string, string | null>>({})
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState("")
  const [notice, setNotice] = React.useState("")
  const [busy, setBusy] = React.useState<{ id: string; action: "run" | "toggle" }>()
  const [open, setOpen] = React.useState(false)
  const [editing, setEditing] = React.useState<Automation | undefined>()
  const [name, setName] = React.useState("")
  const [prompt, setPrompt] = React.useState("")
  const [trigger, setTrigger] = React.useState<Trigger>("schedule")
  const [frequency, setFrequency] = React.useState<Frequency>("weekdays")
  const [time, setTime] = React.useState("09:00")
  const [day, setDay] = React.useState("1")
  const [cron, setCron] = React.useState("0 9 * * 1-5")
  const [saving, setSaving] = React.useState(false)
  const [formError, setFormError] = React.useState("")
  const [removing, setRemoving] = React.useState<Automation>()
  const [removeBusy, setRemoveBusy] = React.useState(false)
  const [removeError, setRemoveError] = React.useState("")
  const [history, setHistory] = React.useState<Automation>()
  const [credentials, setCredentials] = React.useState<{ name: string; url: string; token: string }>()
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
      setItems(result.automations.filter(item => belongsToBot(item, scopedBot.id)))
      setTimezone(result.schedulerTimezone ?? "")
      setNextRuns(result.nextRuns ?? {})
      setError("")
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setLoading(false) }
  }, [scopedBot.id])
  React.useEffect(() => { void load() }, [load])
  React.useEffect(() => { if (formError) errorRef.current?.scrollIntoView({ block: "nearest" }) }, [formError])

  function openEditor(auto?: Automation) {
    const schedule = initialSchedule(auto)
    setEditing(auto)
    setName(auto?.name ?? "")
    setPrompt(auto?.prompt ?? "")
    setTrigger(auto?.triggerType === "webhook" ? "webhook" : "schedule")
    setFrequency(schedule.frequency)
    setTime(schedule.time)
    setDay(schedule.day)
    setCron(auto?.cronExpression ?? "0 9 * * 1-5")
    setFormError("")
    setNotice("")
    setOpen(true)
  }

  const scheduleExpression = React.useMemo(() => {
    if (frequency === "custom") return cron.trim()
    const [hour, minute] = time.split(":").map(Number)
    return `${minute} ${hour} * * ${frequency === "weekdays" ? "1-5" : frequency === "weekly" ? day : "*"}`
  }, [frequency, cron, time, day])
  const schedulePreview = frequency === "custom" ? cron.trim() ? automationScheduleLabel({ triggerType: "cron", webhookProvider: null, cronExpression: scheduleExpression }) : "Enter a cron expression"
    : time ? automationScheduleLabel({ triggerType: "cron", webhookProvider: null, cronExpression: scheduleExpression }) : "Choose a time for this schedule"
  const scheduleTimezone = editing?.triggerType === "cron" ? editing.timezone : Intl.DateTimeFormat().resolvedOptions().timeZone

  async function save(event: React.FormEvent) {
    event.preventDefault()
    if (saving) return
    if (!name.trim() || !prompt.trim()) { setFormError("Add a name and instructions."); return }
    if (trigger === "schedule" && (frequency !== "custom" && !/^\d{2}:\d{2}$/.test(time) || frequency === "custom" && !cron.trim())) {
      setFormError("Choose a time or enter a custom cron expression."); return
    }
    setSaving(true)
    setFormError("")
    const body = {
      name: name.trim(), prompt: prompt.trim(), botId: scopedBot.id,
      triggerType: trigger === "schedule" ? "cron" as const : "webhook" as const,
      cronExpression: trigger === "schedule" ? scheduleExpression : null,
      timezone: trigger === "schedule" ? scheduleTimezone : undefined,
      webhookProvider: trigger === "schedule" ? null : "webhook" as const,
      enabled: editing?.enabled ?? true,
    }
    try {
      const result = editing ? await api.updateAutomation(editing.id, body) : await api.createAutomation(body)
      // The server discloses a new webhook token once. Show it before it is gone.
      if (result.automation.webhookToken && result.webhookUrl) {
        setCredentials({ name: result.automation.name, url: result.webhookUrl, token: result.automation.webhookToken })
      }
      const saved = { ...result.automation, webhookToken: null }
      setItems(previous => editing ? previous.map(item => item.id === saved.id ? saved : item) : [saved, ...previous])
      setOpen(false)
      setNotice(`${saved.name} ${editing ? "updated" : "created"}.`)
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
      setItems(previous => previous.map(value => value.id === item.id ? automation : value))
      setNotice(`${item.name} ${automation.enabled ? "resumed" : "paused"}.`)
      void load()
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setBusy(undefined) }
  }
  async function remove() {
    if (!removing || removeBusy) return
    setRemoveBusy(true); setRemoveError("")
    try {
      await api.deleteAutomation(removing.id)
      setItems(items => items.filter(item => item.id !== removing.id))
      setRemoving(undefined)
    } catch (cause) { setRemoveError(errorMessage(cause)) }
    finally { setRemoveBusy(false) }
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

  const exampleRequest = credentials && `curl --request POST '${credentials.url.replace(/'/g, "'\\''")}' \\\n  --header 'Content-Type: application/json' \\\n  --header 'Authorization: Bearer ${credentials.token}' \\\n  --header 'x-webhook-id: your-unique-event-id' \\\n  --data '{"prompt":"Summarize what changed in this deploy","event":"deployment.completed"}'`

  return <div className="bot-scoped-automations">
    <div className="panel-content">
      <div className="bot-work-heading"><h2>Schedules and webhooks</h2><Button size="sm" disabled={!scopedBot.enabled} onClick={() => openEditor()}><Plus />New trigger</Button></div>
      {error && <ErrorNotice>{error}<Button variant="ghost" onClick={() => void load()}>Refresh</Button></ErrorNotice>}
      {notice && <div className="action-toast" role="status"><Check size={16} />{notice}</div>}
      {loading ? <p className="management-muted" role="status">Loading triggers…</p>
        : !items.length && !error ? <EmptyState icon={CalendarClock} title="No triggers yet"
          description="Run this bot on a schedule or when a webhook arrives." />
        : <div>{items.map(item => {
          const Icon = item.triggerType === "cron" ? CalendarClock : Webhook
          const action = busy?.id === item.id ? busy.action : undefined
          const toggleLabel = item.enabled ? "Pause" : "Resume"
          return <article className="management-row automation-row" key={item.id}>
            <Icon size={20} aria-hidden />
            <div className="management-row-copy">
              <button onClick={() => openEditor(item)}>{item.name}</button>
              {!item.enabled && <span className="management-status">Paused</span>}
              <p>{[automationScheduleLabel(item), item.triggerType === "cron" && (item.timezone ?? timezone)].filter(Boolean).join(" · ")}</p>
              <details>
                <summary>{item.enabled && nextRuns[item.id] ? `Next ${dateLabel(nextRuns[item.id]!)}`
                  : item.lastRunAt ? `Last run ${dateLabel(item.lastRunAt)}` : "No runs yet"}</summary>
                {item.enabled && nextRuns[item.id] && item.lastRunAt && <small>Last run {dateLabel(item.lastRunAt)}</small>}
                <p>{item.prompt}</p>
              </details>
            </div>
            <div className="management-actions">
              <Button variant="ghost" size="sm" disabled={Boolean(busy) || !scopedBot.enabled} onClick={() => void run(item)}>
                {action === "run" ? <Loader2 className="spinning" /> : <Play />}Run now
              </Button>
              <Button size="icon" variant="ghost" disabled={Boolean(busy)} title={toggleLabel}
                aria-label={`${toggleLabel} ${item.name}`} onClick={() => void toggle(item)}>
                {action === "toggle" ? <Loader2 className="spinning" /> : item.enabled ? <Pause /> : <Play />}
              </Button>
              <Button size="icon" variant="ghost" title="Edit trigger" aria-label={`Edit ${item.name}`}
                onClick={() => openEditor(item)}><Pencil /></Button>
              <Button variant="ghost" size="sm" onClick={() => setHistory(item)}>View runs</Button>
              <Button variant="ghost" size="sm" onClick={() => { setRemoveError(""); setRemoving(item) }}>Remove</Button>
            </div>
          </article>
        })}</div>}
    </div>
    <ManagementDialog open={open} onOpenChange={value => { if (!saving) setOpen(value) }}
      title={editing ? "Edit trigger" : "New trigger"}
      footer={<>
        <Button type="button" variant="ghost" disabled={saving} onClick={() => setOpen(false)}>Cancel</Button>
        <Button type="submit" form={formId} disabled={saving}>
          {saving ? "Saving…" : editing ? "Save changes" : "Create trigger"}
        </Button>
      </>}>
      <form id={formId} className="management-form" onSubmit={save}>
        {!editing && !name && !prompt && trigger === "schedule" && <div className="automation-starters">
          <Button variant="outline" type="button" onClick={() => {
            setName(accountBrief.name); setPrompt(accountBrief.prompt); setFrequency(accountBrief.frequency)
          }}>{accountBrief.name}</Button>
        </div>}
        <Field label="Name"><input required maxLength={160} autoComplete="off" placeholder="Daily project update"
          value={name} onChange={event => setName(event.target.value)} /></Field>
        <Field label="Trigger">
          <SearchSelect<Trigger> label="Trigger" value={trigger} onChange={setTrigger} options={[
            { value: "schedule", label: "Schedule" }, { value: "webhook", label: "Webhook" },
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
          <small role="status">{schedulePreview} · {scheduleTimezone ?? (timezone || "Server time")}</small>
        </div> : <div className="automation-trigger-help">
          Each request runs one task with this bot. An optional <code>prompt</code> field adds the task for that run. The rest of the JSON body is passed as event context.
          {!editing || editing.triggerType !== "webhook" ? " You get a dedicated URL and token after saving." : ""}
        </div>}
        <Field label="What should run?"><textarea required rows={4} placeholder="What should run?"
          value={prompt} onChange={event => setPrompt(event.target.value)} /></Field>
        {formError && <div ref={errorRef}><ErrorNotice>{formError}</ErrorNotice></div>}
        {editing && !editing.enabled && <small>Saving keeps this trigger paused.</small>}
      </form>
    </ManagementDialog>
    {credentials && <ManagementDialog open title={`Webhook for ${credentials.name}`}
      onOpenChange={value => { if (!value) setCredentials(undefined) }}
      footer={<Button onClick={() => setCredentials(undefined)}>Done</Button>}>
      <div className="integration-details">
        <p>Copy the token now. It won't be shown again.</p>
        <CopyValue label="Request URL" value={credentials.url} />
        <CopyValue label="Bearer token" value={credentials.token} />
        {exampleRequest && <CopyValue label="Example request" value={exampleRequest} multiline />}
        <small>Add an optional <code>prompt</code> to give this run its task. Use a unique <code>x-webhook-id</code> per event and reuse it for retries.</small>
      </div>
    </ManagementDialog>}
    {history && <ManagementDialog open title={`Runs for ${history.name}`} onOpenChange={open => { if (!open) setHistory(undefined) }}>
      {sessions.some(session => session.automationId === history.id) ? <ul className="bot-work-list">
        {sessions.filter(session => session.automationId === history.id).map(session => <li key={session.id}>
          <span>{dateLabel(session.createdAt)}</span><Button variant="outline" size="sm" onClick={() => onOpenSession(session.id)}>Open session</Button>
        </li>)}</ul> : <p className="management-muted">No runs yet.</p>}
    </ManagementDialog>}
    {removing && <ManagementDialog open title="Remove trigger?" onOpenChange={open => { if (!open && !removeBusy) setRemoving(undefined) }}
      footer={<><Button variant="ghost" disabled={removeBusy} onClick={() => setRemoving(undefined)}>Cancel</Button>
        <Button variant="destructive" disabled={removeBusy} onClick={() => void remove()}>{removeBusy ? "Removing…" : "Remove trigger"}</Button></>}>
      <p>Existing runs will stay in your session history.</p>{removeError && <ErrorNotice>{removeError}</ErrorNotice>}
    </ManagementDialog>}
  </div>
}

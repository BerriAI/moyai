import React from "react"
import type { Automation, Bot } from "@moyai/shared"
import { CalendarClock, Check, Loader2, Pause, Play, Search, Slack, Webhook } from "lucide-react"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { EmptyState, ErrorNotice, PanelHeader, SearchField, errorMessage } from "./ManagementUI"
import type { AutomationFilter } from "../appRoute"
import "./automations.css"

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]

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

export function AutomationsPanel({
  search, filter, onSearchChange, onFilterChange, onClearFilters, onOpenSession,
}: {
  search: string
  filter: AutomationFilter
  onSearchChange: (search: string) => void
  onFilterChange: (filter: AutomationFilter) => void
  onClearFilters: () => void
  onOpenSession: (id: string) => void
}) {
  const [items, setItems] = React.useState<Automation[]>([])
  const [bots, setBots] = React.useState<Bot[]>([])
  const [timezone, setTimezone] = React.useState("")
  const [nextRuns, setNextRuns] = React.useState<Record<string, string | null>>({})
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState("")
  const [notice, setNotice] = React.useState("")
  const [busy, setBusy] = React.useState<{ id: string; action: "run" | "toggle" }>()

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
  // Automations are created conversationally from sessions, so keep this view
  // live instead of a snapshot from mount time.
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
    void api.listBots().then(({ bots }) => setBots(bots)).catch(() => {})
  }, [])

  const shown = items.filter((item) => (filter === "all" || item.enabled === (filter === "active")) && `${item.name} ${item.prompt}`.toLowerCase().includes(search.toLowerCase().trim()))
  const activeCount = items.filter((item) => item.enabled).length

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

  return <div className="management-panel">
    <div className="panel-content">
      <PanelHeader title="Automations"
        description="Your live scheduled and event-triggered tasks. To create or change one, ask Commit in any session or Slack thread." />
      {error && <ErrorNotice>{error}<Button variant="ghost" onClick={() => void load()}>Refresh</Button></ErrorNotice>}
      {notice && <div className="action-toast" role="status"><Check size={16} />{notice}</div>}
      {items.length > 0 && <div className="management-toolbar">
        <SearchField value={search} onChange={onSearchChange} placeholder="Search automations" />
        <div className="management-filters" role="group" aria-label="Filter automations">
          {(["all", "active", "paused"] as const).map(value =>
            <button key={value} aria-pressed={filter === value} onClick={() => onFilterChange(value)}>
              {value === "all" ? "All" : value === "active" ? "Active" : "Paused"}
              <span>{value === "all" ? items.length : value === "active" ? activeCount : items.length - activeCount}</span>
            </button>)}
        </div>
      </div>}
      {loading ? <p className="management-muted" role="status">Loading automations…</p>
        : !items.length && !error ? <EmptyState icon={CalendarClock} title="No automations yet"
          description="Ask Commit in any session or Slack thread to run a task on a schedule, Slack mention, or webhook. It appears here live." />
        : !shown.length && !error ? <EmptyState icon={Search} title="No matching automations" description="Try another name or filter.">
            <Button variant="outline" onClick={onClearFilters}>Clear filters</Button>
          </EmptyState>
        : <div>{shown.map(item => {
          const Icon = item.triggerType === "cron" ? CalendarClock : item.webhookProvider === "slack" ? Slack : Webhook
          const bot = bots.find(bot => bot.id === item.botId)
          const action = busy?.id === item.id ? busy.action : undefined
          const toggleLabel = item.enabled ? "Pause" : "Resume"
          return <article className="management-row automation-row" key={item.id}>
            <Icon size={20} aria-hidden />
            <div className="management-row-copy">
              <span>{item.name}</span>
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
            </div>
          </article>
        })}</div>}
    </div>
  </div>
}

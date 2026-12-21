import React from "react"
import type { Automation, AutomationRunProgress, Bot, LiveSessionWake } from "@moyai/shared"
import { CalendarClock, Check, Clock3, Workflow, ExternalLink, Loader2, MessageSquare, Pause, Play, Search, Slack, Trash2, Webhook } from "lucide-react"
import { Button } from "@/components/ui/button"
import { api } from "../v2-api"
import { EmptyState, ErrorNotice, ManagementDialog, PanelHeader, SearchField, errorMessage } from "./ManagementUI"
import type { AutomationFilter } from "../appRoute"
import { AutomationDetail } from "./AutomationDetail"
import "./automations.css"

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]

function timeLabel(hour: string, minute: string) {
  const h = Number(hour)
  return `${h % 12 || 12}:${minute.padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`
}

function runStatusLabel(status: Automation["lastRunStatus"]): { text: string; tone: "ok" | "warn" | "error" | "running" } | null {
  if (status === "running") return { text: "Running", tone: "running" }
  if (status === "succeeded") return { text: "Succeeded", tone: "ok" }
  if (status === "failed") return { text: "Failed", tone: "error" }
  if (status === "auth_required") return { text: "Sign-in required", tone: "error" }
  if (status === "skipped_concurrency") return { text: "Skipped (busy)", tone: "warn" }
  return null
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

function wakeTriggerLabel(wake: LiveSessionWake): string {
  if (wake.watch) {
    const target = `${wake.watch.repository}#${wake.watch.prNumber}`
    return wake.watch.event === "ci_completed"
      ? `Watch CI${wake.watch.checkName ? ` (${wake.watch.checkName})` : ""} on ${target}`
      : `Watch PR comments on ${target}`
  }
  if (wake.cron) return `Cron ${wake.cron}${wake.timezone ? ` · ${wake.timezone}` : ""}`
  return wake.dueAt ? `Scheduled for ${dateLabel(wake.dueAt)}` : "Scheduled follow-up"
}

export function AutomationsPanel({
  search, filter, automationId, onSearchChange, onFilterChange, onClearFilters, onOpenSession, onOpenAutomation, onStartChat,
}: {
  search: string
  automationId: string | null
  onOpenAutomation: (id: string | null) => void
  filter: AutomationFilter
  onSearchChange: (search: string) => void
  onFilterChange: (filter: AutomationFilter) => void
  onClearFilters: () => void
  onOpenSession: (id: string) => void
  onStartChat?: () => void
}) {
  const [items, setItems] = React.useState<Automation[]>([])
  const [wakes, setWakes] = React.useState<LiveSessionWake[]>([])
  const [bots, setBots] = React.useState<Bot[]>([])
  const [timezone, setTimezone] = React.useState("")
  const [nextRuns, setNextRuns] = React.useState<Record<string, string | null>>({})
  const [runProgress, setRunProgress] = React.useState<Record<string, AutomationRunProgress>>({})
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState("")
  const [notice, setNotice] = React.useState("")
  const [busy, setBusy] = React.useState<{ id: string; action: "run" | "toggle" | "delete" | "cancel_wake" }>()
  const [confirmDelete, setConfirmDelete] = React.useState<Automation>()

  React.useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(""), 3500)
    return () => clearTimeout(timer)
  }, [notice])

  const load = React.useCallback(async (): Promise<boolean> => {
    try {
      const result = await api.listAutomations()
      setItems(result.automations)
      setWakes(result.sessionWakes ?? [])
      setTimezone(result.schedulerTimezone ?? "")
      setNextRuns(result.nextRuns ?? {})
      setRunProgress(result.runProgress ?? {})
      setError("")
      return true
    } catch (cause) { setError(errorMessage(cause)); return false }
    finally { setLoading(false) }
  }, [])

  React.useEffect(() => { void load() }, [load])
  React.useEffect(() => {
    const onFocus = () => { void load() }
    window.addEventListener("focus", onFocus)
    const interval = setInterval(() => { void load() }, 30_000)
    return () => {
      window.removeEventListener("focus", onFocus)
      clearInterval(interval)
    }
  }, [load])
  React.useEffect(() => {
    void api.listBots("mine").then(({ bots }) => setBots(bots)).catch(() => {})
  }, [])

  const term = search.toLowerCase().trim()
  const shown = items.filter((item) => (filter === "all" || item.enabled === (filter === "active")) && `${item.name} ${item.prompt}`.toLowerCase().includes(term))
  const shownWakes = filter === "paused" ? [] : wakes.filter((wake) => `${wake.sessionTitle} ${wake.prompt}`.toLowerCase().includes(term))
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

  async function remove(item: Automation) {
    setBusy({ id: item.id, action: "delete" })
    setError("")
    setNotice("")
    try {
      await api.deleteAutomation(item.id)
      setItems((previous) => previous.filter((value) => value.id !== item.id))
      setConfirmDelete(undefined)
      setNotice(`${item.name} deleted.`)
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setBusy(undefined) }
  }

  async function cancelWake(wake: LiveSessionWake) {
    setBusy({ id: wake.id, action: "cancel_wake" })
    setError("")
    setNotice("")
    try {
      await api.cancelSessionWake(wake.id)
      setWakes((previous) => previous.filter((value) => value.id !== wake.id))
      setNotice("Scheduled follow-up cancelled.")
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setBusy(undefined) }
  }

  const hasAny = items.length > 0 || wakes.length > 0
  const selected = automationId ? items.find((item) => item.id === automationId) : undefined

  if (automationId) {
    return <div className="management-panel">
      <div className="panel-content">
        {error && <ErrorNotice>{error}<Button variant="ghost" onClick={() => void load()}>Refresh</Button></ErrorNotice>}
        {notice && <div className="action-toast" role="status"><Check size={16} />{notice}</div>}
        {selected ? <AutomationDetail automation={selected} progress={runProgress[selected.id]}
          bot={bots.find((candidate) => candidate.id === selected.botId)}
          scheduleLabel={automationScheduleLabel(selected)} timezone={selected.timezone || timezone}
          busy={busy?.id === selected.id ? busy.action : undefined}
          onBack={() => onOpenAutomation(null)} onRun={() => void run(selected)} onToggle={() => void toggle(selected)}
          onOpenSession={onOpenSession} onRefresh={load} />
          : loading ? <p className="management-muted" role="status">Loading automation…</p>
          : <EmptyState icon={Search} title="Automation not found" description="It may have been deleted, or it belongs to someone else.">
            <Button variant="outline" onClick={() => onOpenAutomation(null)}>Back to automations</Button>
          </EmptyState>}
      </div>
    </div>
  }

  return <div className="management-panel">
    <div className="panel-content">
      <PanelHeader title="Automations">
        <span className="management-muted automation-live-hint">Ask Moyai in chat or Slack to create or edit automations, including multi-step flows with approval gates</span>
      </PanelHeader>
      {error && <ErrorNotice>{error}<Button variant="ghost" onClick={() => void load()}>Refresh</Button></ErrorNotice>}
      {notice && <div className="action-toast" role="status"><Check size={16} />{notice}</div>}
      {hasAny && <div className="management-toolbar">
        <SearchField value={search} onChange={onSearchChange} placeholder="Search automations" />
        <div className="management-filters" role="group" aria-label="Filter automations">
          {(["all", "active", "paused"] as const).map((value) =>
            <button key={value} aria-pressed={filter === value} onClick={() => onFilterChange(value)}>
              {value === "all" ? "All" : value === "active" ? "Active" : "Paused"}
              <span>{value === "all" ? items.length + wakes.length : value === "active" ? activeCount + wakes.length : items.length - activeCount}</span>
            </button>)}
        </div>
      </div>}
      {loading ? <p className="management-muted" role="status">Loading automations…</p>
        : !hasAny && !error ? <EmptyState icon={CalendarClock} title="No live automations"
          description="Tell Moyai in any chat or Slack thread what you want automated and on what schedule.">
          {onStartChat && <Button onClick={onStartChat}><MessageSquare />Start a chat</Button>}
        </EmptyState>
        : !shown.length && !shownWakes.length && !error ? <EmptyState icon={Search} title="No matching automations" description="Try another name or filter.">
          <Button variant="outline" onClick={onClearFilters}>Clear filters</Button>
        </EmptyState>
        : <>
          {shown.length > 0 && <div>{shown.map((item) => {
            const Icon = item.triggerType === "cron" ? CalendarClock : item.webhookProvider === "slack" ? Slack : Webhook
            const bot = bots.find((candidate) => candidate.id === item.botId)
            const action = busy?.id === item.id ? busy.action : undefined
            const toggleLabel = item.enabled ? "Pause" : "Resume"
            const tz = item.timezone || timezone
            const status = runStatusLabel(item.lastRunStatus)
            return <article className="management-row automation-row" key={item.id}>
              <Icon size={20} aria-hidden />
              <div className="management-row-copy">
                <button type="button" className="automation-name automation-open" onClick={() => onOpenAutomation(item.id)}>{item.name}</button>
                {!item.enabled && <span className="management-status">Paused</span>}
                {status && <span className={`management-status automation-status-${status.tone}`}>{status.text}</span>}
                <p>{[automationScheduleLabel(item), item.triggerType === "cron" && tz, bot?.name].filter(Boolean).join(" · ")}</p>
                {item.steps.length > 0 && <button type="button" className="automation-steps-link" onClick={() => onOpenAutomation(item.id)}>
                  <Workflow size={13} aria-hidden />{item.steps.length}-step workflow
                </button>}
                {item.lastStartError && <p className="automation-error-note">Later start failed. {item.lastStartError}</p>}
                {item.lastRunError && <p className="automation-error-note">{item.lastRunError}</p>}
                <details>
                  <summary>{item.enabled && nextRuns[item.id] ? `Next ${dateLabel(nextRuns[item.id]!)}`
                    : item.lastRunAt ? `Last run ${dateLabel(item.lastRunAt)}` : "No runs yet"}</summary>
                  {item.enabled && nextRuns[item.id] && item.lastRunAt && <small>Last run {dateLabel(item.lastRunAt)}</small>}
                  <p>{item.prompt}</p>
                </details>
              </div>
              <div className="management-actions">
                <Button variant="outline" size="sm" onClick={() => onOpenAutomation(item.id)} aria-label={`Open ${item.name}`}>
                  <Workflow />Open
                </Button>
                {item.lastRunSessionId && <Button variant="ghost" size="sm" onClick={() => onOpenSession(item.lastRunSessionId!)}>
                  <ExternalLink />Last run
                </Button>}
                <Button variant="ghost" size="sm" disabled={Boolean(busy)} onClick={() => void run(item)}>
                  {action === "run" ? <Loader2 className="spinning" /> : <Play />}Run now
                </Button>
                <Button size="icon" variant="ghost" disabled={Boolean(busy)} title={toggleLabel}
                  aria-label={`${toggleLabel} ${item.name}`} onClick={() => void toggle(item)}>
                  {action === "toggle" ? <Loader2 className="spinning" /> : item.enabled ? <Pause /> : <Play />}
                </Button>
                <Button size="icon" variant="ghost" disabled={Boolean(busy)} title="Delete automation"
                  aria-label={`Delete ${item.name}`} onClick={() => setConfirmDelete(item)}>
                  <Trash2 />
                </Button>
              </div>
            </article>
          })}</div>}
          {shownWakes.length > 0 && <section className="automation-wakes-section">
            <h3 className="automation-section-heading">Session follow-ups & watches</h3>
            <div>{shownWakes.map((wake) => {
              const action = busy?.id === wake.id ? busy.action : undefined
              return <article className="management-row automation-row" key={wake.id}>
                <Clock3 size={20} aria-hidden />
                <div className="management-row-copy">
                  <strong className="automation-name">{wake.sessionTitle}</strong>
                  <p>{wakeTriggerLabel(wake)}</p>
                  <details>
                    <summary>Instructions</summary>
                    <p>{wake.prompt}</p>
                  </details>
                </div>
                <div className="management-actions">
                  <Button variant="ghost" size="sm" onClick={() => onOpenSession(wake.sessionId)}>
                    <ExternalLink />Open session
                  </Button>
                  <Button variant="ghost" size="sm" disabled={Boolean(busy)} onClick={() => void cancelWake(wake)}>
                    {action === "cancel_wake" ? <Loader2 className="spinning" /> : <Trash2 />}Cancel
                  </Button>
                </div>
              </article>
            })}</div>
          </section>}
        </>}
    </div>
    <ManagementDialog open={Boolean(confirmDelete)} onOpenChange={(next) => { if (!next && !busy) setConfirmDelete(undefined) }}
      title="Delete automation?" footer={<>
        <Button variant="ghost" disabled={Boolean(busy)} onClick={() => setConfirmDelete(undefined)}>Cancel</Button>
        <Button variant="destructive" disabled={Boolean(busy)} onClick={() => { if (confirmDelete) void remove(confirmDelete) }}>
          {busy?.action === "delete" ? "Deleting…" : "Delete automation"}
        </Button>
      </>}>
      <p>“{confirmDelete?.name}” will stop running and be permanently removed.</p>
    </ManagementDialog>
  </div>
}

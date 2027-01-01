import type { Automation, Bot, Run, Session } from "@moyai/shared"

export const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]

function timeLabel(hour: string, minute: string) {
  const h = Number(hour)
  return `${h % 12 || 12}:${minute.padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`
}
export function automationScheduleLabel(auto: Pick<Automation, "triggerType" | "webhookProvider" | "cronExpression"> & { triggerFilter?: Automation["triggerFilter"] }) {
  if (auto.triggerType === "webhook" && auto.webhookProvider === "github") {
    const repository = auto.triggerFilter?.repository ?? "a repository"
    return auto.triggerFilter?.eventType ? `On ${auto.triggerFilter.eventType} in ${repository}` : `On GitHub events in ${repository}`
  }
  if (auto.triggerType === "webhook") return auto.webhookProvider === "slack" ? "When mentioned in Slack" : "When a webhook arrives"
  const parts = auto.cronExpression?.trim().split(/\s+/) ?? []
  const [minute, hour, day, month, weekday] = parts
  if (parts.length === 5 && /^\d+$/.test(minute) && /^\d+$/.test(hour) && day === "*" && month === "*") {
    const time = timeLabel(hour, minute)
    if (weekday === "*") return `Every day at ${time}`
    if (weekday === "1-5") return `Weekdays at ${time}`
    if (/^[0-7]$/.test(weekday)) return `Every ${DAYS[Number(weekday) % 7]} at ${time}`
  }
  if (parts.length === 5 && /^\d+$/.test(minute) && /^\d+$/.test(hour) && /^\d+$/.test(day) && month === "*" && weekday === "*") {
    return `Monthly on day ${day} at ${timeLabel(hour, minute)}`
  }
  if (day === "*" && weekday === "*" && month === "*" && parts.length === 5) {
    const every = /^\*\/(\d+)$/.exec(minute)
    if (every && hour === "*" && 60 % Number(every[1]) === 0) return `Every ${every[1]} minutes`
    if (/^\d+$/.test(minute) && hour === "*") return Number(minute) ? `Every hour at :${minute.padStart(2, "0")}` : "Every hour"
  }
  return `Custom schedule · ${auto.cronExpression ?? "Not set"}`
}
export function dateLabel(date: string) {
  const value = new Date(date)
  return Number.isNaN(value.getTime()) ? "Unavailable" : value.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" })
}

/** The viewer's time zone, when the device names one. Reading it builds a formatter, so a list reads it once and hands it to every row. */
export const localZone = (): string | undefined => Intl.DateTimeFormat().resolvedOptions().timeZone

// Building a formatter costs far more than using one, and every row of a list asks for the same few.
// Only those asked for by time zone are kept, so one made before the device changed zone is never used for the new one.
const formatters = new Map<string, Intl.DateTimeFormat>()
function formatter(locale: string | undefined, options: Intl.DateTimeFormatOptions) {
  if (!options.timeZone) return new Intl.DateTimeFormat(locale, options)
  const key = JSON.stringify([locale, options])
  let found = formatters.get(key)
  if (!found) {
    if (formatters.size >= 200) formatters.clear()
    formatters.set(key, found = new Intl.DateTimeFormat(locale, options))
  }
  return found
}

/** The schedule's time zone, only when its clock times would otherwise read as the viewer's own. */
export function scheduleZone(auto: Pick<Automation, "triggerType" | "cronExpression" | "timezone">, viewer = localZone(), at = new Date()): string {
  if (auto.triggerType !== "cron" || /^\S+\s+\*(\s|$)/.test(auto.cronExpression?.trim() ?? "")) return ""
  const clock = (timeZone: string | undefined, timeZoneName?: "short") =>
    formatter("en-US", { timeZone, dateStyle: timeZoneName ? undefined : "short", timeStyle: timeZoneName ? undefined : "short", timeZoneName })
  try {
    if (clock(auto.timezone).format(at) === clock(viewer).format(at)) return ""
    return clock(auto.timezone, "short").formatToParts(at).find(part => part.type === "timeZoneName")?.value ?? auto.timezone
  } catch { return auto.timezone }
}

/**
 * "Today, 9:00 AM", "Tomorrow, …", a weekday within the coming week, otherwise the date.
 * A list passes the viewer's `zone`, read once with `localZone`, so its rows share their formatters.
 */
export function relativeTime(date: string, now = new Date(), zone?: string): string {
  const value = new Date(date)
  if (Number.isNaN(value.getTime())) return "Unavailable"
  const midnight = (day: Date) => Date.UTC(day.getFullYear(), day.getMonth(), day.getDate())
  const days = (midnight(value) - midnight(now)) / 864e5
  const text = (options: Intl.DateTimeFormatOptions) => {
    // A device can report a zone that a formatter then refuses by name. Its own default still works.
    try { if (zone) return formatter(undefined, { ...options, timeZone: zone }).format(value) } catch { /* Written with the default below. */ }
    return new Intl.DateTimeFormat(undefined, options).format(value)
  }
  const day = days === 0 ? "Today" : days === 1 ? "Tomorrow" : days === -1 ? "Yesterday"
    : text(days > 1 && days < 7 ? { weekday: "long" }
      : { month: "short", day: "numeric", ...(Math.abs(days) > 180 && { year: "numeric" }) })
  return `${day}, ${text({ hour: "numeric", minute: "2-digit" })}`
}

export type RunState = "running" | "approval" | "finished" | "failed" | "sign_in" | "skipped" | "ended"
export const runStateLabel: Record<RunState, string> = {
  running: "Running", approval: "Needs approval", finished: "Finished", failed: "Failed", sign_in: "Sign-in needed", skipped: "Skipped", ended: "Ended",
}
type RunSession = Pick<Session, "id" | "status">

/**
 * How one run went. A run is a session's first turn, so its own `status` decides: the session keeps changing as its
 * sandbox pauses or someone replies. Without it, claim success or failure only where the session still shows it.
 */
export function runState(session: RunSession, status: Run["status"] | undefined, auto: Pick<Automation, "lastRunSessionId" | "lastRunStatus">): RunState {
  switch (status) {
    case "queued": case "running": return "running"
    case "waiting_approval": return "approval"
    case "failed": case "interrupted": return "failed"
    // Only the latest run records that its condition skipped it.
    case "completed": return session.id === auto.lastRunSessionId && auto.lastRunStatus === "condition_not_met" ? "skipped" : "finished"
  }
  switch (session.status) {
    case "waiting_approval": return "approval"
    case "running": case "allocating": return "running"
    case "failed": return "failed"
    default: return "ended"
  }
}

/** The latest attempt, including one that never got as far as a session. */
export function lastRun(auto: Automation, sessions: readonly RunSession[]): { state: RunState; at: string } | null {
  if (!auto.lastRunAt || !auto.lastRunStatus) return null
  const state = (): RunState => {
    switch (auto.lastRunStatus) {
      case "running": return sessions.find(item => item.id === auto.lastRunSessionId)?.status === "waiting_approval" ? "approval" : "running"
      case "failed": return "failed"
      case "auth_required": return "sign_in"
      case "condition_not_met": case "skipped_concurrency": case "waiting_on_owner": return "skipped"
      default: return "finished"
    }
  }
  return { state: state(), at: auto.lastRunAt }
}

/** Who an automation runs as. A bot that is no longer listed keeps the row readable. */
export function automationAgent(auto: Pick<Automation, "botId">, bots: readonly Bot[] | undefined): Pick<Bot, "name" | "avatarIcon" | "avatarColor"> {
  if (!auto.botId) return { name: "Moyai", avatarIcon: "moyai", avatarColor: "original" }
  return bots?.find(bot => bot.id === auto.botId) ?? { name: bots ? "Unavailable bot" : "Bot", avatarIcon: "bot", avatarColor: "original" }
}

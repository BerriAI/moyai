import { ScheduleAlreadyRunning, ScheduleNotFoundError, ScheduleOverlapPolicy, type Client } from "@temporalio/client"
import { Cron, CronPattern } from "croner"
import type { PostgresStore } from "../db/store.js"
import { scheduledAutomation } from "./session-workflow.js"

// Use Croner's parsed values for aliases, steps and Sunday 0/7. Temporal
// requires a seventh (year) field when the expression starts with seconds.
function field(values: number[], offset = 0) {
  if (values.every(Boolean)) return "*"
  return values.flatMap((value, index) => value ? [index + offset] : []).join(",")
}

export function scheduleExpressions(expression: string, timezone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
  if (/^\d{4}-\d{2}-\d{2}T/.test(expression)) {
    const cron = new Cron(expression, { paused: true, timezone })
    const next = cron.nextRun(new Date(0))
    cron.stop()
    if (!next) return []
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
      timeZone: timezone, year: "numeric", month: "numeric", day: "numeric",
      hour: "numeric", minute: "numeric", second: "numeric", hourCycle: "h23",
    }).formatToParts(next).map(({ type, value }) => [type, value]))
    return [[parts.second, parts.minute, parts.hour, parts.day, parts.month, "*", parts.year].map(value => value === "*" ? value : Number(value)).join(" ")]
  }
  const pattern = new CronPattern(expression)
  const time = [field(pattern.second), field(pattern.minute), field(pattern.hour)].join(" ")
  const month = field(pattern.month, 1)
  const [dayOfMonth, , dayOfWeek] = expression.trim().split(/\s+/).slice(-3)
  // Croner resolves '?' at parse time; the activity parses it again at delivery.
  if (pattern.lastDayOfMonth && (dayOfMonth?.includes("?") || dayOfWeek?.includes("?"))) {
    return [`${time} * ${month} * *`]
  }
  const weekday = field(pattern.dayOfWeek)
  const days = pattern.lastDayOfMonth
    ? pattern.day.map((value, index) => index >= 27 ? 1 : value)
    : pattern.day
  const day = field(days, 1)
  if (!pattern.starDOM && !pattern.starDOW) {
    // Croner combines the day fields with OR. Temporal combines them with AND.
    return [`${time} * ${month} ${weekday} *`, `${time} ${day} ${month} * *`]
  }
  return [`${time} ${day} ${month} ${weekday} *`]
}

export function startScheduleRelay(client: Client, taskQueue: string, store: PostgresStore) {
  async function sync(id: string) {
    const scheduleId = `${taskQueue}:automation:${id}`
    const handle = client.schedule.getHandle(scheduleId)
    await store.applySchedule(id, async auto => {
      if (!auto || auto.triggerType !== "cron" || !auto.cronExpression) {
        try {
          await handle.delete()
        } catch (error) {
          if (!(error instanceof ScheduleNotFoundError)) throw error
        }
        return
      }
      const timezone = auto.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone
      const desired = {
        spec: {
          cronExpressions: scheduleExpressions(auto.cronExpression, timezone),
          timezone,
        },
        action: {
          type: "startWorkflow" as const, workflowType: scheduledAutomation, taskQueue,
          workflowId: scheduleId, args: [id, auto.updatedAt] as [string, string],
        },
        state: { paused: !auto.enabled },
        // The scheduled workflow only admits a task. Postgres enforces the
        // configured concurrency across the entire turn, including approvals.
        policies: { overlap: ScheduleOverlapPolicy.ALLOW_ALL },
      }
      try {
        await client.schedule.create({ scheduleId, ...desired })
      } catch (error) {
        if (!(error instanceof ScheduleAlreadyRunning)) throw error
        await handle.update(() => desired)
      }
    })
  }

  let pending: Promise<void> | undefined
  let stopping = false
  async function relay() {
    for (const id of await store.pendingSchedules()) {
      if (stopping) break
      try {
        await client.connection.withDeadline(Date.now() + 5000, () => sync(id))
      } catch (error) {
        console.warn(`Moyai will retry syncing schedule ${id}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  const timer = setInterval(() => {
    if (!pending) pending = relay().catch(error => console.warn(`Could not load pending schedules: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => { pending = undefined })
  }, 1000)
  return async () => {
    stopping = true
    clearInterval(timer)
    await pending
  }
}
